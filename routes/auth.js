const express = require('express');
const {
  db,
  nowISO,
  hasAnyUser,
  createPersonalSpaceForUser,
  claimLegacyDataForAdmin,
  getUserSpaces,
  requireAuth,
} = require('../lib/db');
const {
  SESSION_MAX_AGE_MS,
  pickAvatarColor,
  hashPassword,
  verifyPassword,
  timingSafeStringEqual,
  generateSessionToken,
  hashToken,
  setSessionCookie,
  clearSessionCookie,
} = require('../lib/auth-helpers');

const router = express.Router();

function getBootstrapSecret() {
  return process.env.BOOTSTRAP_CODE || process.env.SITE_PASSWORD || '';
}

function inspectInvite(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return null;
  const inv = db
    .prepare(`
      SELECT si.*, s.name AS space_name, u.display_name AS inviter_name
      FROM space_invites si
      JOIN spaces s ON s.id = si.space_id
      LEFT JOIN users u ON u.id = si.created_by
      WHERE si.code = ?
    `)
    .get(code);
  if (!inv || inv.revoked) {
    return { valid: false, code, error: '邀请码不存在或已失效。' };
  }
  if (inv.expires_at && new Date(inv.expires_at).getTime() <= Date.now()) {
    return { valid: false, code, error: '该邀请码已过期，请让好友重新生成一个。' };
  }
  if (inv.max_uses && inv.used_count >= inv.max_uses) {
    return { valid: false, code, error: '该邀请码使用次数已达上限。' };
  }
  return {
    valid: true,
    code: inv.code,
    space_id: inv.space_id,
    space_name: inv.space_name,
    inviter_name: inv.inviter_name || '好友',
  };
}

function createSessionForUser(userId, req, res) {
  const token = generateSessionToken();
  const th = hashToken(token);
  const ts = nowISO();
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_MS).toISOString();
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)`).run(
    th,
    userId,
    expiresAt,
    ts
  );
  setSessionCookie(res, token, req);
  return token;
}

function applyInviteForUser(userId, rawCode) {
  const check = inspectInvite(rawCode);
  if (!check || !check.valid) return null;
  const already = db
    .prepare(`SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?`)
    .get(check.space_id, userId);
  if (!already) {
    db.prepare(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`).run(
      check.space_id,
      userId,
      nowISO()
    );
    db.prepare(`UPDATE space_invites SET used_count = used_count + 1 WHERE code = ?`).run(check.code);
  }
  return check.space_id;
}

router.get('/auth/status', (req, res) => {
  const initialized = hasAnyUser();
  const bootstrapProtected = Boolean(getBootstrapSecret());
  const inviteInfo = req.query.invite ? inspectInvite(req.query.invite) : null;

  if (!req.user) {
    return res.json({
      initialized,
      bootstrapProtected,
      authenticated: false,
      user: null,
      spaces: [],
      inviteInfo,
    });
  }

  return res.json({
    initialized,
    bootstrapProtected,
    authenticated: true,
    user: req.user,
    spaces: getUserSpaces(req.user.id),
    inviteInfo,
  });
});

// 首位站长初始化
router.post('/auth/setup', express.json(), (req, res) => {
  if (hasAnyUser()) {
    return res.status(400).json({ error: '系统已完成初始化，请直接登录或使用邀请码注册。' });
  }
  const { username, display_name, password, bootstrap_code } = req.body || {};
  const secret = getBootstrapSecret();
  if (secret && !timingSafeStringEqual(bootstrap_code || '', secret)) {
    return res.status(403).json({ error: '部署口令（SITE_PASSWORD）不正确。' });
  }

  const cleanUser = String(username || '').trim();
  const cleanName = String(display_name || cleanUser).trim();
  const pwd = String(password || '');
  if (cleanUser.length < 2 || cleanUser.length > 32) {
    return res.status(400).json({ error: '登录账号请填写 2～32 个字符。' });
  }
  if (pwd.length < 4) {
    return res.status(400).json({ error: '密码至少需要 4 位。' });
  }

  const tx = db.transaction(() => {
    const ts = nowISO();
    const color = pickAvatarColor(cleanName);
    const info = db
      .prepare(`
        INSERT INTO users (username, display_name, avatar_color, password_hash, is_admin, created_at)
        VALUES (?, ?, ?, ?, 1, ?)
      `)
      .run(cleanUser, cleanName, color, hashPassword(pwd), ts);
    const userId = Number(info.lastInsertRowid);
    const personalSpaceId = createPersonalSpaceForUser(userId, cleanName);
    claimLegacyDataForAdmin(userId, personalSpaceId);
    return { userId, personalSpaceId };
  });

  const { userId, personalSpaceId } = tx();
  createSessionForUser(userId, req, res);
  const userRow = db
    .prepare(`SELECT id, username, display_name, avatar_color, is_admin FROM users WHERE id = ?`)
    .get(userId);

  res.status(201).json({
    user: { ...userRow, is_admin: Boolean(userRow.is_admin) },
    spaces: getUserSpaces(userId),
    defaultSpaceId: personalSpaceId,
  });
});

// 受邀好友注册并自动加入对应共享空间
router.post('/auth/register', express.json(), (req, res) => {
  if (!hasAnyUser()) {
    return res.status(400).json({ error: '请先初始化站长账号。' });
  }
  const { username, display_name, password, invite_code } = req.body || {};
  const inviteCheck = inspectInvite(invite_code);
  if (!inviteCheck || !inviteCheck.valid) {
    return res.status(403).json({
      error: (inviteCheck && inviteCheck.error) || '本站仅限受邀好友使用，请填写有效的 6 位空间邀请码。',
    });
  }

  const cleanUser = String(username || '').trim();
  const cleanName = String(display_name || cleanUser).trim();
  const pwd = String(password || '');
  if (cleanUser.length < 2 || cleanUser.length > 32) {
    return res.status(400).json({ error: '登录账号请填写 2～32 个字符。' });
  }
  if (pwd.length < 4) {
    return res.status(400).json({ error: '密码至少需要 4 位。' });
  }

  const exists = db.prepare(`SELECT id FROM users WHERE username = ? COLLATE NOCASE`).get(cleanUser);
  if (exists) {
    return res.status(409).json({ error: '该账号名已被占用，换一个名字或直接登录吧。' });
  }

  const tx = db.transaction(() => {
    const ts = nowISO();
    const color = pickAvatarColor(cleanName);
    const info = db
      .prepare(`
        INSERT INTO users (username, display_name, avatar_color, password_hash, is_admin, created_at)
        VALUES (?, ?, ?, ?, 0, ?)
      `)
      .run(cleanUser, cleanName, color, hashPassword(pwd), ts);
    const userId = Number(info.lastInsertRowid);
    createPersonalSpaceForUser(userId, cleanName);
    const joinedSpaceId = applyInviteForUser(userId, inviteCheck.code);
    return { userId, joinedSpaceId };
  });

  const { userId, joinedSpaceId } = tx();
  createSessionForUser(userId, req, res);
  const userRow = db
    .prepare(`SELECT id, username, display_name, avatar_color, is_admin FROM users WHERE id = ?`)
    .get(userId);

  res.status(201).json({
    user: { ...userRow, is_admin: Boolean(userRow.is_admin) },
    spaces: getUserSpaces(userId),
    joinedSpaceId,
  });
});

// 登录（支持携带邀请码登录后自动进组）
router.post('/auth/login', express.json(), (req, res) => {
  const { username, password, invite_code } = req.body || {};
  const cleanUser = String(username || '').trim();
  const pwd = String(password || '');
  if (!cleanUser || !pwd) {
    return res.status(400).json({ error: '请输入账号和密码。' });
  }

  const userRow = db.prepare(`SELECT * FROM users WHERE username = ? COLLATE NOCASE`).get(cleanUser);
  if (!userRow || !verifyPassword(pwd, userRow.password_hash)) {
    return res.status(401).json({ error: '账号或密码不正确。' });
  }

  let joinedSpaceId = null;
  if (invite_code) {
    joinedSpaceId = applyInviteForUser(userRow.id, invite_code);
  }

  createSessionForUser(userRow.id, req, res);
  res.json({
    user: {
      id: userRow.id,
      username: userRow.username,
      display_name: userRow.display_name,
      avatar_color: userRow.avatar_color,
      is_admin: Boolean(userRow.is_admin),
    },
    spaces: getUserSpaces(userRow.id),
    joinedSpaceId,
  });
});

// 校验当前用户密码（用于“聚会传阅锁”解锁退出）
router.post('/auth/verify', requireAuth, express.json(), (req, res) => {
  const pwd = String((req.body && req.body.password) || '');
  const userRow = db.prepare(`SELECT password_hash FROM users WHERE id = ?`).get(req.user.id);
  if (!userRow || !verifyPassword(pwd, userRow.password_hash)) {
    return res.status(401).json({ error: '解锁密码错误。' });
  }
  res.json({ ok: true });
});

router.patch('/auth/profile', requireAuth, express.json(), (req, res) => {
  const { display_name, current_password, new_password } = req.body || {};
  const userRow = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user.id);
  if (!userRow) return res.status(404).json({ error: '用户不存在。' });

  if (new_password) {
    if (!verifyPassword(current_password || '', userRow.password_hash)) {
      return res.status(401).json({ error: '当前密码不正确。' });
    }
    if (String(new_password).length < 4) {
      return res.status(400).json({ error: '新密码至少需要 4 位。' });
    }
    db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(
      hashPassword(new_password),
      req.user.id
    );
  }

  if (display_name && String(display_name).trim()) {
    db.prepare(`UPDATE users SET display_name = ? WHERE id = ?`).run(
      String(display_name).trim(),
      req.user.id
    );
  }

  const updated = db
    .prepare(`SELECT id, username, display_name, avatar_color, is_admin FROM users WHERE id = ?`)
    .get(req.user.id);
  res.json({ user: { ...updated, is_admin: Boolean(updated.is_admin) } });
});

router.post('/auth/logout', (req, res) => {
  if (req.sessionTokenHash) {
    db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(req.sessionTokenHash);
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

module.exports = router;

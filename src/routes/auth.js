import { Hono } from 'hono';
import {
  all,
  first,
  run,
  stmt,
  insertId,
  nowISO,
  jsonBody,
  createSpace,
  getUserSpaces,
  requireAuth,
  SESSION_MAX_AGE_MS,
  pickAvatarColor,
  hashPassword,
  verifyPassword,
  timingSafeStringEqual,
  generateSessionToken,
  hashToken,
  sessionCookie,
  CLEAR_SESSION_COOKIE,
} from '../lib.js';

const auth = new Hono();

function getBootstrapSecret(env) {
  return env.BOOTSTRAP_CODE || env.SITE_PASSWORD || '';
}

async function hasAnyUser(db) {
  return Boolean(await first(db, `SELECT id FROM users LIMIT 1`));
}

async function inspectInvite(db, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return null;
  const inv = await first(
    db,
    `SELECT si.*, s.name AS space_name, u.display_name AS inviter_name
     FROM space_invites si
     JOIN spaces s ON s.id = si.space_id
     LEFT JOIN users u ON u.id = si.created_by
     WHERE si.code = ?`,
    code
  );
  if (!inv || inv.revoked) return { valid: false, code, error: '邀请码不存在或已失效。' };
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

async function createSessionForUser(c, userId) {
  const token = generateSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_MS).toISOString();
  await run(
    c.env.DB,
    `INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)`,
    await hashToken(token),
    userId,
    expiresAt,
    nowISO()
  );
  c.header('Set-Cookie', sessionCookie(token, c.req.url));
}

async function applyInviteForUser(db, userId, rawCode) {
  const check = await inspectInvite(db, rawCode);
  if (!check || !check.valid) return null;
  await db.batch([
    stmt(
      db,
      `UPDATE space_invites SET used_count = used_count + 1
       WHERE code = ? AND NOT EXISTS (SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?)`,
      check.code,
      check.space_id,
      userId
    ),
    stmt(
      db,
      `INSERT OR IGNORE INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`,
      check.space_id,
      userId,
      nowISO()
    ),
  ]);
  return check.space_id;
}

function validateCredentials(username, password) {
  if (username.length < 2 || username.length > 32) return '登录账号请填写 2～32 个字符。';
  if (password.length < 4) return '密码至少需要 4 位。';
  return null;
}

async function publicUser(db, userId) {
  const row = await first(db, `SELECT id, username, display_name, avatar_color, is_admin FROM users WHERE id = ?`, userId);
  return { ...row, is_admin: Boolean(row.is_admin) };
}

auth.get('/auth/status', async (c) => {
  const db = c.env.DB;
  const user = c.get('user');
  const invite = c.req.query('invite');
  return c.json({
    initialized: await hasAnyUser(db),
    bootstrapProtected: Boolean(getBootstrapSecret(c.env)),
    authenticated: Boolean(user),
    user,
    spaces: user ? await getUserSpaces(db, user.id) : [],
    inviteInfo: invite ? await inspectInvite(db, invite) : null,
  });
});

// 首位站长初始化
auth.post('/auth/setup', async (c) => {
  const db = c.env.DB;
  if (await hasAnyUser(db)) {
    return c.json({ error: '系统已完成初始化，请直接登录或使用邀请码注册。' }, 400);
  }
  const { username, display_name, password, bootstrap_code } = await jsonBody(c);
  const secret = getBootstrapSecret(c.env);
  if (secret && !timingSafeStringEqual(bootstrap_code || '', secret)) {
    return c.json({ error: '部署口令（SITE_PASSWORD）不正确。' }, 403);
  }
  const cleanUser = String(username || '').trim();
  const cleanName = String(display_name || cleanUser).trim();
  const pwd = String(password || '');
  const invalid = validateCredentials(cleanUser, pwd);
  if (invalid) return c.json({ error: invalid }, 400);

  let userId;
  try {
    // ponytail: 两个人同时初始化时靠 username UNIQUE 兜底，不做全局锁
    userId = await insertId(
      db,
      `INSERT INTO users (username, display_name, avatar_color, password_hash, is_admin, created_at)
       SELECT ?, ?, ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM users)`,
      cleanUser,
      cleanName,
      pickAvatarColor(cleanName),
      await hashPassword(pwd),
      nowISO()
    );
  } catch (e) {
    userId = 0;
  }
  if (!userId || !(await first(db, `SELECT 1 AS ok FROM users WHERE id = ? AND username = ? COLLATE NOCASE`, userId, cleanUser))) {
    return c.json({ error: '系统已完成初始化，请直接登录或使用邀请码注册。' }, 400);
  }
  const personalSpaceId = await createSpace(db, { name: '个人私密库', isPersonal: true, userId });
  await createSessionForUser(c, userId);
  return c.json(
    { user: await publicUser(db, userId), spaces: await getUserSpaces(db, userId), defaultSpaceId: personalSpaceId },
    201
  );
});

// 受邀好友注册并自动加入对应共享空间
auth.post('/auth/register', async (c) => {
  const db = c.env.DB;
  if (!(await hasAnyUser(db))) return c.json({ error: '请先初始化站长账号。' }, 400);
  const { username, display_name, password, invite_code } = await jsonBody(c);
  const inviteCheck = await inspectInvite(db, invite_code);
  if (!inviteCheck || !inviteCheck.valid) {
    return c.json(
      { error: (inviteCheck && inviteCheck.error) || '本站仅限受邀好友使用，请填写有效的 6 位空间邀请码。' },
      403
    );
  }
  const cleanUser = String(username || '').trim();
  const cleanName = String(display_name || cleanUser).trim();
  const pwd = String(password || '');
  const invalid = validateCredentials(cleanUser, pwd);
  if (invalid) return c.json({ error: invalid }, 400);

  if (await first(db, `SELECT id FROM users WHERE username = ? COLLATE NOCASE`, cleanUser)) {
    return c.json({ error: '该账号名已被占用，换一个名字或直接登录吧。' }, 409);
  }
  let userId;
  try {
    userId = await insertId(
      db,
      `INSERT INTO users (username, display_name, avatar_color, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?, 0, ?)`,
      cleanUser,
      cleanName,
      pickAvatarColor(cleanName),
      await hashPassword(pwd),
      nowISO()
    );
  } catch (e) {
    return c.json({ error: '该账号名已被占用，换一个名字或直接登录吧。' }, 409);
  }
  await createSpace(db, { name: '个人私密库', isPersonal: true, userId });
  const joinedSpaceId = await applyInviteForUser(db, userId, inviteCheck.code);
  await createSessionForUser(c, userId);
  return c.json({ user: await publicUser(db, userId), spaces: await getUserSpaces(db, userId), joinedSpaceId }, 201);
});

// 登录（支持携带邀请码登录后自动进组）
auth.post('/auth/login', async (c) => {
  const db = c.env.DB;
  const { username, password, invite_code } = await jsonBody(c);
  const cleanUser = String(username || '').trim();
  const pwd = String(password || '');
  if (!cleanUser || !pwd) return c.json({ error: '请输入账号和密码。' }, 400);

  const userRow = await first(db, `SELECT * FROM users WHERE username = ? COLLATE NOCASE`, cleanUser);
  if (!userRow || !(await verifyPassword(pwd, userRow.password_hash))) {
    return c.json({ error: '账号或密码不正确。' }, 401);
  }
  const joinedSpaceId = invite_code ? await applyInviteForUser(db, userRow.id, invite_code) : null;
  await createSessionForUser(c, userRow.id);
  return c.json({ user: await publicUser(db, userRow.id), spaces: await getUserSpaces(db, userRow.id), joinedSpaceId });
});

// 校验当前用户密码（用于"聚会传阅锁"解锁退出）
auth.post('/auth/verify', requireAuth, async (c) => {
  const { password } = await jsonBody(c);
  const row = await first(c.env.DB, `SELECT password_hash FROM users WHERE id = ?`, c.get('user').id);
  if (!row || !(await verifyPassword(String(password || ''), row.password_hash))) {
    return c.json({ error: '解锁密码错误。' }, 401);
  }
  return c.json({ ok: true });
});

auth.patch('/auth/profile', requireAuth, async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const { display_name, current_password, new_password } = await jsonBody(c);
  const row = await first(db, `SELECT * FROM users WHERE id = ?`, me.id);
  if (!row) return c.json({ error: '用户不存在。' }, 404);

  if (new_password) {
    if (!(await verifyPassword(current_password || '', row.password_hash))) {
      return c.json({ error: '当前密码不正确。' }, 401);
    }
    if (String(new_password).length < 4) return c.json({ error: '新密码至少需要 4 位。' }, 400);
    await run(db, `UPDATE users SET password_hash = ? WHERE id = ?`, await hashPassword(new_password), me.id);
  }
  if (display_name && String(display_name).trim()) {
    await run(db, `UPDATE users SET display_name = ? WHERE id = ?`, String(display_name).trim(), me.id);
  }
  return c.json({ user: await publicUser(db, me.id) });
});

auth.post('/auth/logout', async (c) => {
  const th = c.get('sessionTokenHash');
  if (th) await run(c.env.DB, `DELETE FROM sessions WHERE token_hash = ?`, th);
  c.header('Set-Cookie', CLEAR_SESSION_COOKIE);
  return c.json({ ok: true });
});

export default auth;

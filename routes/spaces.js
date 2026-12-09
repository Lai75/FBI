const express = require('express');
const fs = require('fs');
const path = require('path');
const {
  db,
  PHOTOS_DIR,
  THUMBS_DIR,
  nowISO,
  isSpaceMember,
  getUserSpaces,
  requireAuth,
} = require('../lib/db');
const { generateInviteCode } = require('../lib/auth-helpers');

const router = express.Router();

router.use('/spaces', requireAuth);

router.get('/spaces', (req, res) => {
  res.json(getUserSpaces(req.user.id));
});

// 创建新的好友共享空间
router.post('/spaces', express.json(), (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  if (!name) return res.status(400).json({ error: '请填写空间名称（例如：四人情报局）。' });
  if (name.length > 50) return res.status(400).json({ error: '空间名称不超过 50 个字。' });

  const ts = nowISO();
  const tx = db.transaction(() => {
    const info = db
      .prepare(`INSERT INTO spaces (name, is_personal, created_by, created_at) VALUES (?, 0, ?, ?)`)
      .run(name, req.user.id, ts);
    const spaceId = Number(info.lastInsertRowid);
    db.prepare(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`).run(
      spaceId,
      req.user.id,
      ts
    );
    return spaceId;
  });

  const spaceId = tx();
  res.status(201).json({
    spaceId,
    spaces: getUserSpaces(req.user.id),
  });
});

// 修改空间名称
router.patch('/spaces/:id', express.json(), (req, res) => {
  const spaceId = Number(req.params.id);
  if (!isSpaceMember(req.user.id, spaceId)) {
    return res.status(403).json({ error: '无权访问该空间。' });
  }
  const name = String((req.body && req.body.name) || '').trim();
  if (!name) return res.status(400).json({ error: '请填写新的空间名称。' });
  db.prepare(`UPDATE spaces SET name = ? WHERE id = ?`).run(name, spaceId);
  res.json({ ok: true, spaces: getUserSpaces(req.user.id) });
});

// 查看当前空间的有效邀请码列表
router.get('/spaces/:id/invites', (req, res) => {
  const spaceId = Number(req.params.id);
  if (!isSpaceMember(req.user.id, spaceId)) {
    return res.status(403).json({ error: '无权访问该空间。' });
  }
  const space = db.prepare(`SELECT * FROM spaces WHERE id = ?`).get(spaceId);
  if (!space || space.is_personal) {
    return res.json([]);
  }
  const now = nowISO();
  const rows = db
    .prepare(`
      SELECT si.*, u.display_name AS creator_name
      FROM space_invites si
      LEFT JOIN users u ON u.id = si.created_by
      WHERE si.space_id = ? AND si.revoked = 0
        AND (si.expires_at IS NULL OR si.expires_at > ?)
      ORDER BY si.created_at DESC
    `)
    .all(spaceId, now);
  res.json(rows);
});

// 生成 6 位空间邀请码（发给微信好友一键注册并入组）
router.post('/spaces/:id/invites', express.json(), (req, res) => {
  const spaceId = Number(req.params.id);
  if (!isSpaceMember(req.user.id, spaceId)) {
    return res.status(403).json({ error: '无权访问该空间。' });
  }
  const space = db.prepare(`SELECT * FROM spaces WHERE id = ?`).get(spaceId);
  if (!space) return res.status(404).json({ error: '空间不存在。' });
  if (space.is_personal) {
    return res.status(400).json({ error: '「个人私密库」不能邀请他人，请先点「新建共享空间」。' });
  }

  const expiresDays = req.body && req.body.expires_days !== undefined ? Number(req.body.expires_days) : 7;
  const maxUses = req.body && req.body.max_uses ? Number(req.body.max_uses) : null;
  const expiresAt =
    expiresDays > 0 ? new Date(Date.now() + expiresDays * 24 * 60 * 60 * 1000).toISOString() : null;

  let code = '';
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = generateInviteCode(6);
    const exists = db.prepare(`SELECT 1 FROM space_invites WHERE code = ?`).get(candidate);
    if (!exists) {
      code = candidate;
      break;
    }
  }
  if (!code) return res.status(500).json({ error: '生成邀请码失败，请重试。' });

  const ts = nowISO();
  db.prepare(`
    INSERT INTO space_invites (code, space_id, created_by, expires_at, max_uses, used_count, revoked, created_at)
    VALUES (?, ?, ?, ?, ?, 0, 0, ?)
  `).run(code, spaceId, req.user.id, expiresAt, maxUses, ts);

  res.status(201).json({
    code,
    space_id: spaceId,
    space_name: space.name,
    expires_at: expiresAt,
    max_uses: maxUses,
  });
});

// 作废邀请码
router.delete('/spaces/:id/invites/:code', (req, res) => {
  const spaceId = Number(req.params.id);
  if (!isSpaceMember(req.user.id, spaceId)) {
    return res.status(403).json({ error: '无权操作该空间。' });
  }
  db.prepare(`UPDATE space_invites SET revoked = 1 WHERE space_id = ? AND code = ?`).run(
    spaceId,
    String(req.params.code || '').toUpperCase()
  );
  res.json({ ok: true });
});

// 已登录老用户通过 6 位口令加入新空间
router.post('/spaces/join', express.json(), (req, res) => {
  const code = String((req.body && req.body.code) || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ error: '请输入 6 位邀请码。' });

  const inv = db
    .prepare(`SELECT si.*, s.is_personal FROM space_invites si JOIN spaces s ON s.id = si.space_id WHERE si.code = ?`)
    .get(code);
  if (!inv || inv.revoked || inv.is_personal) {
    return res.status(404).json({ error: '邀请码无效或已被撤销。' });
  }
  if (inv.expires_at && new Date(inv.expires_at).getTime() <= Date.now()) {
    return res.status(400).json({ error: '该邀请码已过期。' });
  }
  if (inv.max_uses && inv.used_count >= inv.max_uses) {
    return res.status(400).json({ error: '该邀请码使用次数已满。' });
  }

  const already = isSpaceMember(req.user.id, inv.space_id);
  if (!already) {
    const tx = db.transaction(() => {
      db.prepare(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`).run(
        inv.space_id,
        req.user.id,
        nowISO()
      );
      db.prepare(`UPDATE space_invites SET used_count = used_count + 1 WHERE code = ?`).run(code);
    });
    tx();
  }

  res.json({
    ok: true,
    joinedSpaceId: inv.space_id,
    spaces: getUserSpaces(req.user.id),
  });
});

// 退出共享空间或移除成员
router.delete('/spaces/:id/members/:userId', (req, res) => {
  const spaceId = Number(req.params.id);
  const targetUserId = Number(req.params.userId);
  if (!isSpaceMember(req.user.id, spaceId)) {
    return res.status(403).json({ error: '无权操作该空间。' });
  }
  const space = db.prepare(`SELECT * FROM spaces WHERE id = ?`).get(spaceId);
  if (!space) return res.status(404).json({ error: '空间不存在。' });
  if (space.is_personal) {
    return res.status(400).json({ error: '个人私密库不可退出或移除成员。' });
  }

  const myMembership = db
    .prepare(`SELECT role FROM space_members WHERE space_id = ? AND user_id = ?`)
    .get(spaceId, req.user.id);
  const isSelf = targetUserId === req.user.id;
  const canManage = (myMembership && myMembership.role === 'owner') || space.created_by === req.user.id || req.user.is_admin;

  if (!isSelf && !canManage) {
    return res.status(403).json({ error: '只有空间创建者可以移除其他成员。' });
  }

  db.prepare(`DELETE FROM space_members WHERE space_id = ? AND user_id = ?`).run(spaceId, targetUserId);
  res.json({ ok: true, spaces: getUserSpaces(req.user.id) });
});

// 删除整个共享空间（仅空间创建者或站长可操作，不能删除个人私密库）
router.delete('/spaces/:id', (req, res) => {
  const spaceId = Number(req.params.id);
  const space = db.prepare(`SELECT * FROM spaces WHERE id = ?`).get(spaceId);
  if (!space) return res.status(404).json({ error: '空间不存在。' });
  if (space.is_personal) {
    return res.status(400).json({ error: '个人私密库不可删除。' });
  }

  const myMembership = db
    .prepare(`SELECT role FROM space_members WHERE space_id = ? AND user_id = ?`)
    .get(spaceId, req.user.id);
  const canDelete = (myMembership && myMembership.role === 'owner') || space.created_by === req.user.id || req.user.is_admin;
  if (!canDelete) {
    return res.status(403).json({ error: '仅空间创建者可解散该共享空间。' });
  }

  const photos = db
    .prepare(`
      SELECT p.stored_name, p.thumb_name
      FROM photos p
      JOIN imports i ON i.id = p.import_id
      WHERE i.space_id = ?
    `)
    .all(spaceId);

  db.prepare(`DELETE FROM spaces WHERE id = ?`).run(spaceId);
  photos.forEach((p) => {
    if (p.stored_name) fs.unlink(path.join(PHOTOS_DIR, p.stored_name), () => {});
    if (p.thumb_name) fs.unlink(path.join(THUMBS_DIR, p.thumb_name), () => {});
  });

  res.json({ ok: true, spaces: getUserSpaces(req.user.id) });
});

module.exports = router;

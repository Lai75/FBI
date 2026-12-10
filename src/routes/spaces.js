import { Hono } from 'hono';
import {
  all,
  first,
  run,
  stmt,
  nowISO,
  jsonBody,
  isSpaceMember,
  getUserSpaces,
  createSpace,
  requireAuth,
  generateInviteCode,
  deleteOrphanBlobs,
  photoKeys,
} from '../lib.js';

const spaces = new Hono();

spaces.use('/spaces', requireAuth);
spaces.use('/spaces/*', requireAuth);

spaces.get('/spaces', async (c) => c.json(await getUserSpaces(c.env.DB, c.get('user').id)));

// 创建新的好友共享空间
spaces.post('/spaces', async (c) => {
  const name = String((await jsonBody(c)).name || '').trim();
  if (!name) return c.json({ error: '请填写空间名称（例如：四人情报局）。' }, 400);
  if (name.length > 50) return c.json({ error: '空间名称不超过 50 个字。' }, 400);
  const me = c.get('user');
  const spaceId = await createSpace(c.env.DB, { name, isPersonal: false, userId: me.id });
  return c.json({ spaceId, spaces: await getUserSpaces(c.env.DB, me.id) }, 201);
});

// 已登录老用户通过 6 位口令加入新空间（必须写在 /spaces/:id 之前）
spaces.post('/spaces/join', async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const code = String((await jsonBody(c)).code || '').trim().toUpperCase();
  if (!code) return c.json({ error: '请输入 6 位邀请码。' }, 400);

  const inv = await first(
    db,
    `SELECT si.*, s.is_personal FROM space_invites si JOIN spaces s ON s.id = si.space_id WHERE si.code = ?`,
    code
  );
  if (!inv || inv.revoked || inv.is_personal) return c.json({ error: '邀请码无效或已被撤销。' }, 404);
  if (inv.expires_at && new Date(inv.expires_at).getTime() <= Date.now()) {
    return c.json({ error: '该邀请码已过期。' }, 400);
  }
  if (inv.max_uses && inv.used_count >= inv.max_uses) return c.json({ error: '该邀请码使用次数已满。' }, 400);

  if (!(await isSpaceMember(db, me.id, inv.space_id))) {
    await db.batch([
      stmt(db, `INSERT OR IGNORE INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`, inv.space_id, me.id, nowISO()),
      stmt(db, `UPDATE space_invites SET used_count = used_count + 1 WHERE code = ?`, code),
    ]);
  }
  return c.json({ ok: true, joinedSpaceId: inv.space_id, spaces: await getUserSpaces(db, me.id) });
});

// 修改空间名称
spaces.patch('/spaces/:id', async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const spaceId = Number(c.req.param('id'));
  if (!(await isSpaceMember(db, me.id, spaceId))) return c.json({ error: '无权访问该空间。' }, 403);
  const name = String((await jsonBody(c)).name || '').trim();
  if (!name) return c.json({ error: '请填写新的空间名称。' }, 400);
  await run(db, `UPDATE spaces SET name = ? WHERE id = ?`, name, spaceId);
  return c.json({ ok: true, spaces: await getUserSpaces(db, me.id) });
});

// 查看当前空间的有效邀请码列表
spaces.get('/spaces/:id/invites', async (c) => {
  const db = c.env.DB;
  const spaceId = Number(c.req.param('id'));
  if (!(await isSpaceMember(db, c.get('user').id, spaceId))) return c.json({ error: '无权访问该空间。' }, 403);
  const space = await first(db, `SELECT * FROM spaces WHERE id = ?`, spaceId);
  if (!space || space.is_personal) return c.json([]);
  const rows = await all(
    db,
    `SELECT si.*, u.display_name AS creator_name
     FROM space_invites si
     LEFT JOIN users u ON u.id = si.created_by
     WHERE si.space_id = ? AND si.revoked = 0 AND (si.expires_at IS NULL OR si.expires_at > ?)
     ORDER BY si.created_at DESC`,
    spaceId,
    nowISO()
  );
  return c.json(rows);
});

// 生成 6 位空间邀请码
spaces.post('/spaces/:id/invites', async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const spaceId = Number(c.req.param('id'));
  if (!(await isSpaceMember(db, me.id, spaceId))) return c.json({ error: '无权访问该空间。' }, 403);
  const space = await first(db, `SELECT * FROM spaces WHERE id = ?`, spaceId);
  if (!space) return c.json({ error: '空间不存在。' }, 404);
  if (space.is_personal) {
    return c.json({ error: '「个人私密库」不能邀请他人，请先点「新建共享空间」。' }, 400);
  }

  const body = await jsonBody(c);
  const expiresDays = body.expires_days !== undefined ? Number(body.expires_days) : 7;
  const maxUses = body.max_uses ? Number(body.max_uses) : null;
  const expiresAt = expiresDays > 0 ? new Date(Date.now() + expiresDays * 24 * 60 * 60 * 1000).toISOString() : null;

  // 撞码时靠主键冲突重试
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateInviteCode(6);
    try {
      await run(
        db,
        `INSERT INTO space_invites (code, space_id, created_by, expires_at, max_uses, used_count, revoked, created_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?)`,
        code,
        spaceId,
        me.id,
        expiresAt,
        maxUses,
        nowISO()
      );
      return c.json({ code, space_id: spaceId, space_name: space.name, expires_at: expiresAt, max_uses: maxUses }, 201);
    } catch (e) {
      if (!/UNIQUE|PRIMARY/i.test(String(e.message))) throw e;
    }
  }
  return c.json({ error: '生成邀请码失败，请重试。' }, 500);
});

// 作废邀请码
spaces.delete('/spaces/:id/invites/:code', async (c) => {
  const db = c.env.DB;
  const spaceId = Number(c.req.param('id'));
  if (!(await isSpaceMember(db, c.get('user').id, spaceId))) return c.json({ error: '无权操作该空间。' }, 403);
  await run(
    db,
    `UPDATE space_invites SET revoked = 1 WHERE space_id = ? AND code = ?`,
    spaceId,
    String(c.req.param('code') || '').toUpperCase()
  );
  return c.json({ ok: true });
});

async function canManageSpace(db, me, space) {
  const m = await first(db, `SELECT role FROM space_members WHERE space_id = ? AND user_id = ?`, space.id, me.id);
  return (m && m.role === 'owner') || space.created_by === me.id || me.is_admin;
}

// 退出共享空间或移除成员
spaces.delete('/spaces/:id/members/:userId', async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const spaceId = Number(c.req.param('id'));
  const targetUserId = Number(c.req.param('userId'));
  if (!(await isSpaceMember(db, me.id, spaceId))) return c.json({ error: '无权操作该空间。' }, 403);
  const space = await first(db, `SELECT * FROM spaces WHERE id = ?`, spaceId);
  if (!space) return c.json({ error: '空间不存在。' }, 404);
  if (space.is_personal) return c.json({ error: '个人私密库不可退出或移除成员。' }, 400);
  if (targetUserId !== me.id && !(await canManageSpace(db, me, space))) {
    return c.json({ error: '只有空间创建者可以移除其他成员。' }, 403);
  }
  await run(db, `DELETE FROM space_members WHERE space_id = ? AND user_id = ?`, spaceId, targetUserId);
  return c.json({ ok: true, spaces: await getUserSpaces(db, me.id) });
});

// 删除整个共享空间（仅空间创建者或站长可操作，不能删除个人私密库）
spaces.delete('/spaces/:id', async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const spaceId = Number(c.req.param('id'));
  const space = await first(db, `SELECT * FROM spaces WHERE id = ?`, spaceId);
  if (!space) return c.json({ error: '空间不存在。' }, 404);
  if (space.is_personal) return c.json({ error: '个人私密库不可删除。' }, 400);
  if (!(await canManageSpace(db, me, space))) return c.json({ error: '仅空间创建者可解散该共享空间。' }, 403);

  const photos = await all(
    db,
    `SELECT p.stored_name, p.thumb_name FROM photos p JOIN imports i ON i.id = p.import_id WHERE i.space_id = ?`,
    spaceId
  );
  await run(db, `DELETE FROM spaces WHERE id = ?`, spaceId);
  c.executionCtx.waitUntil(deleteOrphanBlobs(c.env, photoKeys(photos)));
  return c.json({ ok: true, spaces: await getUserSpaces(db, me.id) });
});

export default spaces;

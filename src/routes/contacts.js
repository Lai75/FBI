import { Hono } from 'hono';
import {
  all,
  first,
  run,
  stmt,
  nowISO,
  jsonBody,
  isSpaceMember,
  findOrCreateContact,
  findOrCreateTag,
  requireAuth,
  resolveAccessibleSpaceId,
} from '../lib.js';

const people = new Hono();

people.use('/contacts', requireAuth);
people.use('/contacts/*', requireAuth);
people.use('/tags', requireAuth);
people.use('/tags/*', requireAuth);

// ---------- 人物 ----------

people.get('/contacts', async (c) => {
  const spaceId = await resolveAccessibleSpaceId(c, c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  const db = c.env.DB;

  const [rows, covers] = await db.batch([
    stmt(
      db,
      `SELECT c.id, c.space_id, c.name, c.alias, c.avatar_color, c.created_at,
              COUNT(DISTINCT CASE WHEN i.deleted_at IS NULL THEN i.id END) AS import_count,
              COUNT(DISTINCT CASE WHEN i.deleted_at IS NULL AND p.deleted_at IS NULL THEN p.id END) AS photo_count,
              MAX(CASE WHEN i.deleted_at IS NULL THEN COALESCE(i.updated_at, i.created_at) END) AS latest_activity
       FROM contacts c
       LEFT JOIN import_contacts ic ON ic.contact_id = c.id
       LEFT JOIN imports i ON i.id = ic.import_id
       LEFT JOIN photos p ON p.import_id = i.id
       WHERE c.space_id = ? AND c.deleted_at IS NULL
       GROUP BY c.id
       ORDER BY latest_activity IS NULL ASC, latest_activity DESC, c.name COLLATE NOCASE ASC`,
      spaceId
    ),
    // 每个人物最新的一张照片做封面
    stmt(
      db,
      `SELECT contact_id, stored_name, thumb_name, width, height FROM (
         SELECT ic.contact_id, p.stored_name, p.thumb_name, p.width, p.height,
                ROW_NUMBER() OVER (PARTITION BY ic.contact_id ORDER BY p.created_at DESC, p.id DESC) AS rn
         FROM photos p
         JOIN imports i ON i.id = p.import_id
         JOIN import_contacts ic ON ic.import_id = i.id
         JOIN contacts c ON c.id = ic.contact_id
         WHERE c.space_id = ? AND c.deleted_at IS NULL AND i.deleted_at IS NULL AND p.deleted_at IS NULL
       ) WHERE rn = 1`,
      spaceId
    ),
  ]);
  const coverMap = new Map(covers.results.map(({ contact_id, ...cover }) => [contact_id, cover]));
  return c.json(rows.results.map((r) => ({ ...r, cover_photo: coverMap.get(r.id) || null })));
});

people.post('/contacts', async (c) => {
  const body = await jsonBody(c);
  const spaceId = await resolveAccessibleSpaceId(c, body.space_id || c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  const contact = await findOrCreateContact(c.env.DB, spaceId, body.name);
  if (!contact) return c.json({ error: '请填写人物名字。' }, 400);
  if (body.alias !== undefined) {
    const alias = String(body.alias || '').trim() || null;
    await run(c.env.DB, `UPDATE contacts SET alias = ? WHERE id = ?`, alias, contact.id);
    contact.alias = alias;
  }
  return c.json(contact, 201);
});

// 回收站（必须写在 /contacts/:id 之前）
people.get('/contacts/trash', async (c) => {
  const spaceId = await resolveAccessibleSpaceId(c, c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  return c.json(
    await all(
      c.env.DB,
      `SELECT id, name, alias, deleted_at FROM contacts WHERE space_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC`,
      spaceId
    )
  );
});

async function loadContact(c, extraWhere = '') {
  const contact = await first(c.env.DB, `SELECT * FROM contacts WHERE id = ? ${extraWhere}`, Number(c.req.param('id')));
  if (!contact || !(await isSpaceMember(c.env.DB, c.get('user').id, contact.space_id))) return null;
  return contact;
}

people.patch('/contacts/:id', async (c) => {
  const db = c.env.DB;
  const contact = await loadContact(c);
  if (!contact) return c.json({ error: '未找到该人物。' }, 404);
  const body = await jsonBody(c);
  const newName = body.name !== undefined ? String(body.name).trim() : contact.name;
  const newAlias = body.alias !== undefined ? String(body.alias || '').trim() || null : contact.alias;
  if (!newName) return c.json({ error: '人物名字不能为空。' }, 400);
  const dup = await first(
    db,
    `SELECT id FROM contacts WHERE space_id = ? AND name = ? COLLATE NOCASE AND id != ?`,
    contact.space_id,
    newName,
    contact.id
  );
  if (dup) return c.json({ error: '该空间内已存在同名人物。' }, 409);
  await run(db, `UPDATE contacts SET name = ?, alias = ? WHERE id = ?`, newName, newAlias, contact.id);
  return c.json(await first(db, `SELECT * FROM contacts WHERE id = ?`, contact.id));
});

// 软删除
people.delete('/contacts/:id', async (c) => {
  const contact = await loadContact(c, 'AND deleted_at IS NULL');
  if (!contact) return c.json({ error: '未找到可删除的人物。' }, 404);
  await run(c.env.DB, `UPDATE contacts SET deleted_at = ? WHERE id = ?`, nowISO(), contact.id);
  return c.json({ ok: true });
});

// 恢复
people.post('/contacts/:id/restore', async (c) => {
  const contact = await loadContact(c, 'AND deleted_at IS NOT NULL');
  if (!contact) return c.json({ error: '未在回收站中找到该人物。' }, 404);
  await run(c.env.DB, `UPDATE contacts SET deleted_at = NULL WHERE id = ?`, contact.id);
  return c.json({ ok: true });
});

// 彻底删除（imports.contact_id 与 import_contacts 由外键自动置空/级联删除）
people.delete('/contacts/:id/purge', async (c) => {
  const contact = await loadContact(c, 'AND deleted_at IS NOT NULL');
  if (!contact) return c.json({ error: '只能彻底删除回收站中的人物，请先删除该人物。' }, 404);
  await run(c.env.DB, `DELETE FROM contacts WHERE id = ?`, contact.id);
  return c.json({ ok: true });
});

// ---------- 日记（空间成员都能看，只能改自己写的） ----------

function validDate(s) {
  const d = new Date(s + 'T00:00:00Z');
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(d) && d.toISOString().slice(0, 10) === s;
}

people.get('/contacts/:id/diary', async (c) => {
  const contact = await loadContact(c, 'AND deleted_at IS NULL');
  if (!contact) return c.json({ error: '未找到该人物。' }, 404);
  return c.json(
    await all(
      c.env.DB,
      `SELECT d.id, d.user_id, u.display_name AS author_name, d.entry_date, d.content, d.updated_at
       FROM diary_entries d JOIN users u ON u.id = d.user_id
       WHERE d.contact_id = ? ORDER BY d.entry_date DESC, d.id DESC`,
      contact.id
    )
  );
});

people.put('/contacts/:id/diary/:date', async (c) => {
  const contact = await loadContact(c, 'AND deleted_at IS NULL');
  if (!contact) return c.json({ error: '未找到该人物。' }, 404);
  const date = c.req.param('date');
  if (!validDate(date)) return c.json({ error: '日期不正确。' }, 400);
  const content = String((await jsonBody(c)).content || '').trim();
  if (!content) return c.json({ error: '日记不能为空。' }, 400);
  if (content.length > 10000) return c.json({ error: '日记不能超过 10000 字。' }, 400);
  const ts = nowISO();
  await run(
    c.env.DB,
    `INSERT INTO diary_entries (contact_id, user_id, entry_date, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(contact_id, user_id, entry_date) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
    contact.id,
    c.get('user').id,
    date,
    content,
    ts,
    ts
  );
  return c.json({ ok: true });
});

people.delete('/contacts/:id/diary/:date', async (c) => {
  const contact = await loadContact(c, 'AND deleted_at IS NULL');
  if (!contact) return c.json({ error: '未找到该人物。' }, 404);
  await run(
    c.env.DB,
    `DELETE FROM diary_entries WHERE contact_id = ? AND user_id = ? AND entry_date = ?`,
    contact.id,
    c.get('user').id,
    c.req.param('date')
  );
  return c.json({ ok: true });
});

// ---------- 标签 ----------

people.get('/tags', async (c) => {
  const spaceId = await resolveAccessibleSpaceId(c, c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  return c.json(
    await all(
      c.env.DB,
      `SELECT t.id, t.space_id, t.name, t.created_at,
              COUNT(DISTINCT CASE WHEN i.deleted_at IS NULL THEN i.id END) AS import_count
       FROM tags t
       LEFT JOIN import_tags it ON it.tag_id = t.id
       LEFT JOIN imports i ON i.id = it.import_id
       WHERE t.space_id = ?
       GROUP BY t.id
       ORDER BY import_count DESC, t.name COLLATE NOCASE ASC`,
      spaceId
    )
  );
});

people.post('/tags', async (c) => {
  const body = await jsonBody(c);
  const spaceId = await resolveAccessibleSpaceId(c, body.space_id || c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  const tag = await findOrCreateTag(c.env.DB, spaceId, body.name);
  if (!tag) return c.json({ error: '请填写标签名称。' }, 400);
  return c.json(tag, 201);
});

async function loadTag(c) {
  const tag = await first(c.env.DB, `SELECT * FROM tags WHERE id = ?`, Number(c.req.param('id')));
  if (!tag || !(await isSpaceMember(c.env.DB, c.get('user').id, tag.space_id))) return null;
  return tag;
}

people.patch('/tags/:id', async (c) => {
  const db = c.env.DB;
  const tag = await loadTag(c);
  if (!tag) return c.json({ error: '未找到该标签。' }, 404);
  const newName = String((await jsonBody(c)).name || '').replace(/^#+/, '').trim();
  if (!newName) return c.json({ error: '标签名不能为空。' }, 400);
  const dup = await first(db, `SELECT id FROM tags WHERE space_id = ? AND name = ? COLLATE NOCASE AND id != ?`, tag.space_id, newName, tag.id);
  if (dup) return c.json({ error: '该空间已存在同名标签。' }, 409);
  await run(db, `UPDATE tags SET name = ? WHERE id = ?`, newName, tag.id);
  return c.json(await first(db, `SELECT * FROM tags WHERE id = ?`, tag.id));
});

people.delete('/tags/:id', async (c) => {
  const tag = await loadTag(c);
  if (!tag) return c.json({ error: '未找到该标签。' }, 404);
  await run(c.env.DB, `DELETE FROM tags WHERE id = ?`, tag.id);
  return c.json({ ok: true });
});

export default people;

const express = require('express');
const {
  db,
  nowISO,
  isSpaceMember,
  findOrCreateContact,
  requireAuth,
  resolveAccessibleSpaceId,
} = require('../lib/db');

const router = express.Router();

router.use('/contacts', requireAuth);

router.get('/contacts', (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });

  const rows = db
    .prepare(`
      SELECT c.id, c.space_id, c.name, c.alias, c.avatar_color, c.created_at,
             COUNT(DISTINCT CASE WHEN i.deleted_at IS NULL THEN i.id END) AS import_count,
             COUNT(DISTINCT CASE WHEN i.deleted_at IS NULL AND p.deleted_at IS NULL THEN p.id END) AS photo_count,
             MAX(CASE WHEN i.deleted_at IS NULL THEN COALESCE(i.updated_at, i.created_at) END) AS latest_activity
      FROM contacts c
      LEFT JOIN import_contacts ic ON ic.contact_id = c.id
      LEFT JOIN imports i ON i.id = ic.import_id
      LEFT JOIN photos p ON p.import_id = i.id
      WHERE c.space_id = ? AND c.deleted_at IS NULL
      GROUP BY c.id
      ORDER BY latest_activity IS NULL ASC, latest_activity DESC, c.name COLLATE NOCASE ASC
    `)
    .all(spaceId);

  const coverStmt = db.prepare(`
    SELECT p.stored_name, p.thumb_name, p.width, p.height
    FROM photos p
    JOIN imports i ON i.id = p.import_id
    JOIN import_contacts ic ON ic.import_id = i.id
    WHERE ic.contact_id = ? AND i.deleted_at IS NULL AND p.deleted_at IS NULL
    ORDER BY p.created_at DESC, p.id DESC
    LIMIT 1
  `);

  const enriched = rows.map((r) => ({
    ...r,
    cover_photo: coverStmt.get(r.id) || null,
  }));

  res.json(enriched);
});

router.post('/contacts', express.json(), (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, (req.body && req.body.space_id) || req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });

  const name = req.body && req.body.name;
  const contact = findOrCreateContact(spaceId, name);
  if (!contact) return res.status(400).json({ error: '请填写人物名字。' });

  if (req.body && req.body.alias !== undefined) {
    const alias = String(req.body.alias || '').trim() || null;
    db.prepare(`UPDATE contacts SET alias = ? WHERE id = ?`).run(alias, contact.id);
    contact.alias = alias;
  }

  res.status(201).json(contact);
});

router.patch('/contacts/:id', express.json(), (req, res) => {
  const contact = db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(req.params.id);
  if (!contact || !isSpaceMember(req.user.id, contact.space_id)) {
    return res.status(404).json({ error: '未找到该人物。' });
  }

  const newName = req.body && req.body.name !== undefined ? String(req.body.name).trim() : contact.name;
  const newAlias =
    req.body && req.body.alias !== undefined ? String(req.body.alias || '').trim() || null : contact.alias;

  if (!newName) return res.status(400).json({ error: '人物名字不能为空。' });

  const dup = db
    .prepare(`SELECT id FROM contacts WHERE space_id = ? AND name = ? COLLATE NOCASE AND id != ?`)
    .get(contact.space_id, newName, contact.id);
  if (dup) return res.status(409).json({ error: '该空间内已存在同名人物。' });

  db.prepare(`UPDATE contacts SET name = ?, alias = ? WHERE id = ?`).run(newName, newAlias, contact.id);
  res.json(db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(contact.id));
});

// 回收站
router.get('/contacts/trash', (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });

  const rows = db
    .prepare(`SELECT id, name, alias, deleted_at FROM contacts WHERE space_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC`)
    .all(spaceId);
  res.json(rows);
});

// 软删除
router.delete('/contacts/:id', (req, res) => {
  const contact = db.prepare(`SELECT * FROM contacts WHERE id = ? AND deleted_at IS NULL`).get(req.params.id);
  if (!contact || !isSpaceMember(req.user.id, contact.space_id)) {
    return res.status(404).json({ error: '未找到可删除的人物。' });
  }
  db.prepare(`UPDATE contacts SET deleted_at = ? WHERE id = ?`).run(nowISO(), contact.id);
  res.json({ ok: true });
});

// 恢复
router.post('/contacts/:id/restore', (req, res) => {
  const contact = db.prepare(`SELECT * FROM contacts WHERE id = ? AND deleted_at IS NOT NULL`).get(req.params.id);
  if (!contact || !isSpaceMember(req.user.id, contact.space_id)) {
    return res.status(404).json({ error: '未在回收站中找到该人物。' });
  }
  db.prepare(`UPDATE contacts SET deleted_at = NULL WHERE id = ?`).run(contact.id);
  res.json({ ok: true });
});

// 彻底删除
router.delete('/contacts/:id/purge', (req, res) => {
  const contact = db.prepare(`SELECT * FROM contacts WHERE id = ? AND deleted_at IS NOT NULL`).get(req.params.id);
  if (!contact || !isSpaceMember(req.user.id, contact.space_id)) {
    return res.status(404).json({ error: '只能彻底删除回收站中的人物，请先删除该人物。' });
  }
  const tx = db.transaction(() => {
    db.prepare(`UPDATE imports SET contact_id = NULL WHERE contact_id = ?`).run(contact.id);
    db.prepare(`DELETE FROM import_contacts WHERE contact_id = ?`).run(contact.id);
    db.prepare(`DELETE FROM contacts WHERE id = ?`).run(contact.id);
  });
  tx();
  res.json({ ok: true });
});

module.exports = router;

const express = require('express');
const {
  db,
  isSpaceMember,
  findOrCreateTag,
  requireAuth,
  resolveAccessibleSpaceId,
} = require('../lib/db');

const router = express.Router();

router.use('/tags', requireAuth);

router.get('/tags', (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });

  const rows = db
    .prepare(`
      SELECT t.id, t.space_id, t.name, t.created_at,
             COUNT(DISTINCT CASE WHEN i.deleted_at IS NULL THEN i.id END) AS import_count
      FROM tags t
      LEFT JOIN import_tags it ON it.tag_id = t.id
      LEFT JOIN imports i ON i.id = it.import_id
      WHERE t.space_id = ?
      GROUP BY t.id
      ORDER BY import_count DESC, t.name COLLATE NOCASE ASC
    `)
    .all(spaceId);
  res.json(rows);
});

router.post('/tags', express.json(), (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, (req.body && req.body.space_id) || req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });

  const tag = findOrCreateTag(spaceId, req.body && req.body.name);
  if (!tag) return res.status(400).json({ error: '请填写标签名称。' });
  res.status(201).json(tag);
});

router.patch('/tags/:id', express.json(), (req, res) => {
  const tag = db.prepare(`SELECT * FROM tags WHERE id = ?`).get(req.params.id);
  if (!tag || !isSpaceMember(req.user.id, tag.space_id)) {
    return res.status(404).json({ error: '未找到该标签。' });
  }
  const newName = String((req.body && req.body.name) || '').replace(/^#+/, '').trim();
  if (!newName) return res.status(400).json({ error: '标签名不能为空。' });

  const dup = db
    .prepare(`SELECT id FROM tags WHERE space_id = ? AND name = ? COLLATE NOCASE AND id != ?`)
    .get(tag.space_id, newName, tag.id);
  if (dup) return res.status(409).json({ error: '该空间已存在同名标签。' });

  db.prepare(`UPDATE tags SET name = ? WHERE id = ?`).run(newName, tag.id);
  res.json(db.prepare(`SELECT * FROM tags WHERE id = ?`).get(tag.id));
});

router.delete('/tags/:id', (req, res) => {
  const tag = db.prepare(`SELECT * FROM tags WHERE id = ?`).get(req.params.id);
  if (!tag || !isSpaceMember(req.user.id, tag.space_id)) {
    return res.status(404).json({ error: '未找到该标签。' });
  }
  db.prepare(`DELETE FROM tags WHERE id = ?`).run(tag.id);
  res.json({ ok: true });
});

module.exports = router;

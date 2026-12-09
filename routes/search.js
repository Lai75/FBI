const express = require('express');
const {
  db,
  trigramFtsAvailable,
  getUserSpaceIds,
  requireAuth,
  resolveAccessibleSpaceId,
} = require('../lib/db');

const router = express.Router();

router.get('/search', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  const sender = String(req.query.sender || '').trim();
  const contactId = String(req.query.contactId || '').trim();
  const tagId = String(req.query.tagId || '').trim();
  const hasPhotos = req.query.hasPhotos === '1' || req.query.hasPhotos === 'true';
  const dateFrom = String(req.query.dateFrom || '').trim();
  const dateTo = String(req.query.dateTo || '').trim();
  const scope = String(req.query.scope || 'space').trim(); // 'space' | 'all'

  let targetSpaceIds = [];
  if (scope === 'all') {
    targetSpaceIds = getUserSpaceIds(req.user.id);
  } else {
    const sid = resolveAccessibleSpaceId(req, req.query.spaceId);
    if (!sid) return res.status(403).json({ error: '无权访问该空间。' });
    targetSpaceIds = [sid];
  }

  if (!targetSpaceIds.length) {
    return res.json({ records: [], photos: [], messages: [], batches: [] });
  }

  if (!q && !sender && !contactId && !tagId && !hasPhotos && !dateFrom && !dateTo) {
    return res.json({ records: [], photos: [], messages: [], batches: [] });
  }

  const spacePlaceholders = targetSpaceIds.map((_, idx) => `@sp${idx}`).join(',');
  const baseParams = {};
  targetSpaceIds.forEach((id, idx) => {
    baseParams[`sp${idx}`] = id;
  });

  const baseImportClauses = [`i.space_id IN (${spacePlaceholders})`, 'i.deleted_at IS NULL'];
  if (contactId) {
    baseImportClauses.push(
      `EXISTS (SELECT 1 FROM import_contacts ic WHERE ic.import_id = i.id AND ic.contact_id = @contactId)`
    );
    baseParams.contactId = Number(contactId);
  }
  if (tagId) {
    baseImportClauses.push(
      `EXISTS (SELECT 1 FROM import_tags it WHERE it.import_id = i.id AND it.tag_id = @tagId)`
    );
    baseParams.tagId = Number(tagId);
  }
  if (hasPhotos) {
    baseImportClauses.push(
      `EXISTS (SELECT 1 FROM photos p0 WHERE p0.import_id = i.id AND p0.deleted_at IS NULL)`
    );
  }

  // 1. 检索匹配的档案记录（标题、备注、来源、人物名/别名、#标签）
  const recordClauses = [...baseImportClauses];
  const recordParams = { ...baseParams };
  if (dateFrom) {
    recordClauses.push(`i.created_at >= @recFrom`);
    recordParams.recFrom = dateFrom;
  }
  if (dateTo) {
    recordClauses.push(`i.created_at <= @recTo`);
    recordParams.recTo = dateTo + (dateTo.length === 10 ? 'T23:59:59.999Z' : '');
  }
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    terms.forEach((term, idx) => {
      const k = `rq${idx}`;
      recordParams[k] = `%${term}%`;
      recordClauses.push(`(
        i.title LIKE @${k} COLLATE NOCASE
        OR i.note LIKE @${k} COLLATE NOCASE
        OR i.source LIKE @${k} COLLATE NOCASE
        OR EXISTS (
          SELECT 1 FROM import_contacts ic2
          JOIN contacts c2 ON c2.id = ic2.contact_id
          WHERE ic2.import_id = i.id AND c2.deleted_at IS NULL
            AND (c2.name LIKE @${k} COLLATE NOCASE OR c2.alias LIKE @${k} COLLATE NOCASE)
        )
        OR EXISTS (
          SELECT 1 FROM import_tags it2
          JOIN tags t2 ON t2.id = it2.tag_id
          WHERE it2.import_id = i.id AND t2.name LIKE @${k} COLLATE NOCASE
        )
      )`);
    });
  }

  const records = db
    .prepare(`
      SELECT i.id, i.space_id, s.name AS space_name, i.title, i.note, i.source, i.type,
             i.created_at, u.display_name AS creator_name,
             (SELECT COUNT(*) FROM photos p WHERE p.import_id = i.id AND p.deleted_at IS NULL) AS photo_count,
             (SELECT COUNT(*) FROM messages m WHERE m.import_id = i.id) AS message_count
      FROM imports i
      JOIN spaces s ON s.id = i.space_id
      LEFT JOIN users u ON u.id = i.created_by
      WHERE ${recordClauses.join(' AND ')}
      ORDER BY i.pinned DESC, i.created_at DESC
      LIMIT 60
    `)
    .all(recordParams);

  // 2. 检索匹配的截图（本地 OCR 识别出的图片文字、图片说明、文件名）
  let photos = [];
  if (q || hasPhotos || contactId || tagId) {
    const photoClauses = [...baseImportClauses, 'p.deleted_at IS NULL'];
    const photoParams = { ...baseParams };
    if (dateFrom) {
      photoClauses.push(`p.created_at >= @pFrom`);
      photoParams.pFrom = dateFrom;
    }
    if (dateTo) {
      photoClauses.push(`p.created_at <= @pTo`);
      photoParams.pTo = dateTo + (dateTo.length === 10 ? 'T23:59:59.999Z' : '');
    }
    if (q) {
      const terms = q.split(/\s+/).filter(Boolean);
      terms.forEach((term, idx) => {
        const k = `pq${idx}`;
        photoParams[k] = `%${term}%`;
        photoClauses.push(`(
          p.ocr_text LIKE @${k} COLLATE NOCASE
          OR p.caption LIKE @${k} COLLATE NOCASE
          OR p.filename LIKE @${k} COLLATE NOCASE
        )`);
      });
    }
    photos = db
      .prepare(`
        SELECT p.id, p.import_id, p.stored_name, p.thumb_name, p.width, p.height,
               p.filename, p.caption, p.ocr_text, p.created_at,
               u.display_name AS uploader_name,
               i.space_id, s.name AS space_name, i.title AS import_title
        FROM photos p
        JOIN imports i ON i.id = p.import_id
        JOIN spaces s ON s.id = i.space_id
        LEFT JOIN users u ON u.id = p.uploaded_by
        WHERE ${photoClauses.join(' AND ')}
        ORDER BY p.created_at DESC
        LIMIT 100
      `)
      .all(photoParams);
  }

  // 3. 检索匹配的聊天气泡消息（3字及以上优先走 FTS5 trigram 索引，短词或 0 命中自动走 LIKE 保证 100% 中文召回）
  const msgClauses = [...baseImportClauses];
  const msgParams = { ...baseParams };

  if (sender) {
    msgClauses.push(`m.sender LIKE @sender COLLATE NOCASE`);
    msgParams.sender = `%${sender}%`;
  }
  if (dateFrom) {
    msgClauses.push(`COALESCE(m.sent_at, i.created_at) >= @dateFrom`);
    msgParams.dateFrom = dateFrom;
  }
  if (dateTo) {
    msgClauses.push(`COALESCE(m.sent_at, i.created_at) <= @dateTo`);
    msgParams.dateTo = dateTo + (dateTo.length === 10 ? 'T23:59:59.999Z' : '');
  }

  let messages = null;
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const canUseTrigram =
    terms.length > 0 && trigramFtsAvailable && terms.every((t) => [...t].length >= 3);

  if (canUseTrigram) {
    const ftsQuery = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
    const sql = `
      SELECT m.*, i.space_id, s.name AS space_name, i.title AS import_title
      FROM messages_trigram_fts f
      JOIN messages m ON m.id = f.rowid
      JOIN imports i ON i.id = m.import_id
      JOIN spaces s ON s.id = i.space_id
      WHERE f MATCH @ftsQuery AND ${msgClauses.join(' AND ')}
      ORDER BY m.sent_at IS NULL, m.sent_at DESC, m.id DESC
      LIMIT 200
    `;
    try {
      messages = db.prepare(sql).all({ ...msgParams, ftsQuery });
      if (messages.length === 0) messages = null; // 兜底再走一次 LIKE 确保特殊标点不漏搜
    } catch (e) {
      messages = null;
    }
  }

  if (!messages) {
    const likeClauses = [...msgClauses];
    const likeParams = { ...msgParams };
    terms.forEach((term, idx) => {
      const k = `mq${idx}`;
      likeParams[k] = `%${term}%`;
      likeClauses.push(`(m.content LIKE @${k} COLLATE NOCASE OR m.sender LIKE @${k} COLLATE NOCASE)`);
    });
    messages = db
      .prepare(`
        SELECT m.*, i.space_id, s.name AS space_name, i.title AS import_title
        FROM messages m
        JOIN imports i ON i.id = m.import_id
        JOIN spaces s ON s.id = i.space_id
        WHERE ${likeClauses.join(' AND ')}
        ORDER BY m.sent_at IS NULL, m.sent_at DESC, m.id DESC
        LIMIT 200
      `)
      .all(likeParams);
  }

  res.json({
    records,
    photos,
    messages,
    batches: records, // 向下兼容旧字段名
  });
});

module.exports = router;

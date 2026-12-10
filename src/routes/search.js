import { Hono } from 'hono';
import { all, IN, getUserSpaceIds, requireAuth, resolveAccessibleSpaceId } from '../lib.js';

const search = new Hono();

// D1 不支持命名参数：每条查询用一个 params 数组，按 SQL 中出现的顺序 push
function builder() {
  const params = [];
  return { params, p: (v) => (params.push(v), '?') };
}

search.get('/search', requireAuth, async (c) => {
  const db = c.env.DB;
  const qs = (k) => String(c.req.query(k) || '').trim();
  const q = qs('q');
  const sender = qs('sender');
  const contactId = qs('contactId');
  const tagId = qs('tagId');
  const hasPhotos = c.req.query('hasPhotos') === '1' || c.req.query('hasPhotos') === 'true';
  const dateFrom = qs('dateFrom');
  const dateTo = qs('dateTo');
  const dateToFull = dateTo + (dateTo.length === 10 ? 'T23:59:59.999Z' : '');
  const scope = qs('scope') || 'space'; // 'space' | 'all'
  const empty = { records: [], photos: [], messages: [], batches: [] };

  let targetSpaceIds;
  if (scope === 'all') {
    targetSpaceIds = await getUserSpaceIds(db, c.get('user').id);
  } else {
    const sid = await resolveAccessibleSpaceId(c, c.req.query('spaceId'));
    if (!sid) return c.json({ error: '无权访问该空间。' }, 403);
    targetSpaceIds = [sid];
  }
  if (!targetSpaceIds.length) return c.json(empty);
  if (!q && !sender && !contactId && !tagId && !hasPhotos && !dateFrom && !dateTo) return c.json(empty);

  const spacesJson = JSON.stringify(targetSpaceIds);
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];

  function baseImportClauses(b) {
    const out = [`i.space_id IN (SELECT value FROM json_each(${b.p(spacesJson)}))`, 'i.deleted_at IS NULL'];
    if (contactId) {
      out.push(`EXISTS (SELECT 1 FROM import_contacts ic WHERE ic.import_id = i.id AND ic.contact_id = ${b.p(Number(contactId))})`);
    }
    if (tagId) {
      out.push(`EXISTS (SELECT 1 FROM import_tags it WHERE it.import_id = i.id AND it.tag_id = ${b.p(Number(tagId))})`);
    }
    if (hasPhotos) {
      out.push(`EXISTS (SELECT 1 FROM photos p0 WHERE p0.import_id = i.id AND p0.deleted_at IS NULL)`);
    }
    return out;
  }

  // 1. 档案记录（标题、备注、来源、人物名/别名、#标签）
  const rb = builder();
  const recordClauses = baseImportClauses(rb);
  if (dateFrom) recordClauses.push(`i.created_at >= ${rb.p(dateFrom)}`);
  if (dateTo) recordClauses.push(`i.created_at <= ${rb.p(dateToFull)}`);
  terms.forEach((term) => {
    const like = `%${term}%`;
    recordClauses.push(`(
      i.title LIKE ${rb.p(like)} COLLATE NOCASE
      OR i.note LIKE ${rb.p(like)} COLLATE NOCASE
      OR i.source LIKE ${rb.p(like)} COLLATE NOCASE
      OR EXISTS (
        SELECT 1 FROM import_contacts ic2 JOIN contacts c2 ON c2.id = ic2.contact_id
        WHERE ic2.import_id = i.id AND c2.deleted_at IS NULL
          AND (c2.name LIKE ${rb.p(like)} COLLATE NOCASE OR c2.alias LIKE ${rb.p(like)} COLLATE NOCASE))
      OR EXISTS (
        SELECT 1 FROM import_tags it2 JOIN tags t2 ON t2.id = it2.tag_id
        WHERE it2.import_id = i.id AND t2.name LIKE ${rb.p(like)} COLLATE NOCASE)
    )`);
  });
  const recordsP = all(
    db,
    `SELECT i.id, i.space_id, s.name AS space_name, i.title, i.note, i.source, i.type,
            i.created_at, u.display_name AS creator_name,
            (SELECT COUNT(*) FROM photos p WHERE p.import_id = i.id AND p.deleted_at IS NULL) AS photo_count,
            (SELECT COUNT(*) FROM messages m WHERE m.import_id = i.id) AS message_count
     FROM imports i
     JOIN spaces s ON s.id = i.space_id
     LEFT JOIN users u ON u.id = i.created_by
     WHERE ${recordClauses.join(' AND ')}
     ORDER BY i.pinned DESC, i.created_at DESC
     LIMIT 60`,
    ...rb.params
  );

  // 2. 截图（浏览器 OCR 识别出的文字、图片说明、文件名）
  let photosP = Promise.resolve([]);
  if (q || hasPhotos || contactId || tagId) {
    const pb = builder();
    const photoClauses = [...baseImportClauses(pb), 'p.deleted_at IS NULL'];
    if (dateFrom) photoClauses.push(`p.created_at >= ${pb.p(dateFrom)}`);
    if (dateTo) photoClauses.push(`p.created_at <= ${pb.p(dateToFull)}`);
    terms.forEach((term) => {
      const like = `%${term}%`;
      photoClauses.push(`(
        p.ocr_text LIKE ${pb.p(like)} COLLATE NOCASE
        OR p.caption LIKE ${pb.p(like)} COLLATE NOCASE
        OR p.filename LIKE ${pb.p(like)} COLLATE NOCASE
      )`);
    });
    photosP = all(
      db,
      `SELECT p.id, p.import_id, p.stored_name, p.thumb_name, p.width, p.height,
              p.filename, p.caption, p.ocr_text, p.created_at,
              u.display_name AS uploader_name,
              i.space_id, s.name AS space_name, i.title AS import_title
       FROM photos p
       JOIN imports i ON i.id = p.import_id
       JOIN spaces s ON s.id = i.space_id
       LEFT JOIN users u ON u.id = p.uploaded_by
       WHERE ${photoClauses.join(' AND ')}
       ORDER BY p.created_at DESC
       LIMIT 100`,
      ...pb.params
    );
  }

  // 3. 聊天消息：3 字及以上优先走 FTS5 trigram 索引；短词、0 命中或索引不可用时走 LIKE，保证中文 100% 召回
  function messageClauses(b) {
    const out = baseImportClauses(b);
    if (sender) out.push(`m.sender LIKE ${b.p(`%${sender}%`)} COLLATE NOCASE`);
    if (dateFrom) out.push(`COALESCE(m.sent_at, i.created_at) >= ${b.p(dateFrom)}`);
    if (dateTo) out.push(`COALESCE(m.sent_at, i.created_at) <= ${b.p(dateToFull)}`);
    return out;
  }

  const messagesP = (async () => {
    if (terms.length > 0 && terms.every((t) => [...t].length >= 3)) {
      const fb = builder();
      const ftsQuery = fb.p(terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' '));
      const clauses = messageClauses(fb);
      try {
        const hits = await all(
          db,
          `SELECT m.*, i.space_id, s.name AS space_name, i.title AS import_title
           FROM messages_trigram_fts f
           JOIN messages m ON m.id = f.rowid
           JOIN imports i ON i.id = m.import_id
           JOIN spaces s ON s.id = i.space_id
           WHERE f MATCH ${ftsQuery} AND ${clauses.join(' AND ')}
           ORDER BY m.sent_at IS NULL, m.sent_at DESC, m.id DESC
           LIMIT 200`,
          ...fb.params
        );
        if (hits.length) return hits;
      } catch (e) {
        // 索引不可用时走 LIKE
      }
    }
    const lb = builder();
    const clauses = messageClauses(lb);
    terms.forEach((term) => {
      const like = `%${term}%`;
      clauses.push(`(m.content LIKE ${lb.p(like)} COLLATE NOCASE OR m.sender LIKE ${lb.p(like)} COLLATE NOCASE)`);
    });
    return all(
      db,
      `SELECT m.*, i.space_id, s.name AS space_name, i.title AS import_title
       FROM messages m
       JOIN imports i ON i.id = m.import_id
       JOIN spaces s ON s.id = i.space_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY m.sent_at IS NULL, m.sent_at DESC, m.id DESC
       LIMIT 200`,
      ...lb.params
    );
  })();

  const [records, photos, messages] = await Promise.all([recordsP, photosP, messagesP]);
  return c.json({ records, photos, messages, batches: records });
});

export default search;

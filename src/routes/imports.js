import { Hono } from 'hono';
import {
  all,
  first,
  run,
  stmt,
  IN,
  insertId,
  nowISO,
  jsonBody,
  isSpaceMember,
  syncImportContactsStmts,
  syncImportTagsStmts,
  insertMessagesStmts,
  insertPhotosStmts,
  requireAuth,
  resolveAccessibleSpaceId,
  deleteOrphanBlobs,
  photoKeys,
} from '../lib.js';
import { parseChatText, decodeTextBuffer } from '../parser.js';
import { storeUploadedPhotos, discardStored, photoIdsFor, UploadError } from './photos.js';

const records = new Hono();

const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;

function parseArrayField(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map((v) => String(v || '').trim()).filter(Boolean);
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map((v) => String(v || '').trim()).filter(Boolean);
      } catch (e) { /* fall through */ }
    }
    return trimmed.split(/[,，]/).map((v) => v.trim()).filter(Boolean);
  }
  return [];
}

function dateLabel() {
  return new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric', timeZone: 'Asia/Kuala_Lumpur' });
}

function buildAutoTitle({ rawTitle, note, contactNames, photoCount, messageCount }) {
  const cleanTitle = String(rawTitle || '').trim();
  if (cleanTitle) return cleanTitle;
  if (note) {
    const firstLine = String(note).split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (firstLine) return firstLine.length > 30 ? firstLine.slice(0, 30) + '…' : firstLine;
  }
  const people = (contactNames || []).filter(Boolean);
  if (people.length) {
    const suffix = photoCount > 0 ? '截图/记录' : '聊天记录';
    return `关于 ${people.slice(0, 3).join('、')} 的${suffix} · ${dateLabel()}`;
  }
  if (photoCount > 0 && messageCount > 0) return `图文记录 (${photoCount}图) · ${dateLabel()}`;
  if (photoCount > 0) return `截图存档 (${photoCount}张) · ${dateLabel()}`;
  return `聊天记录 (${messageCount}条) · ${dateLabel()}`;
}

async function enrichImportsList(db, rows) {
  if (!rows.length) return [];
  const ids = JSON.stringify(rows.map((r) => r.id));
  const [contactRows, tagRows, photoRows] = await db.batch([
    stmt(
      db,
      `SELECT ic.import_id, c.id, c.name, c.alias, c.avatar_color
       FROM import_contacts ic JOIN contacts c ON c.id = ic.contact_id
       WHERE ic.import_id IN ${IN} AND c.deleted_at IS NULL`,
      ids
    ),
    stmt(
      db,
      `SELECT it.import_id, t.id, t.name FROM import_tags it JOIN tags t ON t.id = it.tag_id WHERE it.import_id IN ${IN}`,
      ids
    ),
    // 每条记录最多 4 张预览图
    stmt(
      db,
      `SELECT id, import_id, stored_name, thumb_name, width, height, uploader_name FROM (
         SELECT p.id, p.import_id, p.stored_name, p.thumb_name, p.width, p.height, u.display_name AS uploader_name,
                ROW_NUMBER() OVER (PARTITION BY p.import_id ORDER BY p.seq ASC, p.id ASC) AS rn
         FROM photos p LEFT JOIN users u ON u.id = p.uploaded_by
         WHERE p.import_id IN ${IN} AND p.deleted_at IS NULL
       ) WHERE rn <= 4 ORDER BY import_id, rn`,
      ids
    ),
  ]);

  const group = (list, pick) => {
    const m = new Map();
    list.forEach((r) => {
      if (!m.has(r.import_id)) m.set(r.import_id, []);
      m.get(r.import_id).push(pick(r));
    });
    return m;
  };
  const contactsMap = group(contactRows.results, ({ id, name, alias, avatar_color }) => ({ id, name, alias, avatar_color }));
  const tagsMap = group(tagRows.results, ({ id, name }) => ({ id, name }));
  const photosMap = group(photoRows.results, (p) => p);

  return rows.map((r) => {
    const contacts = contactsMap.get(r.id) || [];
    return {
      ...r,
      pinned: Boolean(r.pinned),
      contacts,
      contact_name: contacts[0] ? contacts[0].name : r.contact_name || null,
      tags: tagsMap.get(r.id) || [],
      preview_photos: photosMap.get(r.id) || [],
    };
  });
}

async function loadImport(c, where = 'deleted_at IS NULL') {
  const imp = await first(c.env.DB, `SELECT * FROM imports WHERE id = ? AND ${where}`, Number(c.req.param('id')));
  if (!imp || !(await isSpaceMember(c.env.DB, c.get('user').id, imp.space_id))) return null;
  return imp;
}

// ---- 一屏「随手存」统一接口（同时支持图文混存、多图、备注、可选聊天气泡）----
// multipart：照片走 photos[] + thumbs[] + photo_meta（见 photos.js）；也接受纯 JSON
records.post('/records', requireAuth, async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const isMultipart = (c.req.header('content-type') || '').includes('multipart/form-data');

  let body = {};
  let form = null;
  if (isMultipart) {
    try {
      form = await c.req.formData();
    } catch (e) {
      return c.json({ error: '上传内容格式不正确。' }, 400);
    }
    for (const [k, v] of form.entries()) if (typeof v === 'string' && !(k in body)) body[k] = v;
  } else {
    body = await jsonBody(c);
  }

  const spaceId = await resolveAccessibleSpaceId(c, body.space_id);
  if (!spaceId) return c.json({ error: '无权写入目标空间。' }, 403);

  const note = String(body.note || '').trim() || null;
  const source = String(body.source || '').trim() || null;
  const timezone = String(body.timezone || 'local').trim() || 'local';
  const primarySender = String(body.primary_sender || '').trim() || null;
  const pinned = body.pinned === true || body.pinned === '1' || body.pinned === 'true' ? 1 : 0;
  const contactNames = parseArrayField(body.contact_names || body.contact_name);
  const tagNames = parseArrayField(body.tag_names);

  let messages = [];
  if (Array.isArray(body.messages)) {
    messages = body.messages;
  } else if (body.messages_json) {
    try {
      const parsed = JSON.parse(body.messages_json);
      if (Array.isArray(parsed)) messages = parsed;
    } catch (e) { /* ignore */ }
  }
  messages = messages.filter((m) => m && String(m.content || '').trim());

  const fileCount = form ? form.getAll('photos').filter((v) => typeof v !== 'string').length : 0;
  if (fileCount === 0 && !note && messages.length === 0) {
    return c.json({ error: '请至少上传一张截图，或填写备注/聊天内容。' }, 400);
  }

  let stored = [];
  if (form) {
    try {
      stored = await storeUploadedPhotos(c.env, form);
    } catch (e) {
      if (e instanceof UploadError) return c.json({ error: e.message }, 400);
      throw e;
    }
  }

  let type = 'mixed';
  if (stored.length > 0 && !note && messages.length === 0) type = 'photo';
  else if (stored.length === 0) type = 'text';

  const title = buildAutoTitle({
    rawTitle: body.title,
    note,
    contactNames,
    photoCount: stored.length,
    messageCount: messages.length,
  });
  const ts = nowISO();

  let importId;
  try {
    importId = await insertId(
      db,
      `INSERT INTO imports (space_id, title, note, source, timezone, status, type, primary_sender, pinned,
                            created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?)`,
      spaceId,
      title,
      note,
      source,
      timezone,
      type,
      primarySender,
      pinned,
      me.id,
      me.id,
      ts,
      ts
    );
    // ponytail: 记录本身先插入拿 id，其余内容一个 batch 原子写入；若 batch 失败会留下一条空记录（可在页面删除）
    await db.batch([
      ...syncImportContactsStmts(db, importId, spaceId, contactNames),
      ...syncImportTagsStmts(db, importId, spaceId, tagNames),
      ...insertMessagesStmts(db, importId, messages, 0, me.id),
      ...insertPhotosStmts(db, importId, stored, 0, me.id, ts),
    ]);
  } catch (e) {
    await discardStored(c.env, stored);
    throw e;
  }
  return c.json({ id: importId, photos: stored.length ? await photoIdsFor(db, importId, stored) : [] }, 201);
});

// ---- 预览聊天文本（不落库，支持 UTF-8 / GBK 自动编码识别）----
records.post('/imports/preview', requireAuth, async (c) => {
  let text = '';
  let filename = '';
  const ct = c.req.header('content-type') || '';
  if (ct.includes('multipart/form-data')) {
    let form;
    try {
      form = await c.req.formData();
    } catch (e) {
      return c.json({ error: '文件上传失败：' + e.message }, 400);
    }
    const file = form.get('file');
    if (file && typeof file !== 'string') {
      if (file.size > MAX_TEXT_FILE_BYTES) {
        return c.json({ error: '文件超过 10MB 上限，请拆分后重试或改用粘贴文本。' }, 400);
      }
      filename = file.name || '';
      const lower = filename.toLowerCase();
      if (!lower.endsWith('.txt') && !lower.endsWith('.csv')) {
        return c.json({ error: '仅支持 .txt 或 .csv 文件。' }, 400);
      }
      text = decodeTextBuffer(new Uint8Array(await file.arrayBuffer()));
    } else {
      text = String(form.get('text') || '');
      filename = String(form.get('filename') || '');
    }
  } else {
    const body = await jsonBody(c);
    text = body.text || '';
    filename = body.filename || '';
  }

  if (!text || !text.trim()) return c.json({ error: '内容为空，请粘贴聊天文本或选择文件。' }, 400);
  const result = parseChatText({ text, filename });
  if (result.messages.length === 0) {
    return c.json({ error: '未能从内容中解析出任何消息。', warnings: result.warnings }, 400);
  }
  return c.json(result);
});

// ---- 事后编辑元数据、备注、人物与标签（空间内平等共编）----
records.patch('/imports/:id', requireAuth, async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const imp = await loadImport(c);
  if (!imp) return c.json({ error: '未找到该记录或无权修改。' }, 404);

  const body = await jsonBody(c);
  const title = body.title !== undefined ? String(body.title).trim() || imp.title : imp.title;
  const note = body.note !== undefined ? String(body.note || '').trim() || null : imp.note;
  const source = body.source !== undefined ? String(body.source || '').trim() || null : imp.source;
  const primarySender =
    body.primary_sender !== undefined ? String(body.primary_sender || '').trim() || null : imp.primary_sender;
  const pinned = body.pinned !== undefined ? (body.pinned ? 1 : 0) : imp.pinned;

  await db.batch([
    stmt(
      db,
      `UPDATE imports SET title = ?, note = ?, source = ?, primary_sender = ?, pinned = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
      title,
      note,
      source,
      primarySender,
      pinned,
      me.id,
      nowISO(),
      imp.id
    ),
    ...(body.contact_names !== undefined
      ? syncImportContactsStmts(db, imp.id, imp.space_id, parseArrayField(body.contact_names))
      : []),
    ...(body.tag_names !== undefined ? syncImportTagsStmts(db, imp.id, imp.space_id, parseArrayField(body.tag_names)) : []),
  ]);
  return c.json({ ok: true });
});

// ---- 往任意记录追加消息或好友补充留言 ----
records.post('/imports/:id/messages', requireAuth, async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const imp = await loadImport(c);
  if (!imp) return c.json({ error: '未找到该记录或无权操作。' }, 404);

  const body = await jsonBody(c);
  const text = String(body.text || '').trim();
  if (!text) return c.json({ error: '请输入要追加的内容。' }, 400);

  let toInsert;
  let warnings = [];
  if (body.as_comment) {
    toInsert = [{ sent_at: nowISO(), sender: String(body.sender || me.display_name).trim(), content: text, needs_review: 0 }];
  } else {
    const result = parseChatText({ text, filename: '' });
    if (result.messages.length === 0) {
      return c.json({ error: '未能从内容中解析出任何消息。', warnings: result.warnings }, 400);
    }
    toInsert = result.messages;
    warnings = result.warnings;
  }

  const stats = await first(
    db,
    `SELECT (SELECT COALESCE(MAX(seq), -1) FROM messages WHERE import_id = ?1) AS max_seq,
            (SELECT COUNT(*) FROM photos WHERE import_id = ?1 AND deleted_at IS NULL) AS photo_count`,
    imp.id
  );
  await db.batch([
    ...insertMessagesStmts(db, imp.id, toInsert, stats.max_seq + 1, me.id),
    stmt(
      db,
      `UPDATE imports SET type = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
      stats.photo_count > 0 ? 'mixed' : 'text',
      me.id,
      nowISO(),
      imp.id
    ),
  ]);
  return c.json({ ok: true, added: toInsert.length, warnings });
});

// ---- 单条消息修改与删除 ----
async function loadMessage(c) {
  const msg = await first(
    c.env.DB,
    `SELECT m.*, i.space_id FROM messages m JOIN imports i ON i.id = m.import_id WHERE m.id = ?`,
    Number(c.req.param('id'))
  );
  if (!msg || !(await isSpaceMember(c.env.DB, c.get('user').id, msg.space_id))) return null;
  return msg;
}

records.patch('/messages/:id', requireAuth, async (c) => {
  const msg = await loadMessage(c);
  if (!msg) return c.json({ error: '未找到该消息或无权修改。' }, 404);
  const body = await jsonBody(c);
  const content = body.content !== undefined ? String(body.content).trim() : msg.content;
  if (!content) return c.json({ error: '消息内容不能为空。' }, 400);
  const sender = body.sender !== undefined ? String(body.sender || '').trim() || null : msg.sender;
  const sentAt = body.sent_at !== undefined ? body.sent_at || null : msg.sent_at;
  const needsReview = body.needs_review !== undefined ? (body.needs_review ? 1 : 0) : 0;
  await run(
    c.env.DB,
    `UPDATE messages SET content = ?, sender = ?, sent_at = ?, needs_review = ? WHERE id = ?`,
    content,
    sender,
    sentAt,
    needsReview,
    msg.id
  );
  return c.json({ ok: true });
});

records.delete('/messages/:id', requireAuth, async (c) => {
  const msg = await loadMessage(c);
  if (!msg) return c.json({ error: '未找到该消息或无权删除。' }, 404);
  await run(c.env.DB, `DELETE FROM messages WHERE id = ?`, msg.id);
  return c.json({ ok: true });
});

// ---- 消息上下文 ----
records.get('/messages/:id/context', requireAuth, async (c) => {
  const target = await loadMessage(c);
  if (!target) return c.json({ error: '未找到该消息。' }, 404);
  const span = Math.min(parseInt(c.req.query('span'), 10) || 5, 50);
  const context = await all(
    c.env.DB,
    `SELECT * FROM messages WHERE import_id = ? AND seq BETWEEN ? AND ? ORDER BY seq ASC`,
    target.import_id,
    target.seq - span,
    target.seq + span
  );
  return c.json({ target, context });
});

// ---- 跨空间一键复制独立副本（照片共用 KV 文件，删除时按引用计数清理）----
records.post('/imports/:id/copy', requireAuth, async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const imp = await loadImport(c);
  if (!imp) return c.json({ error: '未找到源记录或无权访问。' }, 404);

  const targetSpaceId = Number((await jsonBody(c)).target_space_id);
  if (!targetSpaceId || !(await isSpaceMember(db, me.id, targetSpaceId))) {
    return c.json({ error: '无权写入目标空间。' }, 403);
  }

  const [srcContacts, srcTags, srcMessages, srcPhotos] = await db.batch([
    stmt(
      db,
      `SELECT c.name FROM import_contacts ic JOIN contacts c ON c.id = ic.contact_id WHERE ic.import_id = ? AND c.deleted_at IS NULL`,
      imp.id
    ),
    stmt(db, `SELECT t.name FROM import_tags it JOIN tags t ON t.id = it.tag_id WHERE it.import_id = ?`, imp.id),
    stmt(db, `SELECT * FROM messages WHERE import_id = ? ORDER BY seq ASC`, imp.id),
    stmt(db, `SELECT * FROM photos WHERE import_id = ? AND deleted_at IS NULL ORDER BY seq ASC`, imp.id),
  ]);

  const ts = nowISO();
  const newId = await insertId(
    db,
    `INSERT INTO imports (space_id, title, note, source, timezone, status, type, primary_sender, pinned,
                          created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'confirmed', ?, ?, 0, ?, ?, ?, ?)`,
    targetSpaceId,
    imp.title,
    imp.note,
    imp.source,
    imp.timezone,
    imp.type,
    imp.primary_sender,
    me.id,
    me.id,
    ts,
    ts
  );
  await db.batch([
    ...syncImportContactsStmts(db, newId, targetSpaceId, srcContacts.results.map((r) => r.name)),
    ...syncImportTagsStmts(db, newId, targetSpaceId, srcTags.results.map((r) => r.name)),
    ...insertMessagesStmts(db, newId, srcMessages.results, 0, me.id),
    ...insertPhotosStmts(
      db,
      newId,
      srcPhotos.results.map((p) => ({ ...p, ocr_status: p.ocr_text ? 'done' : p.ocr_status })),
      0,
      me.id,
      ts
    ),
  ]);
  return c.json({ ok: true, id: newId }, 201);
});

// ---- 空间记录列表（未删除）----
records.get('/imports', requireAuth, async (c) => {
  const db = c.env.DB;
  const spaceId = await resolveAccessibleSpaceId(c, c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);

  const contactId = String(c.req.query('contactId') || '').trim();
  const tagId = String(c.req.query('tagId') || '').trim();
  const clauses = ['i.space_id = ?', 'i.deleted_at IS NULL'];
  const params = [spaceId];
  if (contactId === 'none') {
    clauses.push(`NOT EXISTS (
      SELECT 1 FROM import_contacts ic JOIN contacts c2 ON c2.id = ic.contact_id
      WHERE ic.import_id = i.id AND c2.deleted_at IS NULL)`);
  } else if (contactId) {
    clauses.push(`EXISTS (SELECT 1 FROM import_contacts ic WHERE ic.import_id = i.id AND ic.contact_id = ?)`);
    params.push(Number(contactId));
  }
  if (tagId) {
    clauses.push(`EXISTS (SELECT 1 FROM import_tags it WHERE it.import_id = i.id AND it.tag_id = ?)`);
    params.push(Number(tagId));
  }

  // 消息统计用每条记录一次的相关子查询（走 import_id 索引），避免 messages × photos 连接把 D1 读取行数翻倍
  const rows = await all(
    db,
    `SELECT i.id, i.space_id, i.title, i.note, i.source, i.timezone, i.created_at, i.updated_at,
            i.type, i.pinned, i.primary_sender, i.created_by,
            u.display_name AS creator_name, u.avatar_color AS creator_color,
            (SELECT json_object('n', COUNT(*), 'e', MIN(sent_at), 'l', MAX(sent_at))
             FROM messages m WHERE m.import_id = i.id) AS msg_stats,
            (SELECT COUNT(*) FROM photos p WHERE p.import_id = i.id AND p.deleted_at IS NULL) AS photo_count
     FROM imports i
     LEFT JOIN users u ON u.id = i.created_by
     WHERE ${clauses.join(' AND ')}
     ORDER BY i.pinned DESC, COALESCE(i.updated_at, i.created_at) DESC`,
    ...params
  );
  const flat = rows.map(({ msg_stats, ...r }) => {
    const s = JSON.parse(msg_stats);
    return { ...r, message_count: s.n, earliest: s.e, latest: s.l };
  });
  return c.json(await enrichImportsList(db, flat));
});

// ---- 空间回收站（记录）----
records.get('/trash', requireAuth, async (c) => {
  const spaceId = await resolveAccessibleSpaceId(c, c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  return c.json(
    await all(
      c.env.DB,
      `SELECT i.id, i.title, i.note, i.source, i.deleted_at, i.type,
              u.display_name AS creator_name,
              (SELECT COUNT(*) FROM messages m WHERE m.import_id = i.id) AS message_count,
              (SELECT COUNT(*) FROM photos p WHERE p.import_id = i.id) AS photo_count
       FROM imports i
       LEFT JOIN users u ON u.id = i.created_by
       WHERE i.space_id = ? AND i.deleted_at IS NOT NULL
       ORDER BY i.deleted_at DESC`,
      spaceId
    )
  );
});

// ---- 详情 ----
records.get('/imports/:id', requireAuth, async (c) => {
  const db = c.env.DB;
  const id = Number(c.req.param('id'));
  const imp = await first(
    db,
    `SELECT i.*, u.display_name AS creator_name, u2.display_name AS updater_name
     FROM imports i
     LEFT JOIN users u ON u.id = i.created_by
     LEFT JOIN users u2 ON u2.id = i.updated_by
     WHERE i.id = ?`,
    id
  );
  if (!imp || !(await isSpaceMember(db, c.get('user').id, imp.space_id))) {
    return c.json({ error: '未找到该记录或无权查看。' }, 404);
  }
  const [contacts, tags, messages, photos] = await db.batch([
    stmt(
      db,
      `SELECT c.id, c.name, c.alias, c.avatar_color FROM import_contacts ic JOIN contacts c ON c.id = ic.contact_id
       WHERE ic.import_id = ? AND c.deleted_at IS NULL`,
      id
    ),
    stmt(db, `SELECT t.id, t.name FROM import_tags it JOIN tags t ON t.id = it.tag_id WHERE it.import_id = ?`, id),
    stmt(
      db,
      `SELECT m.*, u.display_name AS creator_name FROM messages m LEFT JOIN users u ON u.id = m.created_by
       WHERE m.import_id = ? ORDER BY m.seq ASC, m.id ASC`,
      id
    ),
    stmt(
      db,
      `SELECT p.*, u.display_name AS uploader_name FROM photos p LEFT JOIN users u ON u.id = p.uploaded_by
       WHERE p.import_id = ? AND p.deleted_at IS NULL ORDER BY p.seq ASC, p.id ASC`,
      id
    ),
  ]);
  return c.json({
    import: {
      ...imp,
      pinned: Boolean(imp.pinned),
      contacts: contacts.results,
      contact_name: contacts.results[0] ? contacts.results[0].name : null,
      tags: tags.results,
    },
    messages: messages.results,
    photos: photos.results,
  });
});

// ---- 软删除 ----
records.delete('/imports/:id', requireAuth, async (c) => {
  const imp = await loadImport(c);
  if (!imp) return c.json({ error: '未找到可删除的记录。' }, 404);
  await run(c.env.DB, `UPDATE imports SET deleted_at = ?, updated_by = ? WHERE id = ?`, nowISO(), c.get('user').id, imp.id);
  return c.json({ ok: true });
});

// ---- 恢复 ----
records.post('/imports/:id/restore', requireAuth, async (c) => {
  const imp = await loadImport(c, 'deleted_at IS NOT NULL');
  if (!imp) return c.json({ error: '未在回收站中找到该记录。' }, 404);
  await run(c.env.DB, `UPDATE imports SET deleted_at = NULL, updated_by = ? WHERE id = ?`, c.get('user').id, imp.id);
  return c.json({ ok: true });
});

// ---- 彻底删除（须先在回收站中）----
records.delete('/imports/:id/purge', requireAuth, async (c) => {
  const imp = await loadImport(c, 'deleted_at IS NOT NULL');
  if (!imp) return c.json({ error: '只能彻底删除回收站中的记录，请先删除该记录。' }, 404);
  const photos = await all(c.env.DB, `SELECT stored_name, thumb_name FROM photos WHERE import_id = ?`, imp.id);
  await run(c.env.DB, `DELETE FROM imports WHERE id = ?`, imp.id);
  c.executionCtx.waitUntil(deleteOrphanBlobs(c.env, photoKeys(photos)));
  return c.json({ ok: true });
});

export default records;

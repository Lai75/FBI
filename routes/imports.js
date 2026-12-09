const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const {
  db,
  PHOTOS_DIR,
  THUMBS_DIR,
  nowISO,
  isSpaceMember,
  syncImportContacts,
  syncImportTags,
  requireAuth,
  resolveAccessibleSpaceId,
} = require('../lib/db');
const { parseChatText, decodeTextBuffer } = require('../lib/parser');
const { processUploadedPhoto, clonePhotoFiles } = require('../lib/media');
const { enqueuePhotoOcr } = require('../lib/ocr');
const { photoUpload, cleanupFiles } = require('./photos');

const router = express.Router();

const textFileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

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

function buildAutoTitle({ rawTitle, note, contactNames, photoCount, messageCount }) {
  const cleanTitle = String(rawTitle || '').trim();
  if (cleanTitle) return cleanTitle;
  if (note) {
    const firstLine = String(note)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLine) return firstLine.length > 30 ? firstLine.slice(0, 30) + '…' : firstLine;
  }
  const dateLabel = new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  const people = (contactNames || []).filter(Boolean);
  if (people.length) {
    const suffix = photoCount > 0 ? '截图/记录' : '聊天记录';
    return `关于 ${people.slice(0, 3).join('、')} 的${suffix} · ${dateLabel}`;
  }
  if (photoCount > 0 && messageCount > 0) return `图文记录 (${photoCount}图) · ${dateLabel}`;
  if (photoCount > 0) return `截图存档 (${photoCount}张) · ${dateLabel}`;
  return `聊天记录 (${messageCount}条) · ${dateLabel}`;
}

function enrichImportsList(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(',');

  const contactRows = db
    .prepare(`
      SELECT ic.import_id, c.id, c.name, c.alias, c.avatar_color
      FROM import_contacts ic
      JOIN contacts c ON c.id = ic.contact_id
      WHERE ic.import_id IN (${placeholders}) AND c.deleted_at IS NULL
    `)
    .all(...ids);

  const tagRows = db
    .prepare(`
      SELECT it.import_id, t.id, t.name
      FROM import_tags it
      JOIN tags t ON t.id = it.tag_id
      WHERE it.import_id IN (${placeholders})
    `)
    .all(...ids);

  const photoRows = db
    .prepare(`
      SELECT p.id, p.import_id, p.stored_name, p.thumb_name, p.width, p.height,
             u.display_name AS uploader_name
      FROM photos p
      LEFT JOIN users u ON u.id = p.uploaded_by
      WHERE p.import_id IN (${placeholders}) AND p.deleted_at IS NULL
      ORDER BY p.seq ASC, p.id ASC
    `)
    .all(...ids);

  const contactsMap = new Map();
  contactRows.forEach((c) => {
    if (!contactsMap.has(c.import_id)) contactsMap.set(c.import_id, []);
    contactsMap.get(c.import_id).push({
      id: c.id,
      name: c.name,
      alias: c.alias,
      avatar_color: c.avatar_color,
    });
  });

  const tagsMap = new Map();
  tagRows.forEach((t) => {
    if (!tagsMap.has(t.import_id)) tagsMap.set(t.import_id, []);
    tagsMap.get(t.import_id).push({ id: t.id, name: t.name });
  });

  const photosMap = new Map();
  photoRows.forEach((p) => {
    if (!photosMap.has(p.import_id)) photosMap.set(p.import_id, []);
    const arr = photosMap.get(p.import_id);
    if (arr.length < 4) arr.push(p);
  });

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

// ---- 一屏「随手存」统一接口（同时支持图文混存、多图、备注、可选聊天气泡）----
router.post(
  '/records',
  requireAuth,
  (req, res, next) => {
    if (req.is('multipart/form-data')) {
      photoUpload.array('photos', 50)(req, res, (err) => {
        if (err) {
          cleanupFiles(req.files);
          const msg = err.code === 'LIMIT_FILE_SIZE' ? '单张照片超过 20MB 上限。' : err.message;
          return res.status(400).json({ error: msg });
        }
        next();
      });
    } else {
      express.json({ limit: '15mb' })(req, res, next);
    }
  },
  async (req, res) => {
    const files = req.files || [];
    const body = req.body || {};
    const spaceId = resolveAccessibleSpaceId(req, body.space_id);
    if (!spaceId) {
      cleanupFiles(files);
      return res.status(403).json({ error: '无权写入目标空间。' });
    }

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

    if (files.length === 0 && !note && messages.length === 0) {
      return res.status(400).json({ error: '请至少上传一张截图，或填写备注/聊天内容。' });
    }

    const title = buildAutoTitle({
      rawTitle: body.title,
      note,
      contactNames,
      photoCount: files.length,
      messageCount: messages.length,
    });

    let type = 'mixed';
    if (files.length > 0 && !note && messages.length === 0) type = 'photo';
    else if (files.length === 0) type = 'text';

    const mediaInfos = await Promise.all(files.map((f) => processUploadedPhoto(f.filename)));
    const ts = nowISO();

    const insertImport = db.prepare(`
      INSERT INTO imports (
        space_id, title, note, source, timezone, status, type, primary_sender, pinned,
        created_by, updated_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertMessage = db.prepare(`
      INSERT INTO messages (import_id, seq, sent_at, sender, content, confirmed, needs_review, created_by)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?)
    `);
    const insertPhoto = db.prepare(`
      INSERT INTO photos (
        import_id, seq, filename, stored_name, thumb_name, mime_type, size, width, height, uploaded_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const photoIds = [];
    const tx = db.transaction(() => {
      const info = insertImport.run(
        spaceId,
        title,
        note,
        source,
        timezone,
        type,
        primarySender,
        pinned,
        req.user.id,
        req.user.id,
        ts,
        ts
      );
      const importId = Number(info.lastInsertRowid);
      syncImportContacts(importId, spaceId, contactNames);
      syncImportTags(importId, spaceId, tagNames);

      messages.forEach((m, idx) => {
        insertMessage.run(
          importId,
          idx,
          m.sent_at || null,
          m.sender ? String(m.sender).trim() : null,
          String(m.content).trim(),
          m.needs_review ? 1 : 0,
          req.user.id
        );
      });

      files.forEach((f, idx) => {
        const mi = mediaInfos[idx] || {};
        const pInfo = insertPhoto.run(
          importId,
          idx,
          f.originalname || f.filename,
          f.filename,
          mi.thumb_name || null,
          f.mimetype,
          f.size,
          mi.width || null,
          mi.height || null,
          req.user.id,
          ts
        );
        photoIds.push(Number(pInfo.lastInsertRowid));
      });

      return importId;
    });

    const importId = tx();
    photoIds.forEach((pid) => enqueuePhotoOcr(pid));
    res.status(201).json({ id: importId });
  }
);

// ---- 预览聊天文本（不落库，支持 UTF-8 / GBK 自动编码识别）----
router.post(
  '/imports/preview',
  requireAuth,
  (req, res, next) => {
    textFileUpload.single('file')(req, res, (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: '文件超过 10MB 上限，请拆分后重试或改用粘贴文本。' });
        }
        return res.status(400).json({ error: '文件上传失败：' + err.message });
      }
      next();
    });
  },
  (req, res) => {
    let text = '';
    let filename = '';

    if (req.file) {
      filename = req.file.originalname || '';
      const lower = filename.toLowerCase();
      if (!lower.endsWith('.txt') && !lower.endsWith('.csv')) {
        return res.status(400).json({ error: '仅支持 .txt 或 .csv 文件。' });
      }
      text = decodeTextBuffer(req.file.buffer);
    } else {
      text = (req.body && req.body.text) || '';
      filename = (req.body && req.body.filename) || '';
    }

    if (!text || !text.trim()) {
      return res.status(400).json({ error: '内容为空，请粘贴聊天文本或选择文件。' });
    }

    const result = parseChatText({ text, filename });
    if (result.messages.length === 0) {
      return res.status(400).json({ error: '未能从内容中解析出任何消息。', warnings: result.warnings });
    }
    res.json(result);
  }
);

// ---- 兼容旧版保存聊天文本接口 ----
router.post('/imports', requireAuth, express.json({ limit: '15mb' }), (req, res) => {
  const body = req.body || {};
  const spaceId = resolveAccessibleSpaceId(req, body.space_id);
  if (!spaceId) return res.status(403).json({ error: '无权写入目标空间。' });

  const messages = Array.isArray(body.messages)
    ? body.messages.filter((m) => m && String(m.content || '').trim())
    : [];
  const note = String(body.note || '').trim() || null;

  if (messages.length === 0 && !note) {
    return res.status(400).json({ error: '没有可保存的内容。' });
  }

  const contactNames = parseArrayField(body.contact_names || body.contact_name);
  const tagNames = parseArrayField(body.tag_names);
  const title = buildAutoTitle({
    rawTitle: body.title,
    note,
    contactNames,
    photoCount: 0,
    messageCount: messages.length,
  });

  const ts = nowISO();
  const insertImport = db.prepare(`
    INSERT INTO imports (
      space_id, title, note, source, timezone, status, type, primary_sender,
      created_by, updated_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'confirmed', 'text', ?, ?, ?, ?, ?)
  `);
  const insertMessage = db.prepare(`
    INSERT INTO messages (import_id, seq, sent_at, sender, content, confirmed, needs_review, created_by)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `);

  const tx = db.transaction(() => {
    const info = insertImport.run(
      spaceId,
      title,
      note,
      body.source || null,
      body.timezone || 'local',
      body.primary_sender || null,
      req.user.id,
      req.user.id,
      ts,
      ts
    );
    const importId = Number(info.lastInsertRowid);
    syncImportContacts(importId, spaceId, contactNames);
    syncImportTags(importId, spaceId, tagNames);

    messages.forEach((m, idx) => {
      insertMessage.run(
        importId,
        idx,
        m.sent_at || null,
        m.sender ? String(m.sender).trim() : null,
        String(m.content).trim(),
        m.needs_review ? 1 : 0,
        req.user.id
      );
    });
    return importId;
  });

  const importId = tx();
  res.status(201).json({ id: importId });
});

// ---- 事后编辑元数据、备注、人物与标签（空间内平等共编）----
router.patch('/imports/:id', requireAuth, express.json(), (req, res) => {
  const imp = db
    .prepare(`SELECT * FROM imports WHERE id = ? AND deleted_at IS NULL`)
    .get(req.params.id);
  if (!imp || !isSpaceMember(req.user.id, imp.space_id)) {
    return res.status(404).json({ error: '未找到该记录或无权修改。' });
  }

  const body = req.body || {};
  const title = body.title !== undefined ? String(body.title).trim() || imp.title : imp.title;
  const note = body.note !== undefined ? String(body.note || '').trim() || null : imp.note;
  const source = body.source !== undefined ? String(body.source || '').trim() || null : imp.source;
  const primarySender =
    body.primary_sender !== undefined
      ? String(body.primary_sender || '').trim() || null
      : imp.primary_sender;
  const pinned =
    body.pinned !== undefined ? (body.pinned ? 1 : 0) : imp.pinned;

  const ts = nowISO();
  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE imports
      SET title = ?, note = ?, source = ?, primary_sender = ?, pinned = ?, updated_by = ?, updated_at = ?
      WHERE id = ?
    `).run(title, note, source, primarySender, pinned, req.user.id, ts, imp.id);

    if (body.contact_names !== undefined) {
      syncImportContacts(imp.id, imp.space_id, parseArrayField(body.contact_names));
    }
    if (body.tag_names !== undefined) {
      syncImportTags(imp.id, imp.space_id, parseArrayField(body.tag_names));
    }
  });
  tx();

  res.json({ ok: true });
});

// ---- 往任意记录追加消息或好友补充留言（解除“照片记录不能加字”限制）----
router.post('/imports/:id/messages', requireAuth, express.json({ limit: '15mb' }), (req, res) => {
  const imp = db
    .prepare(`SELECT * FROM imports WHERE id = ? AND deleted_at IS NULL`)
    .get(req.params.id);
  if (!imp || !isSpaceMember(req.user.id, imp.space_id)) {
    return res.status(404).json({ error: '未找到该记录或无权操作。' });
  }

  const body = req.body || {};
  const text = String(body.text || '').trim();
  if (!text) return res.status(400).json({ error: '请输入要追加的内容。' });

  let toInsert = [];
  let warnings = [];
  if (body.as_comment) {
    // 直接作为当前成员的一条补充留言追加
    toInsert = [
      {
        sent_at: nowISO(),
        sender: String(body.sender || req.user.display_name).trim(),
        content: text,
        needs_review: 0,
      },
    ];
  } else {
    const result = parseChatText({ text, filename: '' });
    if (result.messages.length === 0) {
      return res.status(400).json({ error: '未能从内容中解析出任何消息。', warnings: result.warnings });
    }
    toInsert = result.messages;
    warnings = result.warnings;
  }

  const maxSeq = db
    .prepare(`SELECT COALESCE(MAX(seq), -1) AS m FROM messages WHERE import_id = ?`)
    .get(imp.id).m;
  const hasPhotos =
    db.prepare(`SELECT COUNT(*) AS c FROM photos WHERE import_id = ? AND deleted_at IS NULL`).get(imp.id).c > 0;
  const newType = hasPhotos ? 'mixed' : 'text';
  const ts = nowISO();

  const insertMessage = db.prepare(`
    INSERT INTO messages (import_id, seq, sent_at, sender, content, confirmed, needs_review, created_by)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `);
  const tx = db.transaction((msgs) => {
    msgs.forEach((m, idx) => {
      insertMessage.run(
        imp.id,
        maxSeq + 1 + idx,
        m.sent_at || null,
        m.sender ? String(m.sender).trim() : null,
        String(m.content).trim(),
        m.needs_review ? 1 : 0,
        req.user.id
      );
    });
    db.prepare(`UPDATE imports SET type = ?, updated_by = ?, updated_at = ? WHERE id = ?`).run(
      newType,
      req.user.id,
      ts,
      imp.id
    );
  });
  tx(toInsert);
  res.json({ ok: true, added: toInsert.length, warnings });
});

// ---- 单条消息修改与删除 ----
router.patch('/messages/:id', requireAuth, express.json(), (req, res) => {
  const msg = db
    .prepare(`SELECT m.*, i.space_id FROM messages m JOIN imports i ON i.id = m.import_id WHERE m.id = ?`)
    .get(req.params.id);
  if (!msg || !isSpaceMember(req.user.id, msg.space_id)) {
    return res.status(404).json({ error: '未找到该消息或无权修改。' });
  }
  const body = req.body || {};
  const content = body.content !== undefined ? String(body.content).trim() : msg.content;
  if (!content) return res.status(400).json({ error: '消息内容不能为空。' });
  const sender =
    body.sender !== undefined ? String(body.sender || '').trim() || null : msg.sender;
  const sentAt = body.sent_at !== undefined ? body.sent_at || null : msg.sent_at;
  const needsReview = body.needs_review !== undefined ? (body.needs_review ? 1 : 0) : 0;

  db.prepare(`UPDATE messages SET content = ?, sender = ?, sent_at = ?, needs_review = ? WHERE id = ?`).run(
    content,
    sender,
    sentAt,
    needsReview,
    msg.id
  );
  res.json({ ok: true });
});

router.delete('/messages/:id', requireAuth, (req, res) => {
  const msg = db
    .prepare(`SELECT m.*, i.space_id FROM messages m JOIN imports i ON i.id = m.import_id WHERE m.id = ?`)
    .get(req.params.id);
  if (!msg || !isSpaceMember(req.user.id, msg.space_id)) {
    return res.status(404).json({ error: '未找到该消息或无权删除。' });
  }
  db.prepare(`DELETE FROM messages WHERE id = ?`).run(msg.id);
  res.json({ ok: true });
});

// ---- 跨空间一键复制独立副本（防串台泄密）----
router.post('/imports/:id/copy', requireAuth, express.json(), (req, res) => {
  const imp = db
    .prepare(`SELECT * FROM imports WHERE id = ? AND deleted_at IS NULL`)
    .get(req.params.id);
  if (!imp || !isSpaceMember(req.user.id, imp.space_id)) {
    return res.status(404).json({ error: '未找到源记录或无权访问。' });
  }

  const targetSpaceId = Number(req.body && req.body.target_space_id);
  if (!targetSpaceId || !isSpaceMember(req.user.id, targetSpaceId)) {
    return res.status(403).json({ error: '无权写入目标空间。' });
  }

  const srcContacts = db
    .prepare(`SELECT c.name FROM import_contacts ic JOIN contacts c ON c.id = ic.contact_id WHERE ic.import_id = ? AND c.deleted_at IS NULL`)
    .all(imp.id)
    .map((c) => c.name);
  const srcTags = db
    .prepare(`SELECT t.name FROM import_tags it JOIN tags t ON t.id = it.tag_id WHERE it.import_id = ?`)
    .all(imp.id)
    .map((t) => t.name);
  const srcMessages = db
    .prepare(`SELECT * FROM messages WHERE import_id = ? ORDER BY seq ASC`)
    .all(imp.id);
  const srcPhotos = db
    .prepare(`SELECT * FROM photos WHERE import_id = ? AND deleted_at IS NULL ORDER BY seq ASC`)
    .all(imp.id);

  const ts = nowISO();
  const tx = db.transaction(() => {
    const info = db
      .prepare(`
        INSERT INTO imports (
          space_id, title, note, source, timezone, status, type, primary_sender, pinned,
          created_by, updated_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'confirmed', ?, ?, 0, ?, ?, ?, ?)
      `)
      .run(
        targetSpaceId,
        imp.title,
        imp.note,
        imp.source,
        imp.timezone,
        imp.type,
        imp.primary_sender,
        req.user.id,
        req.user.id,
        ts,
        ts
      );
    const newId = Number(info.lastInsertRowid);
    syncImportContacts(newId, targetSpaceId, srcContacts);
    syncImportTags(newId, targetSpaceId, srcTags);

    const insMsg = db.prepare(`
      INSERT INTO messages (import_id, seq, sent_at, sender, content, confirmed, needs_review, created_by)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?)
    `);
    srcMessages.forEach((m, idx) => {
      insMsg.run(newId, idx, m.sent_at, m.sender, m.content, m.needs_review, req.user.id);
    });

    const insPhoto = db.prepare(`
      INSERT INTO photos (
        import_id, seq, filename, stored_name, thumb_name, mime_type, size, width, height,
        caption, ocr_text, ocr_status, uploaded_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    srcPhotos.forEach((p, idx) => {
      const cloned = clonePhotoFiles(p.stored_name, p.thumb_name);
      insPhoto.run(
        newId,
        idx,
        p.filename,
        cloned.stored_name,
        cloned.thumb_name,
        p.mime_type,
        p.size,
        p.width,
        p.height,
        p.caption,
        p.ocr_text,
        p.ocr_text ? 'done' : p.ocr_status,
        req.user.id,
        ts
      );
    });

    return newId;
  });

  const newId = tx();
  res.status(201).json({ ok: true, id: newId });
});

// ---- 空间记录列表（未删除）----
router.get('/imports', requireAuth, (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });

  const contactId = String(req.query.contactId || '').trim();
  const tagId = String(req.query.tagId || '').trim();
  const clauses = ['i.space_id = ?', 'i.deleted_at IS NULL'];
  const params = [spaceId];

  if (contactId === 'none') {
    clauses.push(`NOT EXISTS (
      SELECT 1 FROM import_contacts ic
      JOIN contacts c2 ON c2.id = ic.contact_id
      WHERE ic.import_id = i.id AND c2.deleted_at IS NULL
    )`);
  } else if (contactId) {
    clauses.push(`EXISTS (SELECT 1 FROM import_contacts ic WHERE ic.import_id = i.id AND ic.contact_id = ?)`);
    params.push(Number(contactId));
  }

  if (tagId) {
    clauses.push(`EXISTS (SELECT 1 FROM import_tags it WHERE it.import_id = i.id AND it.tag_id = ?)`);
    params.push(Number(tagId));
  }

  const rows = db
    .prepare(`
      SELECT i.id, i.space_id, i.title, i.note, i.source, i.timezone, i.created_at, i.updated_at,
             i.type, i.pinned, i.primary_sender, i.created_by,
             u.display_name AS creator_name, u.avatar_color AS creator_color,
             COUNT(DISTINCT m.id) AS message_count,
             COUNT(DISTINCT CASE WHEN p.deleted_at IS NULL THEN p.id END) AS photo_count,
             MIN(m.sent_at) AS earliest,
             MAX(m.sent_at) AS latest
      FROM imports i
      LEFT JOIN users u ON u.id = i.created_by
      LEFT JOIN messages m ON m.import_id = i.id
      LEFT JOIN photos p ON p.import_id = i.id
      WHERE ${clauses.join(' AND ')}
      GROUP BY i.id
      ORDER BY i.pinned DESC, COALESCE(i.updated_at, i.created_at) DESC
    `)
    .all(...params);

  res.json(enrichImportsList(rows));
});

// ---- 空间回收站（记录）----
router.get('/trash', requireAuth, (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });

  const rows = db
    .prepare(`
      SELECT i.id, i.title, i.note, i.source, i.deleted_at, i.type,
             u.display_name AS creator_name,
             COUNT(DISTINCT m.id) AS message_count,
             COUNT(DISTINCT p.id) AS photo_count
      FROM imports i
      LEFT JOIN users u ON u.id = i.created_by
      LEFT JOIN messages m ON m.import_id = i.id
      LEFT JOIN photos p ON p.import_id = i.id
      WHERE i.space_id = ? AND i.deleted_at IS NOT NULL
      GROUP BY i.id
      ORDER BY i.deleted_at DESC
    `)
    .all(spaceId);
  res.json(rows);
});

// ---- 详情 ----
router.get('/imports/:id', requireAuth, (req, res) => {
  const imp = db
    .prepare(`
      SELECT i.*, u.display_name AS creator_name, u2.display_name AS updater_name
      FROM imports i
      LEFT JOIN users u ON u.id = i.created_by
      LEFT JOIN users u2 ON u2.id = i.updated_by
      WHERE i.id = ?
    `)
    .get(req.params.id);

  if (!imp || !isSpaceMember(req.user.id, imp.space_id)) {
    return res.status(404).json({ error: '未找到该记录或无权查看。' });
  }

  const contacts = db
    .prepare(`
      SELECT c.id, c.name, c.alias, c.avatar_color
      FROM import_contacts ic
      JOIN contacts c ON c.id = ic.contact_id
      WHERE ic.import_id = ? AND c.deleted_at IS NULL
    `)
    .all(imp.id);

  const tags = db
    .prepare(`
      SELECT t.id, t.name
      FROM import_tags it
      JOIN tags t ON t.id = it.tag_id
      WHERE it.import_id = ?
    `)
    .all(imp.id);

  const messages = db
    .prepare(`
      SELECT m.*, u.display_name AS creator_name
      FROM messages m
      LEFT JOIN users u ON u.id = m.created_by
      WHERE m.import_id = ?
      ORDER BY m.seq ASC, m.id ASC
    `)
    .all(imp.id);

  const photos = db
    .prepare(`
      SELECT p.*, u.display_name AS uploader_name
      FROM photos p
      LEFT JOIN users u ON u.id = p.uploaded_by
      WHERE p.import_id = ? AND p.deleted_at IS NULL
      ORDER BY p.seq ASC, p.id ASC
    `)
    .all(imp.id);

  res.json({
    import: {
      ...imp,
      pinned: Boolean(imp.pinned),
      contacts,
      contact_name: contacts[0] ? contacts[0].name : null,
      tags,
    },
    messages,
    photos,
  });
});

// ---- 消息上下文 ----
router.get('/messages/:id/context', requireAuth, (req, res) => {
  const target = db
    .prepare(`SELECT m.*, i.space_id FROM messages m JOIN imports i ON i.id = m.import_id WHERE m.id = ?`)
    .get(req.params.id);
  if (!target || !isSpaceMember(req.user.id, target.space_id)) {
    return res.status(404).json({ error: '未找到该消息。' });
  }
  const span = Math.min(parseInt(req.query.span, 10) || 5, 50);
  const context = db
    .prepare(`
      SELECT * FROM messages
      WHERE import_id = ? AND seq BETWEEN ? AND ?
      ORDER BY seq ASC
    `)
    .all(target.import_id, target.seq - span, target.seq + span);
  res.json({ target, context });
});

// ---- 软删除 ----
router.delete('/imports/:id', requireAuth, (req, res) => {
  const imp = db
    .prepare(`SELECT * FROM imports WHERE id = ? AND deleted_at IS NULL`)
    .get(req.params.id);
  if (!imp || !isSpaceMember(req.user.id, imp.space_id)) {
    return res.status(404).json({ error: '未找到可删除的记录。' });
  }
  db.prepare(`UPDATE imports SET deleted_at = ?, updated_by = ? WHERE id = ?`).run(
    nowISO(),
    req.user.id,
    imp.id
  );
  res.json({ ok: true });
});

// ---- 恢复 ----
router.post('/imports/:id/restore', requireAuth, (req, res) => {
  const imp = db
    .prepare(`SELECT * FROM imports WHERE id = ? AND deleted_at IS NOT NULL`)
    .get(req.params.id);
  if (!imp || !isSpaceMember(req.user.id, imp.space_id)) {
    return res.status(404).json({ error: '未在回收站中找到该记录。' });
  }
  db.prepare(`UPDATE imports SET deleted_at = NULL, updated_by = ? WHERE id = ?`).run(
    req.user.id,
    imp.id
  );
  res.json({ ok: true });
});

// ---- 彻底删除（须先在回收站中）----
router.delete('/imports/:id/purge', requireAuth, (req, res) => {
  const imp = db
    .prepare(`SELECT * FROM imports WHERE id = ? AND deleted_at IS NOT NULL`)
    .get(req.params.id);
  if (!imp || !isSpaceMember(req.user.id, imp.space_id)) {
    return res.status(404).json({ error: '只能彻底删除回收站中的记录，请先删除该记录。' });
  }
  const photos = db
    .prepare(`SELECT stored_name, thumb_name FROM photos WHERE import_id = ?`)
    .all(imp.id);
  db.prepare(`DELETE FROM imports WHERE id = ?`).run(imp.id);
  photos.forEach((p) => {
    if (p.stored_name) fs.unlink(path.join(PHOTOS_DIR, p.stored_name), () => {});
    if (p.thumb_name) fs.unlink(path.join(THUMBS_DIR, p.thumb_name), () => {});
  });
  res.json({ ok: true });
});

module.exports = router;

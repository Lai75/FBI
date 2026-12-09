const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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
const { processUploadedPhoto, clonePhotoFiles } = require('../lib/media');
const { enqueuePhotoOcr, retryFailedOcr, getOcrStats } = require('../lib/ocr');

const router = express.Router();

const ALLOWED_EXT = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.bmp', '.avif',
]);

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
};

function resolveImageExt(file) {
  const rawExt = path.extname(file.originalname || '').toLowerCase();
  if (ALLOWED_EXT.has(rawExt)) return rawExt;
  const mapped = MIME_TO_EXT[(file.mimetype || '').toLowerCase()];
  return mapped || '';
}

const photoUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, PHOTOS_DIR),
    filename: (req, file, cb) => {
      const ext = resolveImageExt(file) || '.png';
      cb(null, crypto.randomUUID() + ext);
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024, files: 50 },
  fileFilter: (req, file, cb) => {
    const ext = resolveImageExt(file);
    const mimeOk = file.mimetype && file.mimetype.startsWith('image/');
    if (!mimeOk && !ALLOWED_EXT.has(ext)) {
      return cb(new Error('只支持图片文件（jpg/png/gif/webp/heic）。'));
    }
    cb(null, true);
  },
});

function cleanupFiles(files) {
  (files || []).forEach((f) => {
    if (f && f.path) fs.unlink(f.path, () => {});
  });
}

// 空间/人物纯图片相册墙列表
router.get('/photos', requireAuth, (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });

  const clauses = ['i.space_id = ?', 'i.deleted_at IS NULL', 'p.deleted_at IS NULL'];
  const params = [spaceId];

  if (req.query.contactId) {
    clauses.push(`EXISTS (SELECT 1 FROM import_contacts ic WHERE ic.import_id = i.id AND ic.contact_id = ?)`);
    params.push(Number(req.query.contactId));
  }
  if (req.query.tagId) {
    clauses.push(`EXISTS (SELECT 1 FROM import_tags it WHERE it.import_id = i.id AND it.tag_id = ?)`);
    params.push(Number(req.query.tagId));
  }

  const rows = db
    .prepare(`
      SELECT p.id, p.import_id, p.seq, p.filename, p.stored_name, p.thumb_name,
             p.width, p.height, p.caption, p.ocr_text, p.ocr_status, p.created_at,
             p.uploaded_by, u.display_name AS uploader_name,
             i.title AS import_title, i.note AS import_note
      FROM photos p
      JOIN imports i ON i.id = p.import_id
      LEFT JOIN users u ON u.id = p.uploaded_by
      WHERE ${clauses.join(' AND ')}
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT 500
    `)
    .all(...params);

  res.json(rows);
});

// 兼容旧路由 POST /api/imports/photos（新建照片记录）
router.post(
  '/imports/photos',
  requireAuth,
  (req, res, next) => {
    photoUpload.array('photos', 50)(req, res, (err) => {
      if (err) {
        cleanupFiles(req.files);
        const msg = err.code === 'LIMIT_FILE_SIZE' ? '单张照片超过 20MB 上限。' : err.message;
        return res.status(400).json({ error: msg });
      }
      next();
    });
  },
  async (req, res) => {
    const spaceId = resolveAccessibleSpaceId(req, req.body && req.body.space_id);
    if (!spaceId) {
      cleanupFiles(req.files);
      return res.status(403).json({ error: '无权访问目标空间。' });
    }
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: '请至少选择一张照片。' });
    }

    const contactNames = req.body.contact_names
      ? [].concat(req.body.contact_names)
      : req.body.contact_name
      ? [req.body.contact_name]
      : [];
    const tagNames = req.body.tag_names ? [].concat(req.body.tag_names) : [];
    const note = String((req.body && req.body.note) || '').trim() || null;
    const source = String((req.body && req.body.source) || '').trim() || null;
    const rawTitle = String((req.body && req.body.title) || '').trim();
    const dateLabel = new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
    const title =
      rawTitle ||
      (note ? note.split(/\r?\n/)[0].slice(0, 28) : '') ||
      (contactNames.filter(Boolean).length
        ? `${contactNames.filter(Boolean).join('、')} 的截图 · ${dateLabel}`
        : `聊天截图 (${req.files.length}张) · ${dateLabel}`);

    const mediaInfos = await Promise.all(
      req.files.map((f) => processUploadedPhoto(f.filename))
    );

    const ts = nowISO();
    const insertImport = db.prepare(`
      INSERT INTO imports (space_id, title, note, source, timezone, status, type, created_by, updated_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'local', 'confirmed', ?, ?, ?, ?, ?)
    `);
    const insertPhoto = db.prepare(`
      INSERT INTO photos (import_id, seq, filename, stored_name, thumb_name, mime_type, size, width, height, uploaded_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const photoIds = [];
    const tx = db.transaction((files) => {
      const info = insertImport.run(
        spaceId,
        title,
        note,
        source,
        note ? 'mixed' : 'photo',
        req.user.id,
        req.user.id,
        ts,
        ts
      );
      const importId = Number(info.lastInsertRowid);
      syncImportContacts(importId, spaceId, contactNames);
      syncImportTags(importId, spaceId, tagNames);

      files.forEach((f, idx) => {
        const m = mediaInfos[idx] || {};
        const pInfo = insertPhoto.run(
          importId,
          idx,
          f.originalname || f.filename,
          f.filename,
          m.thumb_name || null,
          f.mimetype,
          f.size,
          m.width || null,
          m.height || null,
          req.user.id,
          ts
        );
        photoIds.push(Number(pInfo.lastInsertRowid));
      });
      return importId;
    });

    const importId = tx(req.files);
    photoIds.forEach((pid) => enqueuePhotoOcr(pid));
    res.status(201).json({ id: importId });
  }
);

// 往已有任意记录里继续追加照片（共享空间内任何成员均可追加）
router.post(
  '/imports/:id/photos',
  requireAuth,
  (req, res, next) => {
    photoUpload.array('photos', 50)(req, res, (err) => {
      if (err) {
        cleanupFiles(req.files);
        const msg = err.code === 'LIMIT_FILE_SIZE' ? '单张照片超过 20MB 上限。' : err.message;
        return res.status(400).json({ error: msg });
      }
      next();
    });
  },
  async (req, res) => {
    const imp = db
      .prepare(`SELECT * FROM imports WHERE id = ? AND deleted_at IS NULL`)
      .get(req.params.id);
    if (!imp || !isSpaceMember(req.user.id, imp.space_id)) {
      cleanupFiles(req.files);
      return res.status(404).json({ error: '未找到该记录或无权操作。' });
    }
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: '请至少选择一张照片。' });
    }

    const mediaInfos = await Promise.all(
      req.files.map((f) => processUploadedPhoto(f.filename))
    );

    const maxSeq = db
      .prepare(`SELECT COALESCE(MAX(seq), -1) AS m FROM photos WHERE import_id = ?`)
      .get(imp.id).m;
    const hasMessages =
      db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE import_id = ?`).get(imp.id).c > 0;
    const newType = hasMessages || imp.note ? 'mixed' : 'photo';
    const ts = nowISO();

    const insertPhoto = db.prepare(`
      INSERT INTO photos (import_id, seq, filename, stored_name, thumb_name, mime_type, size, width, height, uploaded_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const photoIds = [];
    const tx = db.transaction((files) => {
      files.forEach((f, idx) => {
        const m = mediaInfos[idx] || {};
        const pInfo = insertPhoto.run(
          imp.id,
          maxSeq + 1 + idx,
          f.originalname || f.filename,
          f.filename,
          m.thumb_name || null,
          f.mimetype,
          f.size,
          m.width || null,
          m.height || null,
          req.user.id,
          ts
        );
        photoIds.push(Number(pInfo.lastInsertRowid));
      });
      db.prepare(`UPDATE imports SET type = ?, updated_by = ?, updated_at = ? WHERE id = ?`).run(
        newType,
        req.user.id,
        ts,
        imp.id
      );
    });
    tx(req.files);
    photoIds.forEach((pid) => enqueuePhotoOcr(pid));
    res.json({ ok: true, added: req.files.length });
  }
);

// 调整记录内图片顺序
router.put('/imports/:id/photos/reorder', requireAuth, express.json(), (req, res) => {
  const imp = db
    .prepare(`SELECT * FROM imports WHERE id = ? AND deleted_at IS NULL`)
    .get(req.params.id);
  if (!imp || !isSpaceMember(req.user.id, imp.space_id)) {
    return res.status(404).json({ error: '未找到该记录或无权操作。' });
  }
  const photoIds = Array.isArray(req.body && req.body.photo_ids) ? req.body.photo_ids : [];
  const upd = db.prepare(`UPDATE photos SET seq = ? WHERE id = ? AND import_id = ?`);
  const tx = db.transaction(() => {
    photoIds.forEach((pid, idx) => upd.run(idx, Number(pid), imp.id));
  });
  tx();
  res.json({ ok: true });
});

// 单张照片原图文件（严格校验登录用户属于该图片所在空间）
router.get('/photos/file/:storedName', requireAuth, (req, res) => {
  const safeName = path.basename(req.params.storedName || '');
  const photo = db
    .prepare(`
      SELECT p.*, i.space_id
      FROM photos p
      JOIN imports i ON i.id = p.import_id
      WHERE p.stored_name = ? AND p.deleted_at IS NULL
    `)
    .get(safeName);
  if (!photo || !isSpaceMember(req.user.id, photo.space_id)) {
    return res.status(404).end();
  }
  const fullPath = path.join(PHOTOS_DIR, photo.stored_name);
  if (!fs.existsSync(fullPath)) return res.status(404).end();
  res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
  res.sendFile(fullPath);
});

// 单张照片 WebP 缩略图（若无缩略图则平滑回退原图）
router.get('/photos/thumb/:storedName', requireAuth, (req, res) => {
  const safeName = path.basename(req.params.storedName || '');
  const photo = db
    .prepare(`
      SELECT p.*, i.space_id
      FROM photos p
      JOIN imports i ON i.id = p.import_id
      WHERE p.stored_name = ? AND p.deleted_at IS NULL
    `)
    .get(safeName);
  if (!photo || !isSpaceMember(req.user.id, photo.space_id)) {
    return res.status(404).end();
  }
  if (photo.thumb_name) {
    const thumbPath = path.join(THUMBS_DIR, path.basename(photo.thumb_name));
    if (fs.existsSync(thumbPath)) {
      res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
      return res.sendFile(thumbPath);
    }
  }
  const fullPath = path.join(PHOTOS_DIR, photo.stored_name);
  if (!fs.existsSync(fullPath)) return res.status(404).end();
  res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
  res.sendFile(fullPath);
});

// 修改单张图片的说明或手动修正 OCR 文本
router.patch('/photos/:id', requireAuth, express.json(), (req, res) => {
  const photo = db
    .prepare(`
      SELECT p.*, i.space_id
      FROM photos p
      JOIN imports i ON i.id = p.import_id
      WHERE p.id = ? AND p.deleted_at IS NULL
    `)
    .get(req.params.id);
  if (!photo || !isSpaceMember(req.user.id, photo.space_id)) {
    return res.status(404).json({ error: '未找到该照片或无权修改。' });
  }
  const caption =
    req.body && req.body.caption !== undefined
      ? String(req.body.caption || '').trim() || null
      : photo.caption;
  const ocrText =
    req.body && req.body.ocr_text !== undefined
      ? String(req.body.ocr_text || '').trim() || null
      : photo.ocr_text;
  const ocrStatus =
    req.body && req.body.ocr_text !== undefined ? 'done' : photo.ocr_status;

  db.prepare(`UPDATE photos SET caption = ?, ocr_text = ?, ocr_status = ? WHERE id = ?`).run(
    caption,
    ocrText,
    ocrStatus,
    photo.id
  );
  res.json(db.prepare(`SELECT * FROM photos WHERE id = ?`).get(photo.id));
});

// 从图片墙挑几张照片一键复制到自己所在的另一个空间
router.post('/photos/copy-to-space', requireAuth, express.json(), (req, res) => {
  const { photo_ids, target_space_id, title, contact_names } = req.body || {};
  const targetSpaceId = Number(target_space_id);
  if (!targetSpaceId || !isSpaceMember(req.user.id, targetSpaceId)) {
    return res.status(403).json({ error: '无权写入目标空间。' });
  }
  if (!Array.isArray(photo_ids) || photo_ids.length === 0) {
    return res.status(400).json({ error: '请先选择要复制的照片。' });
  }

  const placeholders = photo_ids.map(() => '?').join(',');
  const srcPhotos = db
    .prepare(`
      SELECT p.*, i.space_id
      FROM photos p
      JOIN imports i ON i.id = p.import_id
      WHERE p.id IN (${placeholders}) AND p.deleted_at IS NULL AND i.deleted_at IS NULL
    `)
    .all(...photo_ids.map(Number));

  const allowed = srcPhotos.filter((p) => isSpaceMember(req.user.id, p.space_id));
  if (allowed.length === 0) {
    return res.status(404).json({ error: '未找到可复制的照片。' });
  }

  const ts = nowISO();
  const dateLabel = new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  const finalTitle =
    String(title || '').trim() || `转存截图 (${allowed.length}张) · ${dateLabel}`;

  const tx = db.transaction(() => {
    const info = db
      .prepare(`
        INSERT INTO imports (space_id, title, status, type, created_by, updated_by, created_at, updated_at)
        VALUES (?, ?, 'confirmed', 'photo', ?, ?, ?, ?)
      `)
      .run(targetSpaceId, finalTitle, req.user.id, req.user.id, ts, ts);
    const newImportId = Number(info.lastInsertRowid);
    if (Array.isArray(contact_names) && contact_names.length) {
      syncImportContacts(newImportId, targetSpaceId, contact_names);
    }

    const ins = db.prepare(`
      INSERT INTO photos (import_id, seq, filename, stored_name, thumb_name, mime_type, size, width, height, caption, ocr_text, ocr_status, uploaded_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    allowed.forEach((p, idx) => {
      const cloned = clonePhotoFiles(p.stored_name, p.thumb_name);
      ins.run(
        newImportId,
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
    return newImportId;
  });

  const newImportId = tx();
  res.status(201).json({ ok: true, id: newImportId, copied: allowed.length });
});

// 软删除单张照片
router.delete('/photos/:id', requireAuth, (req, res) => {
  const photo = db
    .prepare(`SELECT p.*, i.space_id FROM photos p JOIN imports i ON i.id = p.import_id WHERE p.id = ? AND p.deleted_at IS NULL`)
    .get(req.params.id);
  if (!photo || !isSpaceMember(req.user.id, photo.space_id)) {
    return res.status(404).json({ error: '未找到可删除的照片。' });
  }
  db.prepare(`UPDATE photos SET deleted_at = ? WHERE id = ?`).run(nowISO(), photo.id);
  res.json({ ok: true });
});

// 恢复单张照片
router.post('/photos/:id/restore', requireAuth, (req, res) => {
  const photo = db
    .prepare(`SELECT p.*, i.space_id FROM photos p JOIN imports i ON i.id = p.import_id WHERE p.id = ? AND p.deleted_at IS NOT NULL`)
    .get(req.params.id);
  if (!photo || !isSpaceMember(req.user.id, photo.space_id)) {
    return res.status(404).json({ error: '未在回收站中找到该照片。' });
  }
  db.prepare(`UPDATE photos SET deleted_at = NULL WHERE id = ?`).run(photo.id);
  res.json({ ok: true });
});

// 彻底删除单张照片
router.delete('/photos/:id/purge', requireAuth, (req, res) => {
  const photo = db
    .prepare(`SELECT p.*, i.space_id FROM photos p JOIN imports i ON i.id = p.import_id WHERE p.id = ? AND p.deleted_at IS NOT NULL`)
    .get(req.params.id);
  if (!photo || !isSpaceMember(req.user.id, photo.space_id)) {
    return res.status(404).json({ error: '只能彻底删除回收站中的照片。' });
  }
  db.prepare(`DELETE FROM photos WHERE id = ?`).run(photo.id);
  if (photo.stored_name) fs.unlink(path.join(PHOTOS_DIR, photo.stored_name), () => {});
  if (photo.thumb_name) fs.unlink(path.join(THUMBS_DIR, photo.thumb_name), () => {});
  res.json({ ok: true });
});

// 照片回收站列表
router.get('/photos/trash', requireAuth, (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });

  const rows = db
    .prepare(`
      SELECT p.id, p.filename, p.stored_name, p.thumb_name, p.deleted_at, p.import_id, i.title AS import_title
      FROM photos p
      JOIN imports i ON i.id = p.import_id
      WHERE i.space_id = ? AND p.deleted_at IS NOT NULL
      ORDER BY p.deleted_at DESC
    `)
    .all(spaceId);
  res.json(rows);
});

// OCR 状态与手动重扫
router.get('/ocr/stats', requireAuth, (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });
  res.json(getOcrStats(spaceId));
});

router.post('/ocr/retry', requireAuth, express.json(), (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, (req.body && req.body.space_id) || req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权访问该空间。' });
  const count = retryFailedOcr(spaceId);
  res.json({ ok: true, queued: count });
});

module.exports = { router, photoUpload, cleanupFiles };

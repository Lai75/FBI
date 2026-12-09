const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  db,
  PHOTOS_DIR,
  THUMBS_DIR,
  trigramFtsAvailable,
  ensureMessagesFtsTriggers,
  dropMessagesFtsTriggers,
  nowISO,
  isSpaceMember,
  syncImportContacts,
  syncImportTags,
  requireAuth,
  requireAdmin,
  resolveAccessibleSpaceId,
} = require('../lib/db');
const { processUploadedPhoto } = require('../lib/media');

const router = express.Router();

const zipUpload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 500 * 1024 * 1024 },
});

// 单空间整包 ZIP 导出（该空间任何成员均可导出）
router.get('/spaces/:id/export.zip', requireAuth, (req, res) => {
  const spaceId = Number(req.params.id);
  if (!spaceId || !isSpaceMember(req.user.id, spaceId)) {
    return res.status(403).json({ error: '无权导出该空间。' });
  }
  const space = db.prepare(`SELECT id, name, is_personal, created_at FROM spaces WHERE id = ?`).get(spaceId);
  if (!space) return res.status(404).json({ error: '空间不存在。' });

  const contacts = db
    .prepare(`SELECT id, name, alias, avatar_color, created_at FROM contacts WHERE space_id = ? AND deleted_at IS NULL`)
    .all(spaceId);
  const tags = db
    .prepare(`SELECT id, name, created_at FROM tags WHERE space_id = ?`)
    .all(spaceId);
  const imports = db
    .prepare(`SELECT * FROM imports WHERE space_id = ? AND deleted_at IS NULL ORDER BY created_at ASC`)
    .all(spaceId);

  const enrichedImports = imports.map((imp) => {
    const cNames = db
      .prepare(`SELECT c.name FROM import_contacts ic JOIN contacts c ON c.id = ic.contact_id WHERE ic.import_id = ? AND c.deleted_at IS NULL`)
      .all(imp.id)
      .map((r) => r.name);
    const tNames = db
      .prepare(`SELECT t.name FROM import_tags it JOIN tags t ON t.id = it.tag_id WHERE it.import_id = ?`)
      .all(imp.id)
      .map((r) => r.name);
    const messages = db
      .prepare(`SELECT seq, sent_at, sender, content, needs_review FROM messages WHERE import_id = ? ORDER BY seq ASC`)
      .all(imp.id);
    const photos = db
      .prepare(`SELECT seq, filename, stored_name, mime_type, size, width, height, caption, ocr_text, created_at FROM photos WHERE import_id = ? AND deleted_at IS NULL ORDER BY seq ASC`)
      .all(imp.id);
    return {
      ...imp,
      contact_names: cNames,
      tag_names: tNames,
      messages,
      photos,
    };
  });

  const payload = {
    format: 'fbi-space-v2',
    exported_at: nowISO(),
    space,
    contacts,
    tags,
    imports: enrichedImports,
  };

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="fbi-space-${spaceId}-${Date.now()}.zip"`
  );

  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('error', (err) => {
    console.error('[backup] space zip error:', err);
    if (!res.headersSent) res.status(500).end();
  });
  archive.pipe(res);
  archive.append(JSON.stringify(payload, null, 2), { name: 'backup.json' });

  const addedFiles = new Set();
  enrichedImports.forEach((imp) => {
    imp.photos.forEach((p) => {
      const safe = path.basename(p.stored_name || '');
      if (!safe || addedFiles.has(safe)) return;
      const fp = path.join(PHOTOS_DIR, safe);
      if (fs.existsSync(fp)) {
        addedFiles.add(safe);
        archive.file(fp, { name: `photos/${safe}` });
      }
    });
  });

  archive.finalize();
});

// 站长全站完整 ZIP 备份（含全部用户、空间、邀请关系与所有原图）
router.get('/backup/export.zip', requireAdmin, (req, res) => {
  const payload = {
    format: 'fbi-full-v2',
    exported_at: nowISO(),
    users: db.prepare(`SELECT * FROM users ORDER BY id ASC`).all(),
    spaces: db.prepare(`SELECT * FROM spaces ORDER BY id ASC`).all(),
    space_members: db.prepare(`SELECT * FROM space_members`).all(),
    space_invites: db.prepare(`SELECT * FROM space_invites`).all(),
    contacts: db.prepare(`SELECT * FROM contacts ORDER BY id ASC`).all(),
    tags: db.prepare(`SELECT * FROM tags ORDER BY id ASC`).all(),
    imports: db.prepare(`SELECT * FROM imports ORDER BY id ASC`).all(),
    import_contacts: db.prepare(`SELECT * FROM import_contacts`).all(),
    import_tags: db.prepare(`SELECT * FROM import_tags`).all(),
    messages: db.prepare(`SELECT * FROM messages ORDER BY id ASC`).all(),
    photos: db.prepare(`SELECT * FROM photos ORDER BY id ASC`).all(),
  };

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="fbi-full-backup-${Date.now()}.zip"`
  );

  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('error', (err) => {
    console.error('[backup] full zip error:', err);
    if (!res.headersSent) res.status(500).end();
  });
  archive.pipe(res);
  archive.append(JSON.stringify(payload, null, 2), { name: 'backup.json' });

  const added = new Set();
  payload.photos.forEach((p) => {
    const safe = path.basename(p.stored_name || '');
    if (!safe || added.has(safe)) return;
    const fp = path.join(PHOTOS_DIR, safe);
    if (fs.existsSync(fp)) {
      added.add(safe);
      archive.file(fp, { name: `photos/${safe}` });
    }
  });

  archive.finalize();
});

// 备份导入恢复（支持站长导入全站 fbi-full-v2，或把单空间 fbi-space-v2 导入为新空间）
router.post('/backup/import', requireAdmin, zipUpload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: '请选择要恢复的 .zip 备份文件。' });
  }
  const tmpPath = req.file.path;
  try {
    const zip = new AdmZip(fs.readFileSync(tmpPath));
    const jsonEntry = zip.getEntry('backup.json');
    if (!jsonEntry) {
      return res.status(400).json({ error: '无效的备份包：缺少 backup.json。' });
    }
    const data = JSON.parse(jsonEntry.getData().toString('utf-8'));

    if (data.format === 'fbi-full-v2') {
      // 提取所有照片到 PHOTOS_DIR
      const restoredStoredNames = [];
      zip.getEntries().forEach((entry) => {
        if (entry.isDirectory || !entry.entryName.startsWith('photos/')) return;
        const safe = path.basename(entry.entryName);
        if (!safe) return;
        fs.writeFileSync(path.join(PHOTOS_DIR, safe), entry.getData());
        restoredStoredNames.push(safe);
      });

      // 保留当前站长会话，避免恢复后当前请求直接掉线
      const currentSession = req.sessionTokenHash
        ? db.prepare(`SELECT * FROM sessions WHERE token_hash = ?`).get(req.sessionTokenHash)
        : null;

      db.pragma('foreign_keys = OFF');
      const tx = db.transaction(() => {
        if (trigramFtsAvailable) dropMessagesFtsTriggers();
        [
          'import_tags',
          'import_contacts',
          'photos',
          'messages',
          'imports',
          'tags',
          'contacts',
          'space_invites',
          'space_members',
          'spaces',
          'users',
        ].forEach((tbl) => db.prepare(`DELETE FROM ${tbl}`).run());

        const insUser = db.prepare(`
          INSERT INTO users (id, username, display_name, avatar_color, password_hash, is_admin, created_at)
          VALUES (@id, @username, @display_name, @avatar_color, @password_hash, @is_admin, @created_at)
        `);
        (data.users || []).forEach((r) => insUser.run(r));

        const insSpace = db.prepare(`
          INSERT INTO spaces (id, name, is_personal, created_by, created_at)
          VALUES (@id, @name, @is_personal, @created_by, @created_at)
        `);
        (data.spaces || []).forEach((r) => insSpace.run(r));

        const insMember = db.prepare(`
          INSERT INTO space_members (space_id, user_id, role, joined_at)
          VALUES (@space_id, @user_id, @role, @joined_at)
        `);
        (data.space_members || []).forEach((r) => insMember.run(r));

        const insInvite = db.prepare(`
          INSERT INTO space_invites (code, space_id, created_by, expires_at, max_uses, used_count, revoked, created_at)
          VALUES (@code, @space_id, @created_by, @expires_at, @max_uses, @used_count, @revoked, @created_at)
        `);
        (data.space_invites || []).forEach((r) => insInvite.run(r));

        const insContact = db.prepare(`
          INSERT INTO contacts (id, space_id, name, alias, avatar_color, created_at, deleted_at)
          VALUES (@id, @space_id, @name, @alias, @avatar_color, @created_at, @deleted_at)
        `);
        (data.contacts || []).forEach((r) => insContact.run(r));

        const insTag = db.prepare(`
          INSERT INTO tags (id, space_id, name, created_at)
          VALUES (@id, @space_id, @name, @created_at)
        `);
        (data.tags || []).forEach((r) => insTag.run(r));

        const insImport = db.prepare(`
          INSERT INTO imports (
            id, space_id, title, note, source, timezone, status, type, contact_id,
            primary_sender, pinned, created_by, updated_by, created_at, updated_at, deleted_at
          ) VALUES (
            @id, @space_id, @title, @note, @source, @timezone, @status, @type, @contact_id,
            @primary_sender, @pinned, @created_by, @updated_by, @created_at, @updated_at, @deleted_at
          )
        `);
        (data.imports || []).forEach((r) => insImport.run(r));

        const insIC = db.prepare(`INSERT OR IGNORE INTO import_contacts (import_id, contact_id) VALUES (@import_id, @contact_id)`);
        (data.import_contacts || []).forEach((r) => insIC.run(r));

        const insIT = db.prepare(`INSERT OR IGNORE INTO import_tags (import_id, tag_id) VALUES (@import_id, @tag_id)`);
        (data.import_tags || []).forEach((r) => insIT.run(r));

        const insMsg = db.prepare(`
          INSERT INTO messages (id, import_id, seq, sent_at, sender, content, confirmed, needs_review, created_by)
          VALUES (@id, @import_id, @seq, @sent_at, @sender, @content, @confirmed, @needs_review, @created_by)
        `);
        (data.messages || []).forEach((r) => insMsg.run(r));

        const insPhoto = db.prepare(`
          INSERT INTO photos (
            id, import_id, seq, filename, stored_name, thumb_name, mime_type, size,
            width, height, caption, ocr_text, ocr_status, uploaded_by, created_at, deleted_at
          ) VALUES (
            @id, @import_id, @seq, @filename, @stored_name, NULL, @mime_type, @size,
            @width, @height, @caption, @ocr_text, @ocr_status, @uploaded_by, @created_at, @deleted_at
          )
        `);
        (data.photos || []).forEach((r) => insPhoto.run(r));

        if (trigramFtsAvailable) {
          db.exec(`INSERT INTO messages_trigram_fts(messages_trigram_fts) VALUES('rebuild')`);
          ensureMessagesFtsTriggers();
        }

        // 若当前会话的 user_id 在恢复后的库中不存在，重绑到恢复后的第一个管理员
        if (currentSession) {
          const matchingUser =
            db.prepare(`SELECT id FROM users WHERE id = ?`).get(currentSession.user_id) ||
            db.prepare(`SELECT id FROM users WHERE is_admin = 1 ORDER BY id ASC LIMIT 1`).get();
          if (matchingUser) {
            db.prepare(`UPDATE sessions SET user_id = ? WHERE token_hash = ?`).run(
              matchingUser.id,
              currentSession.token_hash
            );
          }
        }
      });
      tx();
      db.pragma('foreign_keys = ON');

      // 重新生成 WebP 缩略图
      const allPhotos = db.prepare(`SELECT id, stored_name FROM photos WHERE deleted_at IS NULL`).all();
      const updThumb = db.prepare(`UPDATE photos SET thumb_name = ?, width = COALESCE(width, ?), height = COALESCE(height, ?) WHERE id = ?`);
      for (const p of allPhotos) {
        const info = await processUploadedPhoto(p.stored_name);
        if (info.thumb_name) updThumb.run(info.thumb_name, info.width, info.height, p.id);
      }

      return res.json({
        ok: true,
        mode: 'full',
        users: (data.users || []).length,
        spaces: (data.spaces || []).length,
        imports: (data.imports || []).length,
        photos: restoredStoredNames.length,
      });
    }

    if (data.format === 'fbi-space-v2') {
      const entryMap = new Map();
      zip.getEntries().forEach((entry) => {
        if (!entry.isDirectory && entry.entryName.startsWith('photos/')) {
          entryMap.set(path.basename(entry.entryName), entry);
        }
      });

      const ts = nowISO();
      const spaceName = `${(data.space && data.space.name) || '导入空间'} (恢复)`;
      const newPhotosToThumb = [];

      const tx = db.transaction(() => {
        const spInfo = db
          .prepare(`INSERT INTO spaces (name, is_personal, created_by, created_at) VALUES (?, 0, ?, ?)`)
          .run(spaceName, req.user.id, ts);
        const newSpaceId = Number(spInfo.lastInsertRowid);
        db.prepare(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`).run(
          newSpaceId,
          req.user.id,
          ts
        );

        (data.imports || []).forEach((imp) => {
          const iInfo = db
            .prepare(`
              INSERT INTO imports (
                space_id, title, note, source, timezone, status, type, primary_sender, pinned,
                created_by, updated_by, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?)
            `)
            .run(
              newSpaceId,
              imp.title || '恢复记录',
              imp.note || null,
              imp.source || null,
              imp.timezone || 'local',
              imp.type || 'mixed',
              imp.primary_sender || null,
              imp.pinned ? 1 : 0,
              req.user.id,
              req.user.id,
              imp.created_at || ts,
              ts
            );
          const newImpId = Number(iInfo.lastInsertRowid);
          syncImportContacts(newImpId, newSpaceId, imp.contact_names || []);
          syncImportTags(newImpId, newSpaceId, imp.tag_names || []);

          const insMsg = db.prepare(`
            INSERT INTO messages (import_id, seq, sent_at, sender, content, confirmed, needs_review, created_by)
            VALUES (?, ?, ?, ?, ?, 1, ?, ?)
          `);
          (imp.messages || []).forEach((m, idx) => {
            insMsg.run(newImpId, idx, m.sent_at || null, m.sender || null, m.content, m.needs_review ? 1 : 0, req.user.id);
          });

          const insPhoto = db.prepare(`
            INSERT INTO photos (
              import_id, seq, filename, stored_name, mime_type, size, width, height,
              caption, ocr_text, ocr_status, uploaded_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          (imp.photos || []).forEach((p, idx) => {
            const oldSafe = path.basename(p.stored_name || '');
            const ext = path.extname(oldSafe) || '.png';
            const freshStored = `${crypto.randomUUID()}${ext}`;
            const zEntry = entryMap.get(oldSafe);
            if (zEntry) {
              fs.writeFileSync(path.join(PHOTOS_DIR, freshStored), zEntry.getData());
            }
            const pInfo = insPhoto.run(
              newImpId,
              idx,
              p.filename || freshStored,
              freshStored,
              p.mime_type || null,
              p.size || null,
              p.width || null,
              p.height || null,
              p.caption || null,
              p.ocr_text || null,
              p.ocr_text ? 'done' : 'pending',
              req.user.id,
              p.created_at || ts
            );
            newPhotosToThumb.push({ id: Number(pInfo.lastInsertRowid), stored_name: freshStored });
          });
        });

        return newSpaceId;
      });

      const newSpaceId = tx();
      const updSpaceThumb = db.prepare(`UPDATE photos SET thumb_name = ? WHERE id = ?`);
      for (const p of newPhotosToThumb) {
        const info = await processUploadedPhoto(p.stored_name);
        if (info.thumb_name) updSpaceThumb.run(info.thumb_name, p.id);
      }

      return res.json({
        ok: true,
        mode: 'space',
        spaceId: newSpaceId,
        imports: (data.imports || []).length,
      });
    }

    return res.status(400).json({ error: '不支持的备份文件格式版本。' });
  } catch (err) {
    return res.status(400).json({ error: '恢复备份失败：' + err.message });
  } finally {
    fs.unlink(tmpPath, () => {});
  }
});

// 一键清空某个空间的回收站
router.post('/spaces/:id/trash/empty', requireAuth, (req, res) => {
  const spaceId = Number(req.params.id);
  if (!spaceId || !isSpaceMember(req.user.id, spaceId)) {
    return res.status(403).json({ error: '无权操作该空间回收站。' });
  }

  const trashedImports = db
    .prepare(`SELECT id FROM imports WHERE space_id = ? AND deleted_at IS NOT NULL`)
    .all(spaceId);
  const filesToDelete = [];

  const tx = db.transaction(() => {
    trashedImports.forEach((imp) => {
      const phs = db.prepare(`SELECT stored_name, thumb_name FROM photos WHERE import_id = ?`).all(imp.id);
      filesToDelete.push(...phs);
      db.prepare(`DELETE FROM imports WHERE id = ?`).run(imp.id);
    });

    const trashedPhotos = db
      .prepare(`
        SELECT p.id, p.stored_name, p.thumb_name
        FROM photos p
        JOIN imports i ON i.id = p.import_id
        WHERE i.space_id = ? AND p.deleted_at IS NOT NULL
      `)
      .all(spaceId);
    trashedPhotos.forEach((p) => {
      filesToDelete.push(p);
      db.prepare(`DELETE FROM photos WHERE id = ?`).run(p.id);
    });

    const trashedContacts = db
      .prepare(`SELECT id FROM contacts WHERE space_id = ? AND deleted_at IS NOT NULL`)
      .all(spaceId);
    trashedContacts.forEach((c) => {
      db.prepare(`UPDATE imports SET contact_id = NULL WHERE contact_id = ?`).run(c.id);
      db.prepare(`DELETE FROM import_contacts WHERE contact_id = ?`).run(c.id);
      db.prepare(`DELETE FROM contacts WHERE id = ?`).run(c.id);
    });
  });
  tx();

  filesToDelete.forEach((p) => {
    if (p.stored_name) fs.unlink(path.join(PHOTOS_DIR, p.stored_name), () => {});
    if (p.thumb_name) fs.unlink(path.join(THUMBS_DIR, p.thumb_name), () => {});
  });

  res.json({ ok: true });
});

// 向下兼容旧版 JSON 导出（仅导出当前空间）
router.get('/export', requireAuth, (req, res) => {
  const spaceId = resolveAccessibleSpaceId(req, req.query.spaceId);
  if (!spaceId) return res.status(403).json({ error: '无权导出该空间。' });
  res.redirect(`/api/spaces/${spaceId}/export.zip`);
});

module.exports = router;

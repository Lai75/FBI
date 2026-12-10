import { Hono } from 'hono';
import {
  all,
  first,
  run,
  stmt,
  IN,
  nowISO,
  jsonBody,
  isSpaceMember,
  syncImportContactsStmts,
  syncImportTagsStmts,
  insertPhotosStmts,
  insertId,
  requireAuth,
  resolveAccessibleSpaceId,
  deleteOrphanBlobs,
  photoKeys,
} from '../lib.js';
import { putBlob, getBlob, deleteBlob } from '../storage.js';

const photos = new Hono();

const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 50;

const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.bmp', '.avif']);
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

function extOf(name) {
  const m = /\.[^.\/\\]+$/.exec(String(name || '').toLowerCase());
  return m ? m[0] : '';
}

function resolveImageExt(file) {
  const rawExt = extOf(file.name);
  if (ALLOWED_EXT.has(rawExt)) return rawExt;
  return MIME_TO_EXT[(file.type || '').toLowerCase()] || '';
}

export class UploadError extends Error {}

function isFile(v) {
  return v && typeof v === 'object' && typeof v.arrayBuffer === 'function';
}

// 读取 multipart 里的照片：photos[] 原图（浏览器已压缩），thumbs[] 缩略图（与 photos 一一对应，空文件表示没有），
// photo_meta 为 JSON 数组 [{width, height}]。原图和缩略图写入 KV，返回 photos 表需要的字段。
export async function storeUploadedPhotos(env, form) {
  const files = form.getAll('photos').filter(isFile);
  if (files.length > MAX_FILES) throw new UploadError(`一次最多上传 ${MAX_FILES} 张照片。`);
  const thumbs = form.getAll('thumbs');
  let meta = [];
  try {
    meta = JSON.parse(form.get('photo_meta') || '[]');
  } catch (e) {
    meta = [];
  }

  for (const f of files) {
    const ext = resolveImageExt(f);
    if (!(f.type || '').startsWith('image/') && !ALLOWED_EXT.has(ext)) {
      throw new UploadError('只支持图片文件（jpg/png/gif/webp/heic）。');
    }
    if (f.size > MAX_PHOTO_BYTES) throw new UploadError('单张照片超过 20MB 上限。');
  }

  return Promise.all(
    files.map(async (f, idx) => {
      const storedName = crypto.randomUUID() + (resolveImageExt(f) || '.png');
      await putBlob(env, storedName, await f.arrayBuffer(), f.type || 'image/png');
      let thumbName = null;
      const t = thumbs[idx];
      if (isFile(t) && t.size > 0 && t.size <= MAX_PHOTO_BYTES) {
        thumbName = crypto.randomUUID() + (t.type === 'image/webp' ? '.webp' : '.jpg');
        await putBlob(env, thumbName, await t.arrayBuffer(), t.type || 'image/webp');
      }
      const m = meta[idx] || {};
      return {
        filename: f.name || storedName,
        stored_name: storedName,
        thumb_name: thumbName,
        mime_type: f.type || null,
        size: f.size,
        width: Number(m.width) || null,
        height: Number(m.height) || null,
      };
    })
  );
}

// 上传失败时把已经写进 KV 的文件删掉
export async function discardStored(env, stored) {
  await Promise.all(photoKeys(stored).map((k) => deleteBlob(env, k)));
}

// 新写入的照片 id，供前端跑浏览器 OCR
export async function photoIdsFor(db, importId, stored) {
  return all(
    db,
    `SELECT id, stored_name FROM photos WHERE import_id = ? AND stored_name IN ${IN} ORDER BY seq ASC`,
    importId,
    JSON.stringify(stored.map((p) => p.stored_name))
  );
}

async function readForm(c) {
  try {
    return await c.req.formData();
  } catch (e) {
    throw new UploadError('上传内容格式不正确。');
  }
}

// 空间/人物纯图片相册墙列表
photos.get('/photos', requireAuth, async (c) => {
  const spaceId = await resolveAccessibleSpaceId(c, c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  const clauses = ['i.space_id = ?', 'i.deleted_at IS NULL', 'p.deleted_at IS NULL'];
  const params = [spaceId];
  if (c.req.query('contactId')) {
    clauses.push(`EXISTS (SELECT 1 FROM import_contacts ic WHERE ic.import_id = i.id AND ic.contact_id = ?)`);
    params.push(Number(c.req.query('contactId')));
  }
  if (c.req.query('tagId')) {
    clauses.push(`EXISTS (SELECT 1 FROM import_tags it WHERE it.import_id = i.id AND it.tag_id = ?)`);
    params.push(Number(c.req.query('tagId')));
  }
  const rows = await all(
    c.env.DB,
    `SELECT p.id, p.import_id, p.seq, p.filename, p.stored_name, p.thumb_name,
            p.width, p.height, p.caption, p.ocr_text, p.ocr_status, p.created_at,
            p.uploaded_by, u.display_name AS uploader_name,
            i.title AS import_title, i.note AS import_note
     FROM photos p
     JOIN imports i ON i.id = p.import_id
     LEFT JOIN users u ON u.id = p.uploaded_by
     WHERE ${clauses.join(' AND ')}
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT 500`,
    ...params
  );
  return c.json(rows);
});

// 往已有任意记录里继续追加照片（共享空间内任何成员均可追加）
photos.post('/imports/:id/photos', requireAuth, async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const imp = await first(db, `SELECT * FROM imports WHERE id = ? AND deleted_at IS NULL`, Number(c.req.param('id')));
  if (!imp || !(await isSpaceMember(db, me.id, imp.space_id))) {
    return c.json({ error: '未找到该记录或无权操作。' }, 404);
  }
  let stored;
  try {
    stored = await storeUploadedPhotos(c.env, await readForm(c));
  } catch (e) {
    if (e instanceof UploadError) return c.json({ error: e.message }, 400);
    throw e;
  }
  if (!stored.length) return c.json({ error: '请至少选择一张照片。' }, 400);

  const stats = await first(
    db,
    `SELECT (SELECT COALESCE(MAX(seq), -1) FROM photos WHERE import_id = ?1) AS max_seq,
            (SELECT COUNT(*) FROM messages WHERE import_id = ?1) AS msg_count`,
    imp.id
  );
  const newType = stats.msg_count > 0 || imp.note ? 'mixed' : 'photo';
  const ts = nowISO();
  try {
    await db.batch([
      ...insertPhotosStmts(db, imp.id, stored, stats.max_seq + 1, me.id, ts),
      stmt(db, `UPDATE imports SET type = ?, updated_by = ?, updated_at = ? WHERE id = ?`, newType, me.id, ts, imp.id),
    ]);
  } catch (e) {
    await discardStored(c.env, stored);
    throw e;
  }
  return c.json({ ok: true, added: stored.length, photos: await photoIdsFor(db, imp.id, stored) });
});

// 调整记录内图片顺序
photos.put('/imports/:id/photos/reorder', requireAuth, async (c) => {
  const db = c.env.DB;
  const imp = await first(db, `SELECT * FROM imports WHERE id = ? AND deleted_at IS NULL`, Number(c.req.param('id')));
  if (!imp || !(await isSpaceMember(db, c.get('user').id, imp.space_id))) {
    return c.json({ error: '未找到该记录或无权操作。' }, 404);
  }
  const ids = (await jsonBody(c)).photo_ids;
  const photoIds = Array.isArray(ids) ? ids.map(Number) : [];
  await run(
    db,
    `UPDATE photos SET seq = (SELECT j.key FROM json_each(?1) j WHERE j.value = photos.id)
     WHERE import_id = ?2 AND id IN (SELECT value FROM json_each(?1))`,
    JSON.stringify(photoIds),
    imp.id
  );
  return c.json({ ok: true });
});

// 找到当前用户有权访问的、引用该文件名的照片行（同一文件可能被多个空间的副本共用）
function accessiblePhotoByStored(db, userId, storedName) {
  return first(
    db,
    `SELECT p.stored_name, p.thumb_name, p.mime_type
     FROM photos p
     JOIN imports i ON i.id = p.import_id
     JOIN space_members sm ON sm.space_id = i.space_id AND sm.user_id = ?
     WHERE p.stored_name = ? AND p.deleted_at IS NULL
     LIMIT 1`,
    userId,
    storedName
  );
}

async function blobResponse(c, key, fallbackMime) {
  const blob = await getBlob(c.env, key);
  if (!blob) return null;
  return new Response(blob.body, {
    headers: {
      'Content-Type': blob.mime || fallbackMime || 'application/octet-stream',
      'Cache-Control': 'private, max-age=604800, immutable',
    },
  });
}

// 单张照片原图文件（严格校验登录用户属于该图片所在空间）
photos.get('/photos/file/:storedName', requireAuth, async (c) => {
  const photo = await accessiblePhotoByStored(c.env.DB, c.get('user').id, c.req.param('storedName'));
  if (!photo) return c.body(null, 404);
  return (await blobResponse(c, photo.stored_name, photo.mime_type)) || c.body(null, 404);
});

// 单张照片缩略图（若无缩略图则回退原图）
photos.get('/photos/thumb/:storedName', requireAuth, async (c) => {
  const photo = await accessiblePhotoByStored(c.env.DB, c.get('user').id, c.req.param('storedName'));
  if (!photo) return c.body(null, 404);
  if (photo.thumb_name) {
    const res = await blobResponse(c, photo.thumb_name, 'image/webp');
    if (res) return res;
  }
  return (await blobResponse(c, photo.stored_name, photo.mime_type)) || c.body(null, 404);
});

// 照片回收站列表（必须写在 /photos/:id 之前）
photos.get('/photos/trash', requireAuth, async (c) => {
  const spaceId = await resolveAccessibleSpaceId(c, c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  return c.json(
    await all(
      c.env.DB,
      `SELECT p.id, p.filename, p.stored_name, p.thumb_name, p.deleted_at, p.import_id, i.title AS import_title
       FROM photos p
       JOIN imports i ON i.id = p.import_id
       WHERE i.space_id = ? AND p.deleted_at IS NOT NULL
       ORDER BY p.deleted_at DESC`,
      spaceId
    )
  );
});

async function loadPhoto(c, where) {
  const photo = await first(
    c.env.DB,
    `SELECT p.*, i.space_id FROM photos p JOIN imports i ON i.id = p.import_id WHERE p.id = ? AND ${where}`,
    Number(c.req.param('id'))
  );
  if (!photo || !(await isSpaceMember(c.env.DB, c.get('user').id, photo.space_id))) return null;
  return photo;
}

// 修改单张图片的说明、手动修正 OCR 文本，或由浏览器 OCR 回写结果
// body: { caption?, ocr_text? } 或 { ocr_status: 'failed' }
photos.patch('/photos/:id', requireAuth, async (c) => {
  const db = c.env.DB;
  const photo = await loadPhoto(c, 'p.deleted_at IS NULL');
  if (!photo) return c.json({ error: '未找到该照片或无权修改。' }, 404);
  const body = await jsonBody(c);
  const caption = body.caption !== undefined ? String(body.caption || '').trim() || null : photo.caption;
  let ocrText = photo.ocr_text;
  let ocrStatus = photo.ocr_status;
  if (body.ocr_text !== undefined) {
    ocrText = String(body.ocr_text || '').trim() || null;
    ocrStatus = 'done';
  } else if (body.ocr_status === 'failed') {
    ocrStatus = 'failed';
  }
  await run(db, `UPDATE photos SET caption = ?, ocr_text = ?, ocr_status = ? WHERE id = ?`, caption, ocrText, ocrStatus, photo.id);
  return c.json(await first(db, `SELECT * FROM photos WHERE id = ?`, photo.id));
});

// 从图片墙挑几张照片一键复制到自己所在的另一个空间
// 副本和原图共用 KV 里的同一个文件（省写入额度）；删除时只有没人引用了才真正删文件
photos.post('/photos/copy-to-space', requireAuth, async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const { photo_ids, target_space_id, title, contact_names } = await jsonBody(c);
  const targetSpaceId = Number(target_space_id);
  if (!targetSpaceId || !(await isSpaceMember(db, me.id, targetSpaceId))) {
    return c.json({ error: '无权写入目标空间。' }, 403);
  }
  if (!Array.isArray(photo_ids) || photo_ids.length === 0) return c.json({ error: '请先选择要复制的照片。' }, 400);

  const allowed = await all(
    db,
    `SELECT p.* FROM photos p
     JOIN imports i ON i.id = p.import_id
     JOIN space_members sm ON sm.space_id = i.space_id AND sm.user_id = ?
     WHERE p.id IN ${IN} AND p.deleted_at IS NULL AND i.deleted_at IS NULL
     ORDER BY p.id ASC`,
    me.id,
    JSON.stringify(photo_ids.map(Number))
  );
  if (!allowed.length) return c.json({ error: '未找到可复制的照片。' }, 404);

  const ts = nowISO();
  const dateLabel = new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric', timeZone: 'Asia/Kuala_Lumpur' });
  const finalTitle = String(title || '').trim() || `转存截图 (${allowed.length}张) · ${dateLabel}`;
  const newImportId = await insertId(
    db,
    `INSERT INTO imports (space_id, title, status, type, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, 'confirmed', 'photo', ?, ?, ?, ?)`,
    targetSpaceId,
    finalTitle,
    me.id,
    me.id,
    ts,
    ts
  );
  await db.batch([
    ...(Array.isArray(contact_names) && contact_names.length
      ? syncImportContactsStmts(db, newImportId, targetSpaceId, contact_names)
      : []),
    ...insertPhotosStmts(
      db,
      newImportId,
      allowed.map((p) => ({ ...p, ocr_status: p.ocr_text ? 'done' : p.ocr_status })),
      0,
      me.id,
      ts
    ),
  ]);
  return c.json({ ok: true, id: newImportId, copied: allowed.length }, 201);
});

// 软删除单张照片
photos.delete('/photos/:id', requireAuth, async (c) => {
  const photo = await loadPhoto(c, 'p.deleted_at IS NULL');
  if (!photo) return c.json({ error: '未找到可删除的照片。' }, 404);
  await run(c.env.DB, `UPDATE photos SET deleted_at = ? WHERE id = ?`, nowISO(), photo.id);
  return c.json({ ok: true });
});

// 恢复单张照片
photos.post('/photos/:id/restore', requireAuth, async (c) => {
  const photo = await loadPhoto(c, 'p.deleted_at IS NOT NULL');
  if (!photo) return c.json({ error: '未在回收站中找到该照片。' }, 404);
  await run(c.env.DB, `UPDATE photos SET deleted_at = NULL WHERE id = ?`, photo.id);
  return c.json({ ok: true });
});

// 彻底删除单张照片
photos.delete('/photos/:id/purge', requireAuth, async (c) => {
  const photo = await loadPhoto(c, 'p.deleted_at IS NOT NULL');
  if (!photo) return c.json({ error: '只能彻底删除回收站中的照片。' }, 404);
  await run(c.env.DB, `DELETE FROM photos WHERE id = ?`, photo.id);
  c.executionCtx.waitUntil(deleteOrphanBlobs(c.env, photoKeys([photo])));
  return c.json({ ok: true });
});

// ---------- 浏览器 OCR 配合接口 ----------

photos.get('/ocr/stats', requireAuth, async (c) => {
  const spaceId = await resolveAccessibleSpaceId(c, c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  const rows = await all(
    c.env.DB,
    `SELECT p.ocr_status AS status, COUNT(*) AS count
     FROM photos p JOIN imports i ON i.id = p.import_id
     WHERE p.deleted_at IS NULL AND i.deleted_at IS NULL AND i.space_id = ?
     GROUP BY p.ocr_status`,
    spaceId
  );
  const stats = { pending: 0, processing: 0, done: 0, failed: 0, skipped: 0, queueLength: 0, disabled: false };
  rows.forEach((r) => {
    if (r.status in stats) stats[r.status] = r.count;
  });
  return c.json(stats);
});

// 待识别的照片（默认只返回自己上传的，避免多台设备重复识别；all=1 返回整个空间的）
photos.get('/ocr/pending', requireAuth, async (c) => {
  const spaceId = await resolveAccessibleSpaceId(c, c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  const mineOnly = c.req.query('all') !== '1';
  return c.json(
    await all(
      c.env.DB,
      `SELECT p.id, p.stored_name FROM photos p JOIN imports i ON i.id = p.import_id
       WHERE p.deleted_at IS NULL AND i.deleted_at IS NULL AND i.space_id = ?
         AND p.ocr_status IN ('pending', 'processing') ${mineOnly ? 'AND p.uploaded_by = ?' : ''}
       ORDER BY p.id ASC LIMIT 50`,
      spaceId,
      ...(mineOnly ? [c.get('user').id] : [])
    )
  );
});

// 把失败/未识别的照片重新标记为待识别，由点按钮的这台设备接着识别
photos.post('/ocr/retry', requireAuth, async (c) => {
  const body = await jsonBody(c);
  const spaceId = await resolveAccessibleSpaceId(c, body.space_id || c.req.query('spaceId'));
  if (!spaceId) return c.json({ error: '无权访问该空间。' }, 403);
  const meta = await run(
    c.env.DB,
    `UPDATE photos SET ocr_status = 'pending'
     WHERE deleted_at IS NULL AND (ocr_status IN ('failed', 'skipped', 'pending') OR ocr_text IS NULL)
       AND import_id IN (SELECT id FROM imports WHERE space_id = ? AND deleted_at IS NULL)`,
    spaceId
  );
  return c.json({ ok: true, queued: meta.changes || 0 });
});

export default photos;

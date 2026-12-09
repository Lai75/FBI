const fs = require('fs');
const path = require('path');
const { db, PHOTOS_DIR, TESS_DIR } = require('./db');

const queue = [];
const queuedSet = new Set();
let processing = false;
let sharedWorker = null;
let idleTimer = null;
let shuttingDown = false;

function isOcrDisabled() {
  return process.env.DISABLE_OCR === '1' || process.env.DISABLE_OCR === 'true';
}

function normalizeOcrText(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, '$1$2')
    .replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, '$1$2')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function scheduleWorkerRelease() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    idleTimer = null;
    if (!processing && sharedWorker) {
      const w = sharedWorker;
      sharedWorker = null;
      try {
        await w.terminate();
      } catch (e) { /* ignore */ }
    }
  }, 60 * 1000);
  if (idleTimer.unref) idleTimer.unref();
}

async function getWorker() {
  if (sharedWorker) return sharedWorker;
  const { createWorker } = require('tesseract.js');
  sharedWorker = await createWorker(['chi_sim', 'eng'], 1, {
    cachePath: TESS_DIR,
    logger: () => {},
  });
  return sharedWorker;
}

async function processQueue() {
  if (processing || shuttingDown) return;
  processing = true;

  while (queue.length > 0 && !shuttingDown) {
    const photoId = queue.shift();
    queuedSet.delete(photoId);

    const photo = db
      .prepare(`SELECT id, stored_name, deleted_at FROM photos WHERE id = ?`)
      .get(photoId);
    if (!photo || photo.deleted_at) continue;

    if (isOcrDisabled()) {
      db.prepare(`UPDATE photos SET ocr_status = 'skipped' WHERE id = ?`).run(photoId);
      continue;
    }

    const filePath = path.join(PHOTOS_DIR, photo.stored_name);
    if (!fs.existsSync(filePath)) {
      db.prepare(`UPDATE photos SET ocr_status = 'failed' WHERE id = ?`).run(photoId);
      continue;
    }

    db.prepare(`UPDATE photos SET ocr_status = 'processing' WHERE id = ?`).run(photoId);
    try {
      const worker = await getWorker();
      const ret = await worker.recognize(filePath);
      const cleaned = normalizeOcrText(ret && ret.data && ret.data.text);
      db.prepare(`UPDATE photos SET ocr_text = ?, ocr_status = 'done' WHERE id = ?`).run(
        cleaned || null,
        photoId
      );
    } catch (err) {
      console.warn('[ocr] 图片文字识别失败 (id=%s): %s', photoId, err.message);
      db.prepare(`UPDATE photos SET ocr_status = 'failed' WHERE id = ?`).run(photoId);
      if (sharedWorker) {
        const w = sharedWorker;
        sharedWorker = null;
        try { await w.terminate(); } catch (e) { /* ignore */ }
      }
    }
  }

  processing = false;
  scheduleWorkerRelease();
}

function enqueuePhotoOcr(photoId) {
  const id = Number(photoId);
  if (!Number.isFinite(id)) return;
  if (isOcrDisabled()) {
    db.prepare(`UPDATE photos SET ocr_status = 'skipped' WHERE id = ? AND ocr_status = 'pending'`).run(id);
    return;
  }
  if (queuedSet.has(id)) return;
  queuedSet.add(id);
  queue.push(id);
  setImmediate(processQueue);
}

function resumePendingOcr() {
  if (isOcrDisabled()) return;
  const rows = db
    .prepare(`
      SELECT p.id FROM photos p
      JOIN imports i ON i.id = p.import_id
      WHERE p.deleted_at IS NULL AND i.deleted_at IS NULL
        AND p.ocr_status IN ('pending', 'processing')
      ORDER BY p.id ASC
    `)
    .all();
  rows.forEach((r) => enqueuePhotoOcr(r.id));
}

function retryFailedOcr(spaceId) {
  const params = [];
  let spaceClause = '';
  if (spaceId) {
    spaceClause = 'AND i.space_id = ?';
    params.push(Number(spaceId));
  }
  const rows = db
    .prepare(`
      SELECT p.id FROM photos p
      JOIN imports i ON i.id = p.import_id
      WHERE p.deleted_at IS NULL AND i.deleted_at IS NULL
        AND (p.ocr_status IN ('failed', 'skipped', 'pending') OR p.ocr_text IS NULL)
        ${spaceClause}
      ORDER BY p.id ASC
    `)
    .all(...params);

  const upd = db.prepare(`UPDATE photos SET ocr_status = 'pending' WHERE id = ?`);
  rows.forEach((r) => {
    upd.run(r.id);
    enqueuePhotoOcr(r.id);
  });
  return rows.length;
}

function getOcrStats(spaceId) {
  const params = [];
  let spaceClause = '';
  if (spaceId) {
    spaceClause = 'AND i.space_id = ?';
    params.push(Number(spaceId));
  }
  const rows = db
    .prepare(`
      SELECT p.ocr_status AS status, COUNT(*) AS count
      FROM photos p
      JOIN imports i ON i.id = p.import_id
      WHERE p.deleted_at IS NULL AND i.deleted_at IS NULL ${spaceClause}
      GROUP BY p.ocr_status
    `)
    .all(...params);

  const stats = { pending: 0, processing: 0, done: 0, failed: 0, skipped: 0, queueLength: queue.length, disabled: isOcrDisabled() };
  rows.forEach((r) => {
    if (r.status in stats) stats[r.status] = r.count;
  });
  return stats;
}

async function shutdownOcr() {
  shuttingDown = true;
  queue.length = 0;
  queuedSet.clear();
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (sharedWorker) {
    const w = sharedWorker;
    sharedWorker = null;
    try { await w.terminate(); } catch (e) { /* ignore */ }
  }
}

module.exports = {
  enqueuePhotoOcr,
  resumePendingOcr,
  retryFailedOcr,
  getOcrStats,
  shutdownOcr,
};

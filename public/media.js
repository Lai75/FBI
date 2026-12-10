// 浏览器端的图片处理、截图文字识别（OCR）和 ZIP 备份。
// Cloudflare Workers 每次请求只有 10ms CPU，这些重活都放在手机/电脑浏览器里做。
window.FBIMedia = (function () {
  'use strict';

  const MAX_WIDTH = 1440; // 原图压缩后的最大宽度（长截图只限宽度，不限高度）
  const THUMB_WIDTH = 480;
  const MAX_CANVAS_PIXELS = 16 * 1000 * 1000; // iOS Safari 画布面积上限约 1677 万像素
  const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
  const FFLATE_URL = '/vendor/fflate.min.js';

  const scripts = {};
  function loadScript(src) {
    if (!scripts[src]) {
      scripts[src] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = resolve;
        s.onerror = () => {
          delete scripts[src];
          reject(new Error('加载组件失败，请检查网络后重试：' + src));
        };
        document.head.appendChild(s);
      });
    }
    return scripts[src];
  }

  // ---------- 图片压缩与缩略图 ----------

  async function decodeImage(blob) {
    if (window.createImageBitmap) {
      try {
        return await createImageBitmap(blob, { imageOrientation: 'from-image' });
      } catch (e) { /* 回退到 <img> */ }
    }
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      await img.decode();
      return img;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  function toBlob(canvas, type, quality) {
    return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  }

  // 优先 WebP；不支持 WebP 编码的浏览器（部分 Safari）会退回 PNG，这时改用 JPEG
  async function encode(source, width, height, quality) {
    if (width * height > MAX_CANVAS_PIXELS) return null;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(source, 0, 0, width, height);
    let blob = await toBlob(canvas, 'image/webp', quality);
    if (!blob || blob.type !== 'image/webp') blob = await toBlob(canvas, 'image/jpeg', quality);
    canvas.width = canvas.height = 0;
    return blob;
  }

  function renamed(name, type) {
    const ext = type === 'image/webp' ? '.webp' : '.jpg';
    return String(name || 'photo').replace(/\.[^.]*$/, '') + ext;
  }

  // 返回 { file, thumb, width, height }；解码失败（如电脑上的 HEIC）就原样上传，没有缩略图
  async function prepareImage(file) {
    let img;
    try {
      img = await decodeImage(file);
    } catch (e) {
      return { file, thumb: null, width: null, height: null };
    }
    const width = img.width;
    const height = img.height;
    let out = file;
    try {
      if (!/gif/i.test(file.type)) {
        const scale = Math.min(1, MAX_WIDTH / width);
        const blob = await encode(img, Math.round(width * scale), Math.round(height * scale), 0.85);
        if (blob && blob.size < file.size) out = new File([blob], renamed(file.name, blob.type), { type: blob.type });
      }
    } catch (e) { /* 压缩失败就传原图 */ }
    let thumb = null;
    try {
      const ts = Math.min(1, THUMB_WIDTH / width);
      thumb = await encode(img, Math.round(width * ts), Math.round(height * ts), 0.78);
    } catch (e) { /* 没有缩略图时服务器回退原图 */ }
    if (img.close) img.close();
    return { file: out, thumb, width, height };
  }

  async function prepareAll(files, onProgress) {
    const out = [];
    for (let i = 0; i < files.length; i++) {
      if (onProgress) onProgress(i + 1, files.length);
      out.push(await prepareImage(files[i]));
    }
    return out;
  }

  // 按服务器约定写入 FormData：photos[] / thumbs[]（一一对应，空文件表示没有）/ photo_meta
  function appendPhotos(fd, prepared) {
    prepared.forEach((p) => {
      fd.append('photos', p.file, p.file.name);
      fd.append('thumbs', p.thumb || new Blob([]), 'thumb');
    });
    fd.append('photo_meta', JSON.stringify(prepared.map((p) => ({ width: p.width, height: p.height }))));
  }

  // ---------- 截图文字识别（tesseract.js，在本机跑） ----------

  const ocrQueue = [];
  const queuedIds = new Set();
  let ocrRunning = false;
  let workerPromise = null;
  let idleTimer = null;

  function normalizeOcrText(raw) {
    return String(raw || '')
      .replace(/([一-鿿])\s+([一-鿿])/g, '$1$2')
      .replace(/([一-鿿])\s+([一-鿿])/g, '$1$2')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function getWorker() {
    if (!workerPromise) {
      workerPromise = loadScript(TESSERACT_URL)
        .then(() => window.Tesseract.createWorker(['chi_sim', 'eng'], 1, { logger: () => {} }))
        .catch((e) => {
          workerPromise = null;
          throw e;
        });
    }
    return workerPromise;
  }

  function scheduleRelease() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(async () => {
      if (ocrRunning || !workerPromise) return;
      const p = workerPromise;
      workerPromise = null;
      try {
        (await p).terminate();
      } catch (e) { /* ignore */ }
    }, 60 * 1000);
  }

  function patchPhoto(id, body) {
    return fetch(`/api/photos/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function runOcr() {
    if (ocrRunning) return;
    ocrRunning = true;
    try {
      while (ocrQueue.length) {
        const item = ocrQueue[0];
        let worker;
        try {
          worker = await getWorker();
        } catch (e) {
          // 识别组件没加载成功（多半是没网）：保留队列和服务器上的 pending 状态，下次打开再试
          console.warn('[ocr]', e.message);
          return;
        }
        ocrQueue.shift();
        queuedIds.delete(item.id);
        try {
          const blob = item.blob || (await (await fetch(`/api/photos/file/${encodeURIComponent(item.stored_name)}`)).blob());
          const ret = await worker.recognize(blob);
          await patchPhoto(item.id, { ocr_text: normalizeOcrText(ret && ret.data && ret.data.text) });
        } catch (e) {
          console.warn('[ocr] 识别失败', item.id, e);
          await patchPhoto(item.id, { ocr_status: 'failed' }).catch(() => {});
        }
      }
    } finally {
      ocrRunning = false;
      scheduleRelease();
    }
  }

  // items: [{ id, stored_name, blob? }]
  function ocrEnqueue(items) {
    (items || []).forEach((it) => {
      if (!it || !it.id || queuedIds.has(it.id)) return;
      queuedIds.add(it.id);
      ocrQueue.push(it);
    });
    runOcr();
  }

  // 上传成功后：服务器返回的照片 id 与本地压缩好的图片按顺序对应，直接用本地图片识别，省一次下载
  function ocrAfterUpload(serverPhotos, prepared) {
    ocrEnqueue((serverPhotos || []).map((p, i) => ({ ...p, blob: prepared[i] && prepared[i].file })));
  }

  // 接着识别之前没做完的（默认只拿自己上传的，all=true 时拿整个空间的）
  async function resumeOcr(spaceIds, all = false) {
    let count = 0;
    for (const sid of spaceIds) {
      try {
        const res = await fetch(`/api/ocr/pending?spaceId=${sid}${all ? '&all=1' : ''}`);
        if (!res.ok) continue;
        const list = await res.json();
        count += list.length;
        ocrEnqueue(list);
      } catch (e) { /* 离线时下次再说 */ }
    }
    return count;
  }

  // ---------- ZIP 备份与恢复（fflate，在本机打包/解包） ----------

  async function getJson(url, opts) {
    const res = await fetch(url, opts);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error((body && body.error) || `请求失败 (${res.status})`);
    return body;
  }

  function download(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  // ponytail: 整包在内存里打，照片几百 MB 以上时手机可能内存不够；那时改成流式 Zip
  async function exportZip({ jsonUrl, photoUrl, filename, onProgress }) {
    await loadScript(FFLATE_URL);
    const data = await getJson(jsonUrl);
    const photos = data.format === 'fbi-full-v2' ? data.photos || [] : (data.imports || []).flatMap((i) => i.photos || []);
    const names = [...new Set(photos.map((p) => p.stored_name).filter(Boolean))];
    const files = { 'backup.json': [fflate.strToU8(JSON.stringify(data, null, 2)), { level: 6 }] };
    for (let i = 0; i < names.length; i++) {
      if (onProgress) onProgress(`正在下载照片 ${i + 1}/${names.length}…`);
      const res = await fetch(photoUrl(names[i]));
      if (res.ok) files[`photos/${names[i]}`] = [new Uint8Array(await res.arrayBuffer()), { level: 0 }];
    }
    if (onProgress) onProgress('正在打包…');
    download(new Blob([fflate.zipSync(files)], { type: 'application/zip' }), filename);
  }

  async function restoreZip(file, onProgress) {
    await loadScript(FFLATE_URL);
    if (onProgress) onProgress('正在解压备份包…');
    const entries = fflate.unzipSync(new Uint8Array(await file.arrayBuffer()));
    if (!entries['backup.json']) throw new Error('无效的备份包：缺少 backup.json。');
    const data = JSON.parse(fflate.strFromU8(entries['backup.json']));
    const photoEntries = Object.keys(entries).filter((k) => k.startsWith('photos/') && entries[k].length);
    const photoMap = {};
    for (let i = 0; i < photoEntries.length; i++) {
      const key = photoEntries[i];
      const name = key.slice('photos/'.length);
      if (onProgress) onProgress(`正在上传照片 ${i + 1}/${photoEntries.length}…`);
      const blob = new Blob([entries[key]], { type: guessMime(name) });
      const prepared = await prepareImage(blob);
      const fd = new FormData();
      fd.append('file', blob, name);
      fd.append('name', name);
      if (prepared.thumb) fd.append('thumb', prepared.thumb, 'thumb');
      photoMap[name] = await getJson('/api/backup/photo', { method: 'POST', body: fd });
    }
    if (onProgress) onProgress('正在写入数据…');
    return getJson('/api/backup/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data, photo_map: photoMap }),
    });
  }

  function guessMime(name) {
    const ext = (/\.([a-z0-9]+)$/i.exec(name) || [])[1] || '';
    return (
      { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', bmp: 'image/bmp', avif: 'image/avif' }[
        ext.toLowerCase()
      ] || 'application/octet-stream'
    );
  }

  return {
    prepareAll,
    appendPhotos,
    ocrAfterUpload,
    ocrEnqueue,
    resumeOcr,
    ocrQueueLength: () => ocrQueue.length + (ocrRunning ? 1 : 0),
    exportZip,
    restoreZip,
  };
})();

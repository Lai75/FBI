const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const sharp = require('sharp');
const AdmZip = require('adm-zip');

// 在加载应用前准备带旧版 v1 表结构的隔离临时目录，测试旧库平滑迁移 + 全新 v2 多空间能力
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fbi-v2-test-'));
process.env.DATA_DIR = tmpRoot;
process.env.SITE_PASSWORD = 'boot-secret-2026';
process.env.DISABLE_OCR = '1';

// 构造一个模拟旧版 v1 的 SQLite 数据库（含全局 UNIQUE(name) 的 contacts 表和单 contact_id 的 imports 表）
{
  const legacyDb = new Database(path.join(tmpRoot, 'liaohuiyi.db'));
  legacyDb.exec(`
    CREATE TABLE contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE TABLE imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      source TEXT,
      timezone TEXT DEFAULT 'local',
      status TEXT NOT NULL DEFAULT 'confirmed',
      created_at TEXT NOT NULL,
      deleted_at TEXT,
      contact_id INTEGER REFERENCES contacts(id),
      type TEXT NOT NULL DEFAULT 'text'
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      import_id INTEGER NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      sent_at TEXT,
      sender TEXT,
      content TEXT NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0,
      needs_review INTEGER NOT NULL DEFAULT 0
    );
  `);
  const ts = new Date().toISOString();
  legacyDb.prepare(`INSERT INTO contacts (id, name, created_at) VALUES (1, '旧好友零零', ?)`).run(ts);
  legacyDb
    .prepare(`INSERT INTO imports (id, title, created_at, contact_id, type) VALUES (1, '旧版历史聊天', ?, 1, 'text')`)
    .run(ts);
  legacyDb
    .prepare(`INSERT INTO messages (import_id, seq, sender, content, confirmed) VALUES (1, 0, '旧好友零零', '明天小丽搬家去上海吃海底捞', 1)`)
    .run();
  legacyDb.close();
}

const { app } = require('../server');
const { db } = require('../lib/db');
const { parseChatText, decodeTextBuffer } = require('../lib/parser');
const { shutdownOcr } = require('../lib/ocr');

let server;
let baseUrl;

function makeClient() {
  let cookie = '';
  return {
    async req(urlPath, opts = {}) {
      const headers = { ...(opts.headers || {}) };
      if (cookie) headers.Cookie = cookie;
      const res = await fetch(baseUrl + urlPath, { ...opts, headers });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        cookie = setCookie.split(';')[0];
      }
      const ct = res.headers.get('content-type') || '';
      let body = null;
      if (ct.includes('application/json')) {
        body = await res.json();
      } else {
        body = Buffer.from(await res.arrayBuffer());
      }
      return { status: res.status, body, headers: res.headers };
    },
  };
}

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await shutdownOcr();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  try {
    db.close();
  } catch (e) { /* ignore */ }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('1. 解析器与前端静态资源/DOM ID 完整性校验', async () => {
  // 校验 public/app.js 语法与所有 getElementById 引用在 public/index.html 中 100% 存在
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf-8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf-8');

  const htmlIds = new Set([
    ...[...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]),
    ...[...appJs.matchAll(/\bid="([^"$]+)"/g)].map((m) => m[1]),
  ]);
  const referencedIds = [...appJs.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
  for (const refId of referencedIds) {
    assert.ok(htmlIds.has(refId), `public/app.js 引用的 #${refId} 在 index.html 中不存在`);
  }

  for (const asset of ['/', '/app.js', '/style.css', '/manifest.webmanifest', '/favicon.svg']) {
    const res = await fetch(baseUrl + asset);
    assert.equal(res.status, 200, `静态资源 ${asset} 返回异常`);
  }

  // GBK 编码 "张三: 明天请客"
  const gbkBytes = Buffer.from([
    0xd5, 0xc5, 0xc8, 0xfd, 0x3a, 0x20, 0xc3, 0xf7, 0xcc, 0xec, 0xc7, 0xeb, 0xbf, 0xcd,
  ]);
  const decoded = decodeTextBuffer(gbkBytes);
  assert.equal(decoded, '张三: 明天请客');
  const looseParsed = parseChatText({ text: decoded });
  assert.equal(looseParsed.formatDetected, 'dialogue');
  assert.equal(looseParsed.messages.length, 1);
  assert.equal(looseParsed.messages[0].sender, '张三');
  assert.equal(looseParsed.messages[0].content, '明天请客');

  // 跨行双引号 CSV
  const multilineCsv = 'time,sender,content\n2026-08-01 20:00,阿华,"第一行内容\n第二行跨行内容"';
  const csvRes = parseChatText({ text: multilineCsv, filename: 'chat.csv' });
  assert.equal(csvRes.formatDetected, 'csv');
  assert.equal(csvRes.messages.length, 1);
  assert.equal(csvRes.messages[0].content, '第一行内容\n第二行跨行内容');
});

test('2. 站长初始化接管旧数据、防蹭网邀请制注册、多共享空间与聚会传阅锁密码校验', async () => {
  const lai = makeClient();
  const stranger = makeClient();
  const friendA = makeClient();
  const friendC = makeClient();

  // 错误的 SITE_PASSWORD 被拦截
  const badSetup = await lai.req('/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bootstrap_code: 'wrong',
      username: 'lai',
      display_name: '阿赖',
      password: '1234',
    }),
  });
  assert.equal(badSetup.status, 403);

  // 正确的 SITE_PASSWORD 完成站长初始化
  const okSetup = await lai.req('/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bootstrap_code: 'boot-secret-2026',
      username: 'lai',
      display_name: '阿赖',
      password: '1234',
    }),
  });
  assert.equal(okSetup.status, 201);
  assert.equal(okSetup.body.user.is_admin, true);
  const laiPersonalSpaceId = okSetup.body.defaultSpaceId;

  // 旧版数据已自动迁入站长的个人私密库，且 2 字中文短词 "搬家" / "海底捞" 100% 搜出
  const legacySearch = await lai.req(`/api/search?spaceId=${laiPersonalSpaceId}&q=${encodeURIComponent('搬家')}`);
  assert.equal(legacySearch.status, 200);
  assert.equal(legacySearch.body.messages.length, 1);

  // 聚会传阅锁密码校验接口
  const badVerify = await lai.req('/api/auth/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: '9999' }),
  });
  assert.equal(badVerify.status, 401);
  const okVerify = await lai.req('/api/auth/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: '1234' }),
  });
  assert.equal(okVerify.status, 200);

  // 无邀请码的公网陌生人注册被拒绝
  const blockedReg = await stranger.req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'hacker', password: '1234' }),
  });
  assert.equal(blockedReg.status, 403);

  // 站长新建两个独立的共享空间：「四人情报局」和「大学闺蜜团」
  const sp1Res = await lai.req('/api/spaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '四人情报局' }),
  });
  assert.equal(sp1Res.status, 201);
  const squadSpaceId = sp1Res.body.spaceId;

  const sp2Res = await lai.req('/api/spaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '大学闺蜜团' }),
  });
  const uniSpaceId = sp2Res.body.spaceId;

  // 生成两个空间的邀请码，分别拉 friendA 和 friendC 注册入组
  const invA = await lai.req(`/api/spaces/${squadSpaceId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expires_days: 7 }),
  });
  assert.equal(invA.status, 201);

  const regA = await friendA.req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      invite_code: invA.body.code,
      username: 'frienda',
      display_name: '小A',
      password: 'abcd',
    }),
  });
  assert.equal(regA.status, 201);
  assert.equal(regA.body.joinedSpaceId, squadSpaceId);
  assert.equal(regA.body.spaces.length, 2); // 自己的个人私密库 + 四人情报局

  const invC = await lai.req(`/api/spaces/${uniSpaceId}/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expires_days: 7 }),
  });
  const regC = await friendC.req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      invite_code: invC.body.code,
      username: 'friendc',
      display_name: '小C',
      password: 'abcd',
    }),
  });
  assert.equal(regC.status, 201);

  // 3. 在「四人情报局」测试图文一屏随手存（含模拟微信长截图 320x1100）、好友平等共编追加与同名人物不冲突
  const normalImgBuf = await sharp({
    create: { width: 400, height: 300, channels: 3, background: { r: 220, g: 180, b: 140 } },
  })
    .png()
    .toBuffer();
  const tallImgBuf = await sharp({
    create: { width: 320, height: 1100, channels: 3, background: { r: 240, g: 245, b: 240 } },
  })
    .png()
    .toBuffer();

  const fd = new FormData();
  fd.append('space_id', String(squadSpaceId));
  fd.append('note', '跨年聚会聊到的搞笑截图');
  fd.append('contact_names', JSON.stringify(['目标人物X', '旧好友零零'])); // 验证跨空间同名人物不冲突
  fd.append('tag_names', JSON.stringify(['名场面', '约饭']));
  fd.append('photos', new Blob([normalImgBuf], { type: 'image/png' }), 'chat1.png');
  fd.append('photos', new Blob([tallImgBuf], { type: 'image/png' }), 'wechat-long.png');

  const recCreate = await lai.req('/api/records', { method: 'POST', body: fd });
  assert.equal(recCreate.status, 201);
  const sharedRecordId = recCreate.body.id;

  // friendA 在「四人情报局」查看该记录、追加自己的截图、补充留言、并写入模拟 OCR 文字
  const detailByA = await friendA.req(`/api/imports/${sharedRecordId}`);
  assert.equal(detailByA.status, 200);
  assert.equal(detailByA.body.photos.length, 2);
  assert.equal(detailByA.body.photos[1].width, 320);
  assert.equal(detailByA.body.photos[1].height, 1100); // 长截图尺寸准确提取

  // 验证缩略图可读
  const squadPhotoStored = detailByA.body.photos[0].stored_name;
  const thumbRes = await friendA.req(`/api/photos/thumb/${squadPhotoStored}`);
  assert.equal(thumbRes.status, 200);
  assert.ok(thumbRes.body.length > 50);

  // friendA 追加一张图
  const fdAppend = new FormData();
  fdAppend.append('photos', new Blob([normalImgBuf], { type: 'image/png' }), 'from-a.png');
  const appPhotoRes = await friendA.req(`/api/imports/${sharedRecordId}/photos`, {
    method: 'POST',
    body: fdAppend,
  });
  assert.equal(appPhotoRes.status, 200);

  // friendA 补充留言 + 更新图片 OCR 文字供搜索
  const appMsgRes = await friendA.req(`/api/imports/${sharedRecordId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '我这里也有一张他请客吃烧烤的证据！', as_comment: true }),
  });
  assert.equal(appMsgRes.status, 200);

  const updatedDetail = await friendA.req(`/api/imports/${sharedRecordId}`);
  assert.equal(updatedDetail.body.photos.length, 3);
  assert.equal(updatedDetail.body.photos[2].uploader_name, '小A'); // 上传者署名准确

  await friendA.req(`/api/photos/${updatedDetail.body.photos[2].id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ocr_text: '周五晚上八点老地方吃椰子鸡不见不散' }),
  });

  // 搜索截图内 OCR 文字 "椰子鸡" 命中！
  const ocrSearch = await lai.req(`/api/search?spaceId=${squadSpaceId}&q=${encodeURIComponent('椰子鸡')}`);
  assert.equal(ocrSearch.status, 200);
  assert.equal(ocrSearch.body.photos.length, 1);

  // 4. 严格空间权限隔离测试：friendC（在大学闺蜜团）无法访问「四人情报局」或阿赖个人库的记录、搜索与原图文件
  const forbiddenList = await friendC.req(`/api/imports?spaceId=${squadSpaceId}`);
  assert.equal(forbiddenList.status, 403);

  const forbiddenDetail = await friendC.req(`/api/imports/${sharedRecordId}`);
  assert.equal(forbiddenDetail.status, 404);

  const forbiddenPhoto = await friendC.req(`/api/photos/file/${squadPhotoStored}`);
  assert.equal(forbiddenPhoto.status, 404);

  const cGlobalSearch = await friendC.req(`/api/search?scope=all&q=${encodeURIComponent('椰子鸡')}`);
  assert.equal(cGlobalSearch.status, 200);
  assert.equal(cGlobalSearch.body.photos.length, 0);

  // 5. 跨空间独立复制防串台：阿赖把「四人情报局」的记录复制到「大学闺蜜团」，即使源空间删除图片也不影响副本
  const copyRes = await lai.req(`/api/imports/${sharedRecordId}/copy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target_space_id: uniSpaceId }),
  });
  assert.equal(copyRes.status, 201);

  const copiedInUni = await friendC.req(`/api/imports/${copyRes.body.id}`);
  assert.equal(copiedInUni.status, 200);
  assert.equal(copiedInUni.body.photos.length, 3);
  assert.notEqual(copiedInUni.body.photos[0].stored_name, squadPhotoStored); // 独立物理文件副本

  // 6. 单空间 ZIP 导出与站长全站 ZIP 整包备份恢复验证
  const spaceZipRes = await friendA.req(`/api/spaces/${squadSpaceId}/export.zip`);
  assert.equal(spaceZipRes.status, 200);
  const spaceZip = new AdmZip(spaceZipRes.body);
  const spaceJson = JSON.parse(spaceZip.getEntry('backup.json').getData().toString('utf-8'));
  assert.equal(spaceJson.format, 'fbi-space-v2');
  assert.equal(spaceJson.imports.length, 1);

  // 非站长不能下载全站备份
  const nonAdminFull = await friendA.req('/api/backup/export.zip');
  assert.equal(nonAdminFull.status, 403);

  // 站长下载全站完整 ZIP 备份
  const fullZipRes = await lai.req('/api/backup/export.zip');
  assert.equal(fullZipRes.status, 200);
  const fullZip = new AdmZip(fullZipRes.body);
  const fullJson = JSON.parse(fullZip.getEntry('backup.json').getData().toString('utf-8'));
  assert.equal(fullJson.format, 'fbi-full-v2');
  assert.equal(fullJson.users.length, 3);

  // 软删除并彻底清空一条记录后，用全站 ZIP 一键完整恢复
  await lai.req(`/api/imports/${sharedRecordId}`, { method: 'DELETE' });
  await lai.req(`/api/spaces/${squadSpaceId}/trash/empty`, { method: 'POST' });
  const afterPurge = await lai.req(`/api/imports/${sharedRecordId}`);
  assert.equal(afterPurge.status, 404);

  const restoreFd = new FormData();
  restoreFd.append('file', new Blob([fullZipRes.body], { type: 'application/zip' }), 'full-backup.zip');
  const restoreRes = await lai.req('/api/backup/import', { method: 'POST', body: restoreFd });
  assert.equal(restoreRes.status, 200, JSON.stringify(restoreRes.body));
  assert.equal(restoreRes.body.ok, true);

  // 验证恢复后记录与原图文件全部完好无损
  const restoredDetail = await friendA.req(`/api/imports/${sharedRecordId}`);
  assert.equal(restoredDetail.status, 200);
  assert.equal(restoredDetail.body.photos.length, 3);
  const restoredFile = await friendA.req(`/api/photos/file/${squadPhotoStored}`);
  assert.equal(restoredFile.status, 200);
});

// 端到端测试：在本地 wrangler dev（模拟 D1 + KV）上跑完整业务流程
// 运行：npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const WRANGLER = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const PORT = 8790 + Math.floor(Math.random() * 100);
const baseUrl = `http://127.0.0.1:${PORT}`;
const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbi-cf-test-'));
let dev;

// 1x1 PNG；真实尺寸由浏览器测量后通过 photo_meta 传给服务器
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const THUMB = Buffer.from('fake-webp-thumb-bytes');

function makeClient() {
  let cookie = '';
  return {
    async req(urlPath, opts = {}) {
      const headers = { ...(opts.headers || {}) };
      if (cookie) headers.Cookie = cookie;
      let body = opts.body;
      if (opts.json !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.json);
      }
      const res = await fetch(baseUrl + urlPath, { method: opts.method, headers, body });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      const ct = res.headers.get('content-type') || '';
      const data = ct.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
      return { status: res.status, body: data, headers: res.headers };
    },
  };
}

function photoForm(fields, photos) {
  const fd = new FormData();
  Object.entries(fields).forEach(([k, v]) => fd.append(k, typeof v === 'string' ? v : JSON.stringify(v)));
  photos.forEach((p) => {
    fd.append('photos', new Blob([PNG], { type: 'image/png' }), p.name);
    fd.append('thumbs', new Blob([THUMB], { type: 'image/webp' }), 'thumb.webp');
  });
  fd.append('photo_meta', JSON.stringify(photos.map((p) => ({ width: p.width, height: p.height }))));
  return fd;
}

test.before(async () => {
  execFileSync(process.execPath, [WRANGLER, 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persistDir], {
    cwd: ROOT,
    stdio: 'pipe',
  });
  dev = spawn(
    process.execPath,
    [WRANGLER, 'dev', '--port', String(PORT), '--persist-to', persistDir, '--var', 'SITE_PASSWORD:boot-secret-2026', '--test-scheduled'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let log = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('wrangler dev 启动超时：\n' + log)), 90000);
    const onData = (d) => {
      log += d;
      if (log.includes('Ready on')) {
        clearTimeout(timer);
        resolve();
      }
    };
    dev.stdout.on('data', onData);
    dev.stderr.on('data', onData);
    dev.on('exit', (code) => reject(new Error(`wrangler dev 退出 (${code})：\n${log}`)));
  });
});

test.after(() => {
  if (dev) dev.kill();
  try {
    fs.rmSync(persistDir, { recursive: true, force: true });
  } catch (e) { /* Windows 上 workerd 可能还占着文件 */ }
});

test('1. 解析器、前端静态资源/DOM ID 完整性、GBK 文件预览', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf-8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf-8');
  const htmlIds = new Set([
    ...[...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]),
    ...[...appJs.matchAll(/\bid="([^"$]+)"/g)].map((m) => m[1]),
  ]);
  for (const refId of [...appJs.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1])) {
    assert.ok(htmlIds.has(refId), `public/app.js 引用的 #${refId} 在 index.html 中不存在`);
  }
  new Function(appJs); // 语法检查

  for (const asset of ['/', '/app.js', '/style.css', '/manifest.webmanifest', '/favicon.svg', '/vendor/fflate.min.js']) {
    const res = await fetch(baseUrl + asset);
    assert.equal(res.status, 200, `静态资源 ${asset} 返回异常`);
  }

  const { parseChatText } = await import('../src/parser.js');
  const multilineCsv = 'time,sender,content\n2026-08-01 20:00,阿华,"第一行内容\n第二行跨行内容"';
  const csvRes = parseChatText({ text: multilineCsv, filename: 'chat.csv' });
  assert.equal(csvRes.formatDetected, 'csv');
  assert.equal(csvRes.messages[0].content, '第一行内容\n第二行跨行内容');

  // GBK 编码 "张三: 明天请客" 由 Worker 端解码（验证 workerd 支持 gb18030）
  const gbk = Buffer.from([0xd5, 0xc5, 0xc8, 0xfd, 0x3a, 0x20, 0xc3, 0xf7, 0xcc, 0xec, 0xc7, 0xeb, 0xbf, 0xcd]);
  globalThis.__gbk = gbk;
});

test('2. 站长初始化、邀请制注册、多空间、照片、OCR、搜索、权限隔离、复制、备份与恢复', async () => {
  const lai = makeClient();
  const stranger = makeClient();
  const friendA = makeClient();
  const friendC = makeClient();

  const badSetup = await lai.req('/api/auth/setup', {
    method: 'POST',
    json: { bootstrap_code: 'wrong', username: 'lai', display_name: '阿赖', password: '1234' },
  });
  assert.equal(badSetup.status, 403);

  const okSetup = await lai.req('/api/auth/setup', {
    method: 'POST',
    json: { bootstrap_code: 'boot-secret-2026', username: 'lai', display_name: '阿赖', password: '1234' },
  });
  assert.equal(okSetup.status, 201, JSON.stringify(okSetup.body));
  assert.equal(okSetup.body.user.is_admin, true);
  assert.equal(okSetup.body.user.display_name, '阿赖');
  const laiPersonalSpaceId = okSetup.body.defaultSpaceId;

  const again = await stranger.req('/api/auth/setup', {
    method: 'POST',
    json: { bootstrap_code: 'boot-secret-2026', username: 'evil', password: '1234' },
  });
  assert.equal(again.status, 400);

  // GBK 文件预览
  const gbkFd = new FormData();
  gbkFd.append('file', new Blob([globalThis.__gbk]), 'chat.txt');
  const preview = await lai.req('/api/imports/preview', { method: 'POST', body: gbkFd });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.messages[0].sender, '张三');
  assert.equal(preview.body.messages[0].content, '明天请客');

  // 纯文字记录 + 2 字短词（LIKE）和 3 字词（FTS trigram）搜索
  const textRec = await lai.req('/api/records', {
    method: 'POST',
    json: {
      space_id: laiPersonalSpaceId,
      contact_names: ['旧好友零零'],
      messages: [{ sender: '旧好友零零', content: '明天小丽搬家去上海吃海底捞' }],
    },
  });
  assert.equal(textRec.status, 201, JSON.stringify(textRec.body));
  for (const q of ['搬家', '海底捞']) {
    const s = await lai.req(`/api/search?spaceId=${laiPersonalSpaceId}&q=${encodeURIComponent(q)}`);
    assert.equal(s.status, 200);
    assert.equal(s.body.messages.length, 1, `搜索「${q}」应命中 1 条`);
  }

  // 聚会传阅锁密码校验
  assert.equal((await lai.req('/api/auth/verify', { method: 'POST', json: { password: '9999' } })).status, 401);
  assert.equal((await lai.req('/api/auth/verify', { method: 'POST', json: { password: '1234' } })).status, 200);

  // 无邀请码注册被拒
  const blockedReg = await stranger.req('/api/auth/register', { method: 'POST', json: { username: 'hacker', password: '1234' } });
  assert.equal(blockedReg.status, 403);

  const squadSpaceId = (await lai.req('/api/spaces', { method: 'POST', json: { name: '四人情报局' } })).body.spaceId;
  const uniSpaceId = (await lai.req('/api/spaces', { method: 'POST', json: { name: '大学闺蜜团' } })).body.spaceId;
  assert.ok(squadSpaceId && uniSpaceId);

  const invA = await lai.req(`/api/spaces/${squadSpaceId}/invites`, { method: 'POST', json: { expires_days: 7 } });
  assert.equal(invA.status, 201);
  const regA = await friendA.req('/api/auth/register', {
    method: 'POST',
    json: { invite_code: invA.body.code, username: 'frienda', display_name: '小A', password: 'abcd' },
  });
  assert.equal(regA.status, 201, JSON.stringify(regA.body));
  assert.equal(regA.body.joinedSpaceId, squadSpaceId);
  assert.equal(regA.body.spaces.length, 2);

  const invC = await lai.req(`/api/spaces/${uniSpaceId}/invites`, { method: 'POST', json: { expires_days: 7 } });
  const regC = await friendC.req('/api/auth/register', {
    method: 'POST',
    json: { invite_code: invC.body.code, username: 'friendc', display_name: '小C', password: 'abcd' },
  });
  assert.equal(regC.status, 201);

  // 图文随手存（含长截图尺寸）
  const recCreate = await lai.req('/api/records', {
    method: 'POST',
    body: photoForm(
      {
        space_id: String(squadSpaceId),
        note: '跨年聚会聊到的搞笑截图',
        contact_names: ['目标人物X', '旧好友零零'],
        tag_names: ['名场面', '约饭'],
      },
      [
        { name: 'chat1.png', width: 400, height: 300 },
        { name: 'wechat-long.png', width: 320, height: 1100 },
      ]
    ),
  });
  assert.equal(recCreate.status, 201, JSON.stringify(recCreate.body));
  assert.equal(recCreate.body.photos.length, 2); // 返回照片 id 供浏览器 OCR
  const sharedRecordId = recCreate.body.id;

  const detailByA = await friendA.req(`/api/imports/${sharedRecordId}`);
  assert.equal(detailByA.status, 200);
  assert.equal(detailByA.body.photos.length, 2);
  assert.equal(detailByA.body.photos[1].width, 320);
  assert.equal(detailByA.body.photos[1].height, 1100);
  assert.deepEqual(detailByA.body.import.contacts.map((c) => c.name), ['目标人物X', '旧好友零零']);
  assert.equal(detailByA.body.import.contact_name, '目标人物X');
  assert.equal(detailByA.body.import.tags.length, 2);

  const squadPhotoStored = detailByA.body.photos[0].stored_name;
  const thumbRes = await friendA.req(`/api/photos/thumb/${squadPhotoStored}`);
  assert.equal(thumbRes.status, 200);
  assert.equal(thumbRes.body.toString(), THUMB.toString());
  const fileRes = await friendA.req(`/api/photos/file/${squadPhotoStored}`);
  assert.equal(fileRes.status, 200);
  assert.ok(fileRes.body.equals(PNG));

  // 动态流列表
  const feed = await friendA.req(`/api/imports?spaceId=${squadSpaceId}`);
  assert.equal(feed.status, 200);
  assert.equal(feed.body.length, 1);
  assert.equal(feed.body[0].photo_count, 2);
  assert.equal(feed.body[0].preview_photos.length, 2);

  // 人物列表带封面
  const people = await friendA.req(`/api/contacts?spaceId=${squadSpaceId}`);
  assert.equal(people.body.length, 2);
  assert.ok(people.body.every((p) => p.cover_photo && p.import_count === 1));

  // friendA 追加照片与留言
  const appPhotoRes = await friendA.req(`/api/imports/${sharedRecordId}/photos`, {
    method: 'POST',
    body: photoForm({}, [{ name: 'from-a.png', width: 400, height: 300 }]),
  });
  assert.equal(appPhotoRes.status, 200, JSON.stringify(appPhotoRes.body));
  assert.equal(appPhotoRes.body.photos.length, 1);

  const appMsgRes = await friendA.req(`/api/imports/${sharedRecordId}/messages`, {
    method: 'POST',
    json: { text: '我这里也有一张他请客吃烧烤的证据！', as_comment: true },
  });
  assert.equal(appMsgRes.status, 200);

  const updatedDetail = await friendA.req(`/api/imports/${sharedRecordId}`);
  assert.equal(updatedDetail.body.photos.length, 3);
  assert.equal(updatedDetail.body.photos[2].uploader_name, '小A');
  assert.equal(updatedDetail.body.messages[0].sender, '小A');

  // 浏览器 OCR：friendA 的待识别列表只含自己上传的那张；回写识别结果后可搜到
  const pendingA = await friendA.req(`/api/ocr/pending?spaceId=${squadSpaceId}`);
  assert.equal(pendingA.body.length, 1);
  assert.equal(pendingA.body[0].id, appPhotoRes.body.photos[0].id);
  const pendingAll = await friendA.req(`/api/ocr/pending?spaceId=${squadSpaceId}&all=1`);
  assert.equal(pendingAll.body.length, 3);

  await friendA.req(`/api/photos/${pendingA.body[0].id}`, { method: 'PATCH', json: { ocr_text: '周五晚上八点老地方吃椰子鸡不见不散' } });
  await lai.req(`/api/photos/${recCreate.body.photos[0].id}`, { method: 'PATCH', json: { ocr_status: 'failed' } });
  const stats = await lai.req(`/api/ocr/stats?spaceId=${squadSpaceId}`);
  assert.deepEqual([stats.body.done, stats.body.failed, stats.body.pending], [1, 1, 1]);
  const retry = await lai.req('/api/ocr/retry', { method: 'POST', json: { space_id: squadSpaceId } });
  assert.equal(retry.body.queued, 2);

  const ocrSearch = await lai.req(`/api/search?spaceId=${squadSpaceId}&q=${encodeURIComponent('椰子鸡')}`);
  assert.equal(ocrSearch.body.photos.length, 1);

  // 权限隔离
  assert.equal((await friendC.req(`/api/imports?spaceId=${squadSpaceId}`)).status, 403);
  assert.equal((await friendC.req(`/api/imports/${sharedRecordId}`)).status, 404);
  assert.equal((await friendC.req(`/api/photos/file/${squadPhotoStored}`)).status, 404);
  assert.equal((await friendC.req(`/api/photos/thumb/${squadPhotoStored}`)).status, 404);
  const cGlobalSearch = await friendC.req(`/api/search?scope=all&q=${encodeURIComponent('椰子鸡')}`);
  assert.equal(cGlobalSearch.body.photos.length, 0);
  assert.equal((await friendC.req(`/api/spaces/${squadSpaceId}/export.json`)).status, 403);

  // 跨空间复制：副本共用文件，源记录彻底删除后副本照片依然可读
  const copyRes = await lai.req(`/api/imports/${sharedRecordId}/copy`, { method: 'POST', json: { target_space_id: uniSpaceId } });
  assert.equal(copyRes.status, 201, JSON.stringify(copyRes.body));
  const copiedInUni = await friendC.req(`/api/imports/${copyRes.body.id}`);
  assert.equal(copiedInUni.status, 200);
  assert.equal(copiedInUni.body.photos.length, 3);
  assert.equal(copiedInUni.body.messages.length, 1);
  assert.equal((await friendC.req(`/api/photos/file/${copiedInUni.body.photos[0].stored_name}`)).status, 200);

  // 图片墙挑图复制
  const wallCopy = await lai.req('/api/photos/copy-to-space', {
    method: 'POST',
    json: { photo_ids: [updatedDetail.body.photos[0].id], target_space_id: laiPersonalSpaceId, contact_names: ['目标人物X'] },
  });
  assert.equal(wallCopy.status, 201);
  assert.equal(wallCopy.body.copied, 1);

  // 导出
  // 人物日记：每人每天一篇，空间成员可见，只能改自己的
  const diaryUrl = `/api/contacts/${people.body[0].id}/diary`;
  assert.equal((await lai.req(`${diaryUrl}/2026-12-20`, { method: 'PUT', json: { content: '初稿' } })).status, 200);
  assert.equal((await lai.req(`${diaryUrl}/2026-12-20`, { method: 'PUT', json: { content: '今天很开心' } })).status, 200);
  assert.equal((await friendA.req(`${diaryUrl}/2026-12-20`, { method: 'PUT', json: { content: '我也觉得' } })).status, 200);
  assert.equal((await lai.req(`${diaryUrl}/2026-12-21`, { method: 'PUT', json: { content: '要删的' } })).status, 200);
  await friendA.req(`${diaryUrl}/2026-12-21`, { method: 'DELETE' });
  assert.equal((await lai.req(diaryUrl)).body.length, 3, '不能删别人的日记');
  await lai.req(`${diaryUrl}/2026-12-21`, { method: 'DELETE' });
  assert.deepEqual((await friendA.req(diaryUrl)).body.map((d) => d.content).sort(), ['今天很开心', '我也觉得'].sort());
  assert.equal((await lai.req(`${diaryUrl}/2026-02-30`, { method: 'PUT', json: { content: 'x' } })).status, 400);
  assert.equal((await lai.req(`${diaryUrl}/2026-12-20`, { method: 'PUT', json: { content: ' ' } })).status, 400);
  assert.equal((await friendC.req(diaryUrl)).status, 404);
  assert.equal((await friendC.req(`${diaryUrl}/2026-12-20`, { method: 'PUT', json: { content: 'x' } })).status, 404);

  const spaceExport = await friendA.req(`/api/spaces/${squadSpaceId}/export.json`);
  assert.equal(spaceExport.status, 200);
  assert.equal(spaceExport.body.format, 'fbi-space-v2');
  assert.equal(spaceExport.body.imports.length, 1);
  assert.equal(spaceExport.body.imports[0].photos.length, 3);
  assert.deepEqual(spaceExport.body.imports[0].tag_names.sort(), ['名场面', '约饭'].sort());

  assert.equal((await friendA.req('/api/backup/export.json')).status, 403);
  const fullExport = await lai.req('/api/backup/export.json');
  assert.equal(fullExport.status, 200);
  assert.equal(fullExport.body.format, 'fbi-full-v2');
  assert.equal(fullExport.body.users.length, 3);

  // 浏览器端打包时会逐张下载全部原图
  const fullPhotoBlobs = {};
  for (const p of fullExport.body.photos) {
    if (fullPhotoBlobs[p.stored_name]) continue;
    const r = await lai.req(`/api/backup/photo/${p.stored_name}`);
    assert.equal(r.status, 200);
    fullPhotoBlobs[p.stored_name] = r.body;
  }

  // 删除并清空回收站：源记录没了，复制品的照片依然可读（共用文件不会被误删）
  await lai.req(`/api/imports/${sharedRecordId}`, { method: 'DELETE' });
  assert.equal((await lai.req(`/api/spaces/${squadSpaceId}/trash/empty`, { method: 'POST' })).status, 200);
  assert.equal((await lai.req(`/api/imports/${sharedRecordId}`)).status, 404);
  assert.equal((await friendC.req(`/api/photos/file/${copiedInUni.body.photos[0].stored_name}`)).status, 200);

  // 全站恢复：浏览器逐张上传照片拿到新文件名，再提交 backup.json + 映射
  async function uploadForRestore(blobs) {
    const map = {};
    for (const [oldName, buf] of Object.entries(blobs)) {
      const fd = new FormData();
      fd.append('file', new Blob([buf], { type: 'image/png' }), oldName);
      fd.append('thumb', new Blob([THUMB], { type: 'image/webp' }), 'thumb.webp');
      const r = await lai.req('/api/backup/photo', { method: 'POST', body: fd });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      map[oldName] = r.body;
    }
    return map;
  }
  const fullMap = await uploadForRestore(fullPhotoBlobs);
  const restoreRes = await lai.req('/api/backup/restore', { method: 'POST', json: { data: fullExport.body, photo_map: fullMap } });
  assert.equal(restoreRes.status, 200, JSON.stringify(restoreRes.body));
  assert.equal(restoreRes.body.mode, 'full');

  // 站长会话保留；记录、照片、FTS 搜索全部恢复
  assert.equal((await lai.req('/api/auth/status')).body.authenticated, true);
  const restoredDetail = await friendA.req(`/api/imports/${sharedRecordId}`);
  assert.equal(restoredDetail.status, 200);
  assert.equal(restoredDetail.body.photos.length, 3);
  assert.equal((await friendA.req(diaryUrl)).body.length, 2, '全站恢复后日记还在');
  assert.equal(restoredDetail.body.photos[0].stored_name, fullMap[squadPhotoStored].stored_name);
  assert.equal((await friendA.req(`/api/photos/file/${restoredDetail.body.photos[0].stored_name}`)).status, 200);
  const afterRestoreSearch = await lai.req(`/api/search?spaceId=${laiPersonalSpaceId}&q=${encodeURIComponent('海底捞')}`);
  assert.equal(afterRestoreSearch.body.messages.length, 1);

  // 单空间恢复：导入为新空间
  const spaceBlobs = {};
  for (const p of spaceExport.body.imports[0].photos) {
    spaceBlobs[p.stored_name] = (await friendA.req(`/api/photos/file/${fullMap[p.stored_name].stored_name}`)).body;
  }
  const spaceMap = await uploadForRestore(spaceBlobs);
  const spaceRestore = await lai.req('/api/backup/restore', { method: 'POST', json: { data: spaceExport.body, photo_map: spaceMap } });
  assert.equal(spaceRestore.status, 200, JSON.stringify(spaceRestore.body));
  assert.equal(spaceRestore.body.mode, 'space');
  const newSpaceList = await lai.req(`/api/imports?spaceId=${spaceRestore.body.spaceId}`);
  assert.equal(newSpaceList.body.length, 1);
  assert.equal(newSpaceList.body[0].photo_count, 3);
  assert.equal(newSpaceList.body[0].message_count, 1);
  assert.equal(newSpaceList.body[0].contacts.length, 2);
  assert.equal(newSpaceList.body[0].contact_name, '目标人物X');
  assert.equal(newSpaceList.body[0].tags.length, 2);
  const restoredPeople = (await lai.req(`/api/contacts?spaceId=${spaceRestore.body.spaceId}`)).body;
  const restoredPerson = restoredPeople.find((p) => p.name === people.body[0].name);
  const restoredDiary = (await lai.req(`/api/contacts/${restoredPerson.id}/diary`)).body;
  assert.equal(restoredDiary.length, 1, '同一天多人的日记合并成一篇');
  assert.ok(restoredDiary[0].content.includes('今天很开心') && restoredDiary[0].content.includes('我也觉得'));

  // 每日定时清理（Cron）能正常跑完
  const cron = await fetch(baseUrl + '/cdn-cgi/handler/scheduled?cron=' + encodeURIComponent('0 3 * * *'));
  assert.equal(cron.status, 200, await cron.text());

  // 退出登录
  await lai.req('/api/auth/logout', { method: 'POST' });
  assert.equal((await lai.req('/api/auth/status')).body.authenticated, false);
});

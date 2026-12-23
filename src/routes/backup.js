// 备份与恢复。ZIP 的打包和解包都在浏览器里做（Workers 内存和 CPU 不够打包大量照片）：
// - 导出：浏览器先取 export.json，再逐张下载照片，用 fflate 打成和 Node 版格式一致的 ZIP
// - 恢复：浏览器解压 ZIP，逐张上传照片（POST /backup/photo 拿到新文件名），最后把 backup.json 连同文件名映射提交到 /backup/restore
import { Hono } from 'hono';
import {
  all,
  first,
  run,
  stmt,
  nowISO,
  jsonBody,
  jsonChunks,
  isSpaceMember,
  createSpace,
  pickAvatarColor,
  requireAuth,
  requireAdmin,
  deleteOrphanBlobs,
  photoKeys,
} from '../lib.js';
import { putBlob, getBlob } from '../storage.js';

const backup = new Hono();

const FULL_TABLES = {
  users: ['id', 'username', 'display_name', 'avatar_color', 'password_hash', 'is_admin', 'created_at'],
  spaces: ['id', 'name', 'is_personal', 'created_by', 'created_at'],
  space_members: ['space_id', 'user_id', 'role', 'joined_at'],
  space_invites: ['code', 'space_id', 'created_by', 'expires_at', 'max_uses', 'used_count', 'revoked', 'created_at'],
  contacts: ['id', 'space_id', 'name', 'alias', 'avatar_color', 'created_at', 'deleted_at'],
  tags: ['id', 'space_id', 'name', 'created_at'],
  imports: [
    'id', 'space_id', 'title', 'note', 'source', 'timezone', 'status', 'type', 'contact_id',
    'primary_sender', 'pinned', 'created_by', 'updated_by', 'created_at', 'updated_at', 'deleted_at',
  ],
  import_contacts: ['import_id', 'contact_id'],
  import_tags: ['import_id', 'tag_id'],
  messages: ['id', 'import_id', 'seq', 'sent_at', 'sender', 'content', 'confirmed', 'needs_review', 'created_by'],
  photos: [
    'id', 'import_id', 'seq', 'filename', 'stored_name', 'thumb_name', 'mime_type', 'size', 'width', 'height',
    'caption', 'ocr_text', 'ocr_status', 'uploaded_by', 'created_at', 'deleted_at',
  ],
  diary_entries: ['id', 'contact_id', 'user_id', 'entry_date', 'content', 'created_at', 'updated_at'],
};

// 一行行数组 → INSERT … SELECT json_extract(value,'$[i]') FROM json_each(?)
function insertRowsStmts(db, table, cols, rows, override = {}) {
  const select = cols.map((col, i) => (col in override ? override[col] : `json_extract(value, '$[${i}]')`)).join(', ');
  return jsonChunks(rows.map((r) => cols.map((col) => (r[col] === undefined ? null : r[col])))).map((chunk) =>
    stmt(db, `INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) SELECT ${select} FROM json_each(?)`, chunk.json)
  );
}

// ---------- 导出 ----------

// 单空间导出 JSON（该空间任何成员均可导出），格式 fbi-space-v2
backup.get('/spaces/:id/export.json', requireAuth, async (c) => {
  const db = c.env.DB;
  const spaceId = Number(c.req.param('id'));
  if (!spaceId || !(await isSpaceMember(db, c.get('user').id, spaceId))) return c.json({ error: '无权导出该空间。' }, 403);
  const space = await first(db, `SELECT id, name, is_personal, created_at FROM spaces WHERE id = ?`, spaceId);
  if (!space) return c.json({ error: '空间不存在。' }, 404);

  const live = `SELECT id FROM imports WHERE space_id = ? AND deleted_at IS NULL`;
  const [contacts, tags, imports, impContacts, impTags, messages, photos, diary] = await db.batch([
    stmt(db, `SELECT id, name, alias, avatar_color, created_at FROM contacts WHERE space_id = ? AND deleted_at IS NULL`, spaceId),
    stmt(db, `SELECT id, name, created_at FROM tags WHERE space_id = ?`, spaceId),
    stmt(db, `SELECT * FROM imports WHERE space_id = ? AND deleted_at IS NULL ORDER BY created_at ASC`, spaceId),
    stmt(
      db,
      `SELECT ic.import_id, c.name FROM import_contacts ic JOIN contacts c ON c.id = ic.contact_id
       WHERE ic.import_id IN (${live}) AND c.deleted_at IS NULL`,
      spaceId
    ),
    stmt(db, `SELECT it.import_id, t.name FROM import_tags it JOIN tags t ON t.id = it.tag_id WHERE it.import_id IN (${live})`, spaceId),
    stmt(
      db,
      `SELECT import_id, seq, sent_at, sender, content, needs_review FROM messages WHERE import_id IN (${live}) ORDER BY import_id, seq ASC`,
      spaceId
    ),
    stmt(
      db,
      `SELECT import_id, seq, filename, stored_name, mime_type, size, width, height, caption, ocr_text, created_at
       FROM photos WHERE import_id IN (${live}) AND deleted_at IS NULL ORDER BY import_id, seq ASC`,
      spaceId
    ),
    stmt(
      db,
      `SELECT c.name AS contact_name, u.username AS author, u.display_name AS author_name, d.entry_date, d.content, d.created_at
       FROM diary_entries d JOIN contacts c ON c.id = d.contact_id JOIN users u ON u.id = d.user_id
       WHERE c.space_id = ? AND c.deleted_at IS NULL ORDER BY d.entry_date, d.id`,
      spaceId
    ),
  ]);

  const group = (rows, pick) => {
    const m = new Map();
    rows.results.forEach((r) => {
      if (!m.has(r.import_id)) m.set(r.import_id, []);
      m.get(r.import_id).push(pick(r));
    });
    return m;
  };
  const cMap = group(impContacts, (r) => r.name);
  const tMap = group(impTags, (r) => r.name);
  const mMap = group(messages, ({ import_id, ...m }) => m);
  const pMap = group(photos, ({ import_id, ...p }) => p);

  return c.json({
    format: 'fbi-space-v2',
    exported_at: nowISO(),
    space,
    contacts: contacts.results,
    tags: tags.results,
    imports: imports.results.map((imp) => ({
      ...imp,
      contact_names: cMap.get(imp.id) || [],
      tag_names: tMap.get(imp.id) || [],
      messages: mMap.get(imp.id) || [],
      photos: pMap.get(imp.id) || [],
    })),
    diary: diary.results,
  });
});

// 站长全站导出 JSON，格式 fbi-full-v2
backup.get('/backup/export.json', requireAdmin, async (c) => {
  const db = c.env.DB;
  const names = Object.keys(FULL_TABLES);
  const ordered = { users: 'id', spaces: 'id', contacts: 'id', tags: 'id', imports: 'id', messages: 'id', photos: 'id' };
  const results = await db.batch(
    names.map((t) => stmt(db, `SELECT * FROM ${t}${ordered[t] ? ` ORDER BY ${ordered[t]} ASC` : ''}`))
  );
  const payload = { format: 'fbi-full-v2', exported_at: nowISO() };
  names.forEach((t, i) => {
    payload[t] = results[i].results;
  });
  return c.json(payload);
});

// 站长下载任意照片原图（全站备份要包含所有空间的照片）
backup.get('/backup/photo/:storedName', requireAdmin, async (c) => {
  const name = c.req.param('storedName');
  const row = await first(c.env.DB, `SELECT stored_name, mime_type FROM photos WHERE stored_name = ? LIMIT 1`, name);
  const blob = row && (await getBlob(c.env, row.stored_name));
  if (!blob) return c.body(null, 404);
  return new Response(blob.body, { headers: { 'Content-Type': blob.mime || row.mime_type || 'application/octet-stream' } });
});

// ---------- 恢复 ----------

// 上传一张备份里的照片（可附缩略图），返回新的文件名
backup.post('/backup/photo', requireAdmin, async (c) => {
  let form;
  try {
    form = await c.req.formData();
  } catch (e) {
    return c.json({ error: '上传内容格式不正确。' }, 400);
  }
  const file = form.get('file');
  if (!file || typeof file === 'string' || !file.size) return c.json({ error: '缺少照片文件。' }, 400);
  if (file.size > 24 * 1024 * 1024) return c.json({ error: '照片超过 24MB，无法存入。' }, 400);
  const ext = (/\.[a-z0-9]{1,5}$/i.exec(String(form.get('name') || file.name || '')) || ['.png'])[0].toLowerCase();
  const storedName = crypto.randomUUID() + ext;
  await putBlob(c.env, storedName, await file.arrayBuffer(), file.type || 'image/png');
  let thumbName = null;
  const thumb = form.get('thumb');
  if (thumb && typeof thumb !== 'string' && thumb.size) {
    thumbName = crypto.randomUUID() + (thumb.type === 'image/webp' ? '.webp' : '.jpg');
    await putBlob(c.env, thumbName, await thumb.arrayBuffer(), thumb.type || 'image/webp');
  }
  return c.json({ stored_name: storedName, thumb_name: thumbName });
});

// 提交 backup.json 完成恢复：body = { data, photo_map: { 旧文件名: { stored_name, thumb_name } } }
// fbi-full-v2 覆盖全站数据；fbi-space-v2 导入为一个新空间
backup.post('/backup/restore', requireAdmin, async (c) => {
  const db = c.env.DB;
  const me = c.get('user');
  const { data, photo_map } = await jsonBody(c);
  const map = photo_map && typeof photo_map === 'object' ? photo_map : {};
  if (!data || typeof data !== 'object') return c.json({ error: '无效的备份包：缺少 backup.json。' }, 400);
  const remap = (p) => {
    const hit = map[p.stored_name];
    return hit ? { ...p, stored_name: hit.stored_name, thumb_name: hit.thumb_name || null } : { ...p, thumb_name: null };
  };

  if (data.format === 'fbi-full-v2') {
    const oldKeys = photoKeys(await all(db, `SELECT stored_name, thumb_name FROM photos`));
    const session = await first(db, `SELECT * FROM sessions WHERE token_hash = ?`, c.get('sessionTokenHash'));
    const otherSessions = await all(db, `SELECT * FROM sessions WHERE token_hash != ? AND expires_at > ?`, session ? session.token_hash : '', nowISO());
    const tables = Object.keys(FULL_TABLES);
    const restoreStmts = [
      // 先删子表再删父表；sessions 随 users 级联删除
      ...[...tables].reverse().map((t) => stmt(db, `DELETE FROM ${t}`)),
      ...tables.flatMap((t) =>
        insertRowsStmts(db, t, FULL_TABLES[t], (Array.isArray(data[t]) ? data[t] : []).map(t === 'photos' ? remap : (r) => r))
      ),
    ];
    // 其他人的登录：恢复后该用户还在就保留
    jsonChunks(otherSessions.map((s) => [s.token_hash, s.user_id, s.expires_at, s.created_at])).forEach((chunk) =>
      restoreStmts.push(
        stmt(
          db,
          `INSERT OR IGNORE INTO sessions (token_hash, user_id, expires_at, created_at)
           SELECT json_extract(j.value, '$[0]'), u.id, json_extract(j.value, '$[2]'), json_extract(j.value, '$[3]')
           FROM json_each(?) j JOIN users u ON u.id = json_extract(j.value, '$[1]')`,
          chunk.json
        )
      )
    );
    // 当前站长会话：原用户还在就绑回原用户，否则绑到恢复后的第一个站长
    if (session) {
      restoreStmts.push(
        stmt(
          db,
          `INSERT OR REPLACE INTO sessions (token_hash, user_id, expires_at, created_at)
           SELECT ?1, COALESCE((SELECT id FROM users WHERE id = ?2),
                               (SELECT id FROM users WHERE is_admin = 1 ORDER BY id LIMIT 1),
                               (SELECT id FROM users ORDER BY id LIMIT 1)), ?3, ?4
           WHERE EXISTS (SELECT 1 FROM users)`,
          session.token_hash,
          session.user_id,
          session.expires_at,
          session.created_at
        )
      );
    }
    try {
      await db.batch(restoreStmts);
    } catch (e) {
      return c.json({ error: '恢复备份失败：' + e.message }, 400);
    }
    c.executionCtx.waitUntil(deleteOrphanBlobs(c.env, oldKeys));
    return c.json({
      ok: true,
      mode: 'full',
      users: (data.users || []).length,
      spaces: (data.spaces || []).length,
      imports: (data.imports || []).length,
      photos: Object.keys(map).length,
    });
  }

  if (data.format === 'fbi-space-v2') {
    const ts = nowISO();
    const imports = Array.isArray(data.imports) ? data.imports : [];
    const spaceId = await createSpace(db, {
      name: `${(data.space && data.space.name) || '导入空间'} (恢复)`,
      isPersonal: false,
      userId: me.id,
    });

    // 新记录先用临时 status 标记 "restore:<token>:<序号>"，同一个 batch 里的后续语句靠它找到新记录 id，最后改回 confirmed
    const marker = `restore:${crypto.randomUUID()}:`;
    const contactNames = new Map();
    (Array.isArray(data.contacts) ? data.contacts : []).forEach((ct) => {
      const n = String(ct.name || '').trim();
      if (n && !contactNames.has(n.toLowerCase())) contactNames.set(n.toLowerCase(), { name: n, alias: ct.alias || null });
    });
    const links = [];
    const tagLinks = [];
    const msgs = [];
    const photos = [];
    imports.forEach((imp, idx) => {
      (imp.contact_names || []).forEach((raw, k) => {
        const n = String(raw || '').trim();
        if (!n) return;
        if (!contactNames.has(n.toLowerCase())) contactNames.set(n.toLowerCase(), { name: n, alias: null });
        links.push({ idx, name: n, first: k === 0 ? 1 : 0 });
      });
      (imp.tag_names || []).forEach((raw) => {
        const n = String(raw || '').replace(/^#+/, '').trim();
        if (n) tagLinks.push({ idx, name: n });
      });
      (imp.messages || []).forEach((m, seq) => msgs.push({ idx, seq, ...m }));
      (imp.photos || []).forEach((p, seq) => photos.push({ idx, seq, ...remap(p) }));
    });
    // 恢复后日记都归站长；同一人物同一天有多人写的，合并成一篇并标出作者
    const diary = new Map();
    (Array.isArray(data.diary) ? data.diary : []).forEach((d) => {
      const name = String(d.contact_name || '').trim();
      if (!name || !d.entry_date || !d.content) return;
      if (!contactNames.has(name.toLowerCase())) contactNames.set(name.toLowerCase(), { name, alias: null });
      const key = `${name.toLowerCase()}|${d.entry_date}`;
      const text = d.author === me.username ? d.content : `${d.author_name || d.author || '成员'}：${d.content}`;
      const hit = diary.get(key);
      if (hit) hit.content += `\n\n${text}`;
      else diary.set(key, { contact_id: name, entry_date: d.entry_date, content: text, created_at: d.created_at || ts, updated_at: ts });
    });
    const tagNames = [...new Map(tagLinks.map((t) => [t.name.toLowerCase(), t.name])).values()];
    const byMarker = (alias) => `(SELECT id FROM imports WHERE status = '${marker}' || ${alias})`;

    const stmts = [
      ...insertRowsStmts(
        db,
        'imports',
        ['space_id', 'title', 'note', 'source', 'timezone', 'status', 'type', 'primary_sender', 'pinned', 'created_by', 'updated_by', 'created_at', 'updated_at'],
        imports.map((imp, idx) => ({
          space_id: spaceId,
          title: imp.title || '恢复记录',
          note: imp.note || null,
          source: imp.source || null,
          timezone: imp.timezone || 'local',
          status: marker + idx,
          type: imp.type || 'mixed',
          primary_sender: imp.primary_sender || null,
          pinned: imp.pinned ? 1 : 0,
          created_by: me.id,
          updated_by: me.id,
          created_at: imp.created_at || ts,
          updated_at: ts,
        }))
      ),
      ...insertRowsStmts(
        db,
        'contacts',
        ['space_id', 'name', 'alias', 'avatar_color', 'created_at'],
        [...contactNames.values()].map((ct) => ({ space_id: spaceId, ...ct, avatar_color: pickAvatarColor(ct.name), created_at: ts }))
      ),
      ...insertRowsStmts(db, 'tags', ['space_id', 'name', 'created_at'], tagNames.map((name) => ({ space_id: spaceId, name, created_at: ts }))),
      ...insertRowsStmts(
        db,
        'import_contacts',
        ['import_id', 'contact_id'],
        links.map((l) => ({ import_id: l.idx, contact_id: l.name })),
        {
          import_id: byMarker(`json_extract(value, '$[0]')`),
          contact_id: `(SELECT id FROM contacts WHERE space_id = ${spaceId} AND name = json_extract(value, '$[1]') COLLATE NOCASE)`,
        }
      ),
      ...insertRowsStmts(
        db,
        'import_tags',
        ['import_id', 'tag_id'],
        tagLinks.map((l) => ({ import_id: l.idx, tag_id: l.name })),
        {
          import_id: byMarker(`json_extract(value, '$[0]')`),
          tag_id: `(SELECT id FROM tags WHERE space_id = ${spaceId} AND name = json_extract(value, '$[1]') COLLATE NOCASE)`,
        }
      ),
      ...insertRowsStmts(
        db,
        'messages',
        ['import_id', 'seq', 'sent_at', 'sender', 'content', 'needs_review', 'confirmed', 'created_by'],
        msgs.map((m) => ({
          import_id: m.idx,
          seq: m.seq,
          sent_at: m.sent_at || null,
          sender: m.sender || null,
          content: String(m.content || ''),
          needs_review: m.needs_review ? 1 : 0,
        })),
        { import_id: byMarker(`json_extract(value, '$[0]')`), confirmed: '1', created_by: String(me.id) }
      ),
      ...insertRowsStmts(
        db,
        'photos',
        ['import_id', 'seq', 'filename', 'stored_name', 'thumb_name', 'mime_type', 'size', 'width', 'height', 'caption', 'ocr_text', 'ocr_status', 'created_at', 'uploaded_by'],
        photos.map((p) => ({
          import_id: p.idx,
          seq: p.seq,
          filename: p.filename || p.stored_name,
          stored_name: p.stored_name,
          thumb_name: p.thumb_name,
          mime_type: p.mime_type || null,
          size: p.size || null,
          width: p.width || null,
          height: p.height || null,
          caption: p.caption || null,
          ocr_text: p.ocr_text || null,
          ocr_status: p.ocr_text ? 'done' : 'pending',
          created_at: p.created_at || ts,
        })),
        { import_id: byMarker(`json_extract(value, '$[0]')`), uploaded_by: String(me.id) }
      ),
      ...insertRowsStmts(
        db,
        'diary_entries',
        ['contact_id', 'entry_date', 'content', 'created_at', 'updated_at', 'user_id'],
        [...diary.values()],
        {
          contact_id: `(SELECT id FROM contacts WHERE space_id = ${spaceId} AND name = json_extract(value, '$[0]') COLLATE NOCASE)`,
          user_id: String(me.id),
        }
      ),
      stmt(
        db,
        `UPDATE imports SET contact_id = (
           SELECT ic.contact_id FROM import_contacts ic JOIN contacts c ON c.id = ic.contact_id
           WHERE ic.import_id = imports.id ORDER BY c.id LIMIT 1)
         WHERE status LIKE ? || '%'`,
        marker
      ),
      stmt(db, `UPDATE imports SET status = 'confirmed' WHERE status LIKE ? || '%'`, marker),
    ];
    try {
      await db.batch(stmts);
    } catch (e) {
      await run(db, `DELETE FROM spaces WHERE id = ?`, spaceId);
      return c.json({ error: '恢复备份失败：' + e.message }, 400);
    }
    return c.json({ ok: true, mode: 'space', spaceId, imports: imports.length });
  }

  return c.json({ error: '不支持的备份文件格式版本。' }, 400);
});

// 一键清空某个空间的回收站
backup.post('/spaces/:id/trash/empty', requireAuth, async (c) => {
  const db = c.env.DB;
  const spaceId = Number(c.req.param('id'));
  if (!spaceId || !(await isSpaceMember(db, c.get('user').id, spaceId))) {
    return c.json({ error: '无权操作该空间回收站。' }, 403);
  }
  const doomed = await all(
    db,
    `SELECT p.stored_name, p.thumb_name FROM photos p JOIN imports i ON i.id = p.import_id
     WHERE i.space_id = ? AND (i.deleted_at IS NOT NULL OR p.deleted_at IS NOT NULL)`,
    spaceId
  );
  await db.batch([
    stmt(db, `DELETE FROM imports WHERE space_id = ? AND deleted_at IS NOT NULL`, spaceId),
    stmt(
      db,
      `DELETE FROM photos WHERE deleted_at IS NOT NULL AND import_id IN (SELECT id FROM imports WHERE space_id = ?)`,
      spaceId
    ),
    stmt(db, `DELETE FROM contacts WHERE space_id = ? AND deleted_at IS NOT NULL`, spaceId),
  ]);
  c.executionCtx.waitUntil(deleteOrphanBlobs(c.env, photoKeys(doomed)));
  return c.json({ ok: true });
});

export default backup;

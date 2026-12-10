// D1 查询工具、认证工具、空间/人物/标签等共享逻辑
//
// D1 免费版限制决定了这里的写法：
// - 每次请求最多约 50 条查询 → 不写 N+1 循环，批量写入用 json_each(?) 一条语句搞定
// - 每条语句最多 100 个绑定参数 → 列表一律用 JSON 数组传入，不拼 ?,?,?…
// - 没有交互式事务 → 需要原子性的地方用 db.batch()

import { deleteBlob } from './storage.js';

export const SESSION_COOKIE_NAME = 'fbi_token';
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 天

const AVATAR_COLORS = [
  '#b45309', '#0f766e', '#4f46e5', '#be123c',
  '#1d4ed8', '#7e22ce', '#15803d', '#c2410c',
  '#0369a1', '#a21caf',
];
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// ponytail: Workers 免费版每次请求只有 10ms CPU，PBKDF2 次数只能取得比 OWASP 建议低；
// 哈希串里记录了次数，换付费版后调高这个数，旧密码照样能验证。
const PBKDF2_ITERATIONS = 30000;

const enc = new TextEncoder();

export function nowISO() {
  return new Date().toISOString();
}

// ---------- D1 小工具 ----------

const clean = (params) => params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

export function stmt(db, sql, ...params) {
  return db.prepare(sql).bind(...clean(params));
}
export async function all(db, sql, ...params) {
  return (await stmt(db, sql, ...params).all()).results;
}
export function first(db, sql, ...params) {
  return stmt(db, sql, ...params).first();
}
export async function run(db, sql, ...params) {
  return (await stmt(db, sql, ...params).run()).meta;
}
export async function insertId(db, sql, ...params) {
  const meta = await run(db, sql, ...params);
  return Number(meta.last_row_id);
}

// 用法：`WHERE id IN ${IN}`，参数传 JSON.stringify(数组)
export const IN = '(SELECT value FROM json_each(?))';

// 把数组切成每块 JSON 不超过约 30 万字符（中文按 3 字节算也低于 D1 单个参数 2MB 上限），用于 json_each 批量写入
export function jsonChunks(rows, maxChars = 300000) {
  const chunks = [];
  let cur = [];
  let size = 2;
  for (const r of rows) {
    const len = JSON.stringify(r).length + 1;
    if (cur.length && size + len > maxChars) {
      chunks.push({ json: JSON.stringify(cur), count: cur.length });
      cur = [];
      size = 2;
    }
    cur.push(r);
    size += len;
  }
  if (cur.length) chunks.push({ json: JSON.stringify(cur), count: cur.length });
  return chunks;
}

// ---------- 认证工具（WebCrypto） ----------

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function randomHex(bytes) {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function pbkdf2(password, saltBytes, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations }, key, 256)
  );
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const derived = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2:${PBKDF2_ITERATIONS}:${toHex(salt)}:${toHex(derived)}`;
}

export async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1) return false;
  const actual = await pbkdf2(password || '', fromHex(parts[2]), iterations);
  return timingSafeEqual(actual, fromHex(parts[3]));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function timingSafeStringEqual(a, b) {
  return timingSafeEqual(enc.encode(String(a || '')), enc.encode(String(b || '')));
}

export function generateSessionToken() {
  return randomHex(32);
}

export async function hashToken(token) {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(String(token || ''))));
}

export function generateInviteCode(length = 6) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (let i = 0; i < length; i++) out += INVITE_ALPHABET[bytes[i] % INVITE_ALPHABET.length];
  return out;
}

export function pickAvatarColor(seed) {
  const s = String(seed || '');
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

export function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx < 0) return;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (!k) return;
    try {
      out[k] = decodeURIComponent(v);
    } catch (e) {
      out[k] = v;
    }
  });
  return out;
}

export function sessionCookie(token, url) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}`,
  ];
  if (new URL(url).protocol === 'https:') parts.push('Secure');
  return parts.join('; ');
}

export const CLEAR_SESSION_COOKIE = `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

// ---------- Hono 中间件 ----------

export async function attachUser(c, next) {
  c.set('user', null);
  c.set('sessionTokenHash', null);
  let token = parseCookies(c.req.header('cookie'))[SESSION_COOKIE_NAME] || '';
  const authz = c.req.header('authorization') || '';
  if (!token && authz.startsWith('Bearer ')) token = authz.slice(7).trim();
  if (token) {
    const th = await hashToken(token);
    const row = await first(
      c.env.DB,
      `SELECT s.expires_at, u.id, u.username, u.display_name, u.avatar_color, u.is_admin
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
      th
    );
    if (row && new Date(row.expires_at).getTime() > Date.now()) {
      c.set('user', {
        id: row.id,
        username: row.username,
        display_name: row.display_name,
        avatar_color: row.avatar_color,
        is_admin: Boolean(row.is_admin),
      });
      c.set('sessionTokenHash', th);
    }
  }
  await next();
}

export async function requireAuth(c, next) {
  if (!c.get('user')) return c.json({ error: '请先登录账号。', code: 'AUTH_REQUIRED' }, 401);
  await next();
}

export async function requireAdmin(c, next) {
  const user = c.get('user');
  if (!user) return c.json({ error: '请先登录账号。', code: 'AUTH_REQUIRED' }, 401);
  if (!user.is_admin) return c.json({ error: '此操作仅限站长执行。' }, 403);
  await next();
}

// 解析 JSON 请求体，空或格式错误时返回 {}
export async function jsonBody(c) {
  try {
    const b = await c.req.json();
    return b && typeof b === 'object' ? b : {};
  } catch (e) {
    return {};
  }
}

// ---------- 空间 ----------

export async function isSpaceMember(db, userId, spaceId) {
  if (!userId || !spaceId) return false;
  return Boolean(
    await first(db, `SELECT 1 AS ok FROM space_members WHERE space_id = ? AND user_id = ?`, Number(spaceId), Number(userId))
  );
}

export async function getUserSpaceIds(db, userId) {
  if (!userId) return [];
  return (await all(db, `SELECT space_id FROM space_members WHERE user_id = ? ORDER BY space_id ASC`, Number(userId))).map(
    (r) => r.space_id
  );
}

export async function getUserSpaces(db, userId) {
  if (!userId) return [];
  const [spaces, members] = await db.batch([
    stmt(
      db,
      `SELECT s.id, s.name, s.is_personal, s.created_by, s.created_at, sm.role,
              (SELECT COUNT(*) FROM imports i WHERE i.space_id = s.id AND i.deleted_at IS NULL) AS import_count,
              (SELECT COUNT(*) FROM contacts c WHERE c.space_id = s.id AND c.deleted_at IS NULL) AS contact_count,
              (SELECT COUNT(*) FROM photos p JOIN imports i2 ON i2.id = p.import_id
               WHERE i2.space_id = s.id AND i2.deleted_at IS NULL AND p.deleted_at IS NULL) AS photo_count
       FROM spaces s
       JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ?
       ORDER BY s.is_personal DESC, s.created_at ASC`,
      Number(userId)
    ),
    stmt(
      db,
      `SELECT sm.space_id, u.id, u.username, u.display_name, u.avatar_color, sm.role, sm.joined_at
       FROM space_members sm
       JOIN users u ON u.id = sm.user_id
       WHERE sm.space_id IN (SELECT space_id FROM space_members WHERE user_id = ?)
       ORDER BY sm.joined_at ASC`,
      Number(userId)
    ),
  ]);
  const bySpace = new Map();
  members.results.forEach(({ space_id, ...m }) => {
    if (!bySpace.has(space_id)) bySpace.set(space_id, []);
    bySpace.get(space_id).push(m);
  });
  return spaces.results.map((sp) => ({
    ...sp,
    is_personal: Boolean(sp.is_personal),
    members: bySpace.get(sp.id) || [],
  }));
}

export async function resolveAccessibleSpaceId(c, rawSpaceId) {
  const user = c.get('user');
  if (!user) return null;
  if (rawSpaceId) {
    const sid = Number(rawSpaceId);
    if (!Number.isFinite(sid) || !(await isSpaceMember(c.env.DB, user.id, sid))) return null;
    return sid;
  }
  // 默认回退到用户的个人私密库或第一个所属空间
  const row = await first(
    c.env.DB,
    `SELECT s.id FROM spaces s
     JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ?
     ORDER BY s.is_personal DESC, s.id ASC LIMIT 1`,
    user.id
  );
  return row ? row.id : null;
}

// 新建空间并把创建者设为 owner，返回空间 id
export async function createSpace(db, { name, isPersonal, userId }) {
  const ts = nowISO();
  const spaceId = await insertId(
    db,
    `INSERT INTO spaces (name, is_personal, created_by, created_at) VALUES (?, ?, ?, ?)`,
    name,
    isPersonal ? 1 : 0,
    userId,
    ts
  );
  await run(db, `INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`, spaceId, userId, ts);
  return spaceId;
}

// ---------- 人物与标签 ----------

function uniqueNames(names, stripHash = false) {
  const seen = new Set();
  const out = [];
  (Array.isArray(names) ? names : []).forEach((raw) => {
    let n = String(raw || '').trim();
    if (stripHash) n = n.replace(/^#+/, '').trim();
    const key = n.toLowerCase();
    if (n && !seen.has(key)) {
      seen.add(key);
      out.push(n);
    }
  });
  return out;
}

export async function findOrCreateContact(db, spaceId, name) {
  const trimmed = String(name || '').trim();
  if (!trimmed || !spaceId) return null;
  const sid = Number(spaceId);
  const existing = await first(db, `SELECT * FROM contacts WHERE space_id = ? AND name = ? COLLATE NOCASE`, sid, trimmed);
  if (existing) {
    if (existing.deleted_at) {
      await run(db, `UPDATE contacts SET deleted_at = NULL WHERE id = ?`, existing.id);
      existing.deleted_at = null;
    }
    return existing;
  }
  const id = await insertId(
    db,
    `INSERT INTO contacts (space_id, name, avatar_color, created_at) VALUES (?, ?, ?, ?)`,
    sid,
    trimmed,
    pickAvatarColor(trimmed),
    nowISO()
  );
  return first(db, `SELECT * FROM contacts WHERE id = ?`, id);
}

export async function findOrCreateTag(db, spaceId, rawName) {
  const trimmed = String(rawName || '').replace(/^#+/, '').trim();
  if (!trimmed || !spaceId) return null;
  const sid = Number(spaceId);
  const existing = await first(db, `SELECT * FROM tags WHERE space_id = ? AND name = ? COLLATE NOCASE`, sid, trimmed);
  if (existing) return existing;
  const id = await insertId(db, `INSERT INTO tags (space_id, name, created_at) VALUES (?, ?, ?)`, sid, trimmed, nowISO());
  return first(db, `SELECT * FROM tags WHERE id = ?`, id);
}

// 返回一组语句（放进 db.batch），把记录关联的人物同步为 contactNames：不存在的自动创建，已软删除的自动恢复
export function syncImportContactsStmts(db, importId, spaceId, contactNames) {
  const names = uniqueNames(contactNames);
  const namesJson = JSON.stringify(names);
  const rowsJson = JSON.stringify(names.map((n) => ({ n, c: pickAvatarColor(n) })));
  const sid = Number(spaceId);
  return [
    stmt(db, `UPDATE contacts SET deleted_at = NULL WHERE space_id = ? AND name COLLATE NOCASE IN ${IN}`, sid, namesJson),
    stmt(
      db,
      `INSERT INTO contacts (space_id, name, avatar_color, created_at)
       SELECT ?1, json_extract(j.value, '$.n'), json_extract(j.value, '$.c'), ?2 FROM json_each(?3) j
       WHERE NOT EXISTS (SELECT 1 FROM contacts c WHERE c.space_id = ?1 AND c.name = json_extract(j.value, '$.n') COLLATE NOCASE)`,
      sid,
      nowISO(),
      rowsJson
    ),
    stmt(db, `DELETE FROM import_contacts WHERE import_id = ?`, importId),
    stmt(
      db,
      `INSERT OR IGNORE INTO import_contacts (import_id, contact_id)
       SELECT ?, id FROM contacts WHERE space_id = ? AND name COLLATE NOCASE IN ${IN}`,
      importId,
      sid,
      namesJson
    ),
    stmt(
      db,
      `UPDATE imports SET contact_id = (SELECT id FROM contacts WHERE space_id = ? AND name = ? COLLATE NOCASE) WHERE id = ?`,
      sid,
      names[0] || null,
      importId
    ),
  ];
}

export function syncImportTagsStmts(db, importId, spaceId, tagNames) {
  const names = uniqueNames(tagNames, true);
  const namesJson = JSON.stringify(names);
  const sid = Number(spaceId);
  return [
    stmt(
      db,
      `INSERT INTO tags (space_id, name, created_at)
       SELECT ?1, j.value, ?2 FROM json_each(?3) j
       WHERE NOT EXISTS (SELECT 1 FROM tags t WHERE t.space_id = ?1 AND t.name = j.value COLLATE NOCASE)`,
      sid,
      nowISO(),
      namesJson
    ),
    stmt(db, `DELETE FROM import_tags WHERE import_id = ?`, importId),
    stmt(
      db,
      `INSERT OR IGNORE INTO import_tags (import_id, tag_id)
       SELECT ?, id FROM tags WHERE space_id = ? AND name COLLATE NOCASE IN ${IN}`,
      importId,
      sid,
      namesJson
    ),
  ];
}

// 批量插入消息：msgs 为 [{sent_at, sender, content, needs_review}]，seq 从 startSeq 开始
export function insertMessagesStmts(db, importId, msgs, startSeq, userId) {
  const rows = msgs.map((m) => ({
    t: m.sent_at || null,
    s: m.sender ? String(m.sender).trim() : null,
    c: String(m.content).trim(),
    r: m.needs_review ? 1 : 0,
  }));
  let offset = startSeq;
  return jsonChunks(rows).map((chunk) => {
    const s = stmt(
      db,
      `INSERT INTO messages (import_id, seq, sent_at, sender, content, confirmed, needs_review, created_by)
       SELECT ?1, ?2 + j.key, json_extract(j.value, '$.t'), json_extract(j.value, '$.s'), json_extract(j.value, '$.c'),
              1, json_extract(j.value, '$.r'), ?3
       FROM json_each(?4) j`,
      importId,
      offset,
      userId,
      chunk.json
    );
    offset += chunk.count;
    return s;
  });
}

// 批量插入照片行：photos 为 photos 表字段对象数组，seq 从 startSeq 开始
export function insertPhotosStmts(db, importId, photos, startSeq, userId, ts) {
  const rows = photos.map((p) => ({
    filename: p.filename,
    stored_name: p.stored_name,
    thumb_name: p.thumb_name || null,
    mime_type: p.mime_type || null,
    size: p.size || null,
    width: p.width || null,
    height: p.height || null,
    caption: p.caption || null,
    ocr_text: p.ocr_text || null,
    ocr_status: p.ocr_status || 'pending',
    created_at: p.created_at || ts,
  }));
  let offset = startSeq;
  return jsonChunks(rows).map((chunk) => {
    const s = stmt(
      db,
      `INSERT INTO photos (import_id, seq, filename, stored_name, thumb_name, mime_type, size, width, height,
                           caption, ocr_text, ocr_status, uploaded_by, created_at)
       SELECT ?1, ?2 + j.key,
              json_extract(j.value, '$.filename'), json_extract(j.value, '$.stored_name'), json_extract(j.value, '$.thumb_name'),
              json_extract(j.value, '$.mime_type'), json_extract(j.value, '$.size'), json_extract(j.value, '$.width'),
              json_extract(j.value, '$.height'), json_extract(j.value, '$.caption'), json_extract(j.value, '$.ocr_text'),
              json_extract(j.value, '$.ocr_status'), ?3, json_extract(j.value, '$.created_at')
       FROM json_each(?4) j`,
      importId,
      offset,
      userId,
      chunk.json
    );
    offset += chunk.count;
    return s;
  });
}

// ---------- 照片文件（KV）清理 ----------

// 从候选键里找出已经没有任何照片行引用的，从 KV 删除
export async function deleteOrphanBlobs(env, keys) {
  const candidates = [...new Set((keys || []).filter(Boolean))];
  if (!candidates.length) return;
  const orphans = await all(
    env.DB,
    `SELECT value AS k FROM json_each(?)
     WHERE value NOT IN (SELECT stored_name FROM photos)
       AND value NOT IN (SELECT thumb_name FROM photos WHERE thumb_name IS NOT NULL)`,
    JSON.stringify(candidates)
  );
  await Promise.all(orphans.map((r) => deleteBlob(env, r.k)));
}

export function photoKeys(rows) {
  return rows.flatMap((p) => [p.stored_name, p.thumb_name]);
}

// 清理超过 N 天的软删除记录与过期会话（每天由 Cron 触发）
export async function purgeExpiredTrash(env, days = 30) {
  const db = env.DB;
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const doomed = await all(
    db,
    `SELECT p.stored_name, p.thumb_name FROM photos p JOIN imports i ON i.id = p.import_id
     WHERE (i.deleted_at IS NOT NULL AND i.deleted_at <= ?1) OR (p.deleted_at IS NOT NULL AND p.deleted_at <= ?1)`,
    cutoff
  );
  await db.batch([
    stmt(db, `DELETE FROM sessions WHERE expires_at <= ?`, nowISO()),
    stmt(db, `DELETE FROM imports WHERE deleted_at IS NOT NULL AND deleted_at <= ?`, cutoff),
    stmt(db, `DELETE FROM photos WHERE deleted_at IS NOT NULL AND deleted_at <= ?`, cutoff),
    stmt(db, `DELETE FROM contacts WHERE deleted_at IS NOT NULL AND deleted_at <= ?`, cutoff),
  ]);
  await deleteOrphanBlobs(env, photoKeys(doomed));
}

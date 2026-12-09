const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { pickAvatarColor, parseCookies, hashToken, SESSION_COOKIE_NAME } = require('./auth-helpers');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const PHOTOS_DIR = path.join(DATA_DIR, 'photos');
const THUMBS_DIR = path.join(DATA_DIR, 'thumbs');
const TESS_DIR = path.join(DATA_DIR, 'tessdata');

[DATA_DIR, PHOTOS_DIR, THUMBS_DIR, TESS_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const db = new Database(path.join(DATA_DIR, 'liaohuiyi.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

function nowISO() {
  return new Date().toISOString();
}

function getCols(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

// 1. 用户、会话与多空间表
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  avatar_color TEXT NOT NULL DEFAULT '#92400e',
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  is_personal INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS space_members (
  space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at TEXT NOT NULL,
  PRIMARY KEY (space_id, user_id)
);

CREATE TABLE IF NOT EXISTS space_invites (
  code TEXT PRIMARY KEY,
  space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  expires_at TEXT,
  max_uses INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
`);

// 2. contacts 表与旧库全局 UNIQUE(name) 平滑迁移为 UNIQUE(space_id, name)
const existingContactsSql = db
  .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'contacts'`)
  .get();

if (!existingContactsSql) {
  db.exec(`
    CREATE TABLE contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id INTEGER REFERENCES spaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      alias TEXT,
      avatar_color TEXT,
      created_at TEXT NOT NULL,
      deleted_at TEXT,
      UNIQUE(space_id, name)
    );
  `);
} else {
  const cCols = getCols('contacts');
  const needsRebuild = !cCols.includes('space_id') || !/UNIQUE\s*\(\s*space_id\s*,\s*name\s*\)/i.test(existingContactsSql.sql || '');
  if (needsRebuild) {
    const hasDeletedAt = cCols.includes('deleted_at');
    const hasAlias = cCols.includes('alias');
    const hasColor = cCols.includes('avatar_color');
    const hasSpaceId = cCols.includes('space_id');
    db.pragma('foreign_keys = OFF');
    const migrateTx = db.transaction(() => {
      db.exec(`
        CREATE TABLE contacts_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          space_id INTEGER REFERENCES spaces(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          alias TEXT,
          avatar_color TEXT,
          created_at TEXT NOT NULL,
          deleted_at TEXT,
          UNIQUE(space_id, name)
        );
      `);
      const oldRows = db.prepare(`SELECT * FROM contacts`).all();
      const ins = db.prepare(`
        INSERT INTO contacts_v2 (id, space_id, name, alias, avatar_color, created_at, deleted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      oldRows.forEach((r) => {
        ins.run(
          r.id,
          hasSpaceId ? r.space_id : null,
          r.name,
          hasAlias ? r.alias : null,
          (hasColor && r.avatar_color) || pickAvatarColor(r.name),
          r.created_at || nowISO(),
          hasDeletedAt ? r.deleted_at : null
        );
      });
      db.exec(`DROP TABLE contacts; ALTER TABLE contacts_v2 RENAME TO contacts;`);
    });
    migrateTx();
    db.pragma('foreign_keys = ON');
  } else {
    if (!cCols.includes('alias')) db.exec(`ALTER TABLE contacts ADD COLUMN alias TEXT`);
    if (!cCols.includes('avatar_color')) db.exec(`ALTER TABLE contacts ADD COLUMN avatar_color TEXT`);
    if (!cCols.includes('deleted_at')) db.exec(`ALTER TABLE contacts ADD COLUMN deleted_at TEXT`);
  }
}

// 3. 业务核心表（imports, tags, messages, photos 及多对多关联表）
db.exec(`
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(space_id, name)
);

CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id INTEGER REFERENCES spaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  note TEXT,
  source TEXT,
  timezone TEXT DEFAULT 'local',
  status TEXT NOT NULL DEFAULT 'confirmed',
  type TEXT NOT NULL DEFAULT 'mixed',
  contact_id INTEGER REFERENCES contacts(id),
  primary_sender TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS import_contacts (
  import_id INTEGER NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  PRIMARY KEY (import_id, contact_id)
);

CREATE TABLE IF NOT EXISTS import_tags (
  import_id INTEGER NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (import_id, tag_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id INTEGER NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  sent_at TEXT,
  sender TEXT,
  content TEXT NOT NULL,
  confirmed INTEGER NOT NULL DEFAULT 0,
  needs_review INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id INTEGER NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  filename TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  thumb_name TEXT,
  mime_type TEXT,
  size INTEGER,
  width INTEGER,
  height INTEGER,
  caption TEXT,
  ocr_text TEXT,
  ocr_status TEXT NOT NULL DEFAULT 'pending',
  uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
`);

// 幂等补列（兼容旧版 imports / messages / photos）
const importCols = getCols('imports');
const importMigrations = [
  ['space_id', `ALTER TABLE imports ADD COLUMN space_id INTEGER REFERENCES spaces(id) ON DELETE CASCADE`],
  ['note', `ALTER TABLE imports ADD COLUMN note TEXT`],
  ['contact_id', `ALTER TABLE imports ADD COLUMN contact_id INTEGER REFERENCES contacts(id)`],
  ['type', `ALTER TABLE imports ADD COLUMN type TEXT NOT NULL DEFAULT 'text'`],
  ['primary_sender', `ALTER TABLE imports ADD COLUMN primary_sender TEXT`],
  ['pinned', `ALTER TABLE imports ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`],
  ['created_by', `ALTER TABLE imports ADD COLUMN created_by INTEGER REFERENCES users(id) ON DELETE SET NULL`],
  ['updated_by', `ALTER TABLE imports ADD COLUMN updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL`],
  ['updated_at', `ALTER TABLE imports ADD COLUMN updated_at TEXT`],
];
importMigrations.forEach(([col, sql]) => {
  if (!importCols.includes(col)) db.exec(sql);
});

const messageCols = getCols('messages');
if (!messageCols.includes('created_by')) {
  db.exec(`ALTER TABLE messages ADD COLUMN created_by INTEGER REFERENCES users(id) ON DELETE SET NULL`);
}

const photoCols = getCols('photos');
const photoMigrations = [
  ['thumb_name', `ALTER TABLE photos ADD COLUMN thumb_name TEXT`],
  ['width', `ALTER TABLE photos ADD COLUMN width INTEGER`],
  ['height', `ALTER TABLE photos ADD COLUMN height INTEGER`],
  ['caption', `ALTER TABLE photos ADD COLUMN caption TEXT`],
  ['ocr_text', `ALTER TABLE photos ADD COLUMN ocr_text TEXT`],
  ['ocr_status', `ALTER TABLE photos ADD COLUMN ocr_status TEXT NOT NULL DEFAULT 'pending'`],
  ['uploaded_by', `ALTER TABLE photos ADD COLUMN uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL`],
];
photoMigrations.forEach(([col, sql]) => {
  if (!photoCols.includes(col)) db.exec(sql);
});

// 将旧版单 contact_id 自动同步进多对多 import_contacts
db.exec(`
  INSERT OR IGNORE INTO import_contacts (import_id, contact_id)
  SELECT id, contact_id FROM imports WHERE contact_id IS NOT NULL;
`);

// 索引
db.exec(`
CREATE INDEX IF NOT EXISTS idx_imports_space ON imports(space_id, deleted_at, pinned DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_contacts_space ON contacts(space_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_tags_space ON tags(space_id);
CREATE INDEX IF NOT EXISTS idx_import_contacts_contact ON import_contacts(contact_id);
CREATE INDEX IF NOT EXISTS idx_import_tags_tag ON import_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_messages_import ON messages(import_id);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender);
CREATE INDEX IF NOT EXISTS idx_messages_sent_at ON messages(sent_at);
CREATE INDEX IF NOT EXISTS idx_photos_import ON photos(import_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_photos_stored ON photos(stored_name);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
`);

function ensureMessagesFtsTriggers() {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS messages_trigram_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_trigram_fts(rowid, content, sender) VALUES (new.id, new.content, new.sender);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_trigram_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_trigram_fts(messages_trigram_fts, rowid, content, sender) VALUES('delete', old.id, old.content, old.sender);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_trigram_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_trigram_fts(messages_trigram_fts, rowid, content, sender) VALUES('delete', old.id, old.content, old.sender);
      INSERT INTO messages_trigram_fts(rowid, content, sender) VALUES (new.id, new.content, new.sender);
    END;
  `);
}

function dropMessagesFtsTriggers() {
  db.exec(`
    DROP TRIGGER IF EXISTS messages_trigram_ai;
    DROP TRIGGER IF EXISTS messages_trigram_ad;
    DROP TRIGGER IF EXISTS messages_trigram_au;
  `);
}

// FTS5 trigram 中文子串全文索引（3字及以上高速索引，1-2字由 search.js 走 LIKE 100% 召回）
let trigramFtsAvailable = true;
try {
  const existed = Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_trigram_fts'`).get()
  );
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_trigram_fts USING fts5(
      content, sender, content='messages', content_rowid='id', tokenize='trigram'
    );
  `);
  ensureMessagesFtsTriggers();
  // 首次在已有旧消息的库上建 trigram 虚拟表时必须执行 rebuild，否则外部内容表 COUNT(*) 会误读主表行数导致删旧消息报 FTS 损坏
  if (!existed) {
    db.exec(`INSERT INTO messages_trigram_fts(messages_trigram_fts) VALUES('rebuild')`);
  }
} catch (err) {
  trigramFtsAvailable = false;
  console.warn('[db] FTS5 trigram 不可用，检索将使用 LIKE 匹配：', err.message);
}

// ---------- 空间、人物、标签与认证辅助函数 ----------

function hasAnyUser() {
  const row = db.prepare(`SELECT id FROM users LIMIT 1`).get();
  return Boolean(row);
}

function createPersonalSpaceForUser(userId, displayName) {
  const ts = nowISO();
  const info = db
    .prepare(`INSERT INTO spaces (name, is_personal, created_by, created_at) VALUES (?, 1, ?, ?)`)
    .run('个人私密库', userId, ts);
  const spaceId = Number(info.lastInsertRowid);
  db.prepare(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`).run(
    spaceId,
    userId,
    ts
  );
  return spaceId;
}

function claimLegacyDataForAdmin(userId, personalSpaceId) {
  db.prepare(`UPDATE contacts SET space_id = ? WHERE space_id IS NULL`).run(personalSpaceId);
  db.prepare(`UPDATE imports SET space_id = ?, created_by = COALESCE(created_by, ?) WHERE space_id IS NULL`).run(
    personalSpaceId,
    userId
  );
  db.prepare(`UPDATE photos SET uploaded_by = COALESCE(uploaded_by, ?) WHERE uploaded_by IS NULL`).run(userId);
}

function isSpaceMember(userId, spaceId) {
  if (!userId || !spaceId) return false;
  const row = db
    .prepare(`SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?`)
    .get(Number(spaceId), Number(userId));
  return Boolean(row);
}

function getUserSpaceIds(userId) {
  if (!userId) return [];
  return db
    .prepare(`SELECT space_id FROM space_members WHERE user_id = ? ORDER BY space_id ASC`)
    .all(Number(userId))
    .map((r) => r.space_id);
}

function getUserSpaces(userId) {
  if (!userId) return [];
  const spaces = db
    .prepare(`
      SELECT s.id, s.name, s.is_personal, s.created_by, s.created_at, sm.role,
             (SELECT COUNT(*) FROM imports i WHERE i.space_id = s.id AND i.deleted_at IS NULL) AS import_count,
             (SELECT COUNT(*) FROM contacts c WHERE c.space_id = s.id AND c.deleted_at IS NULL) AS contact_count,
             (SELECT COUNT(*) FROM photos p JOIN imports i2 ON i2.id = p.import_id
              WHERE i2.space_id = s.id AND i2.deleted_at IS NULL AND p.deleted_at IS NULL) AS photo_count
      FROM spaces s
      JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ?
      ORDER BY s.is_personal DESC, s.created_at ASC
    `)
    .all(Number(userId));

  const membersStmt = db.prepare(`
    SELECT u.id, u.username, u.display_name, u.avatar_color, sm.role, sm.joined_at
    FROM space_members sm
    JOIN users u ON u.id = sm.user_id
    WHERE sm.space_id = ?
    ORDER BY sm.joined_at ASC
  `);

  return spaces.map((sp) => ({
    ...sp,
    is_personal: Boolean(sp.is_personal),
    members: membersStmt.all(sp.id),
  }));
}

function findOrCreateContact(spaceId, name) {
  const trimmed = String(name || '').trim();
  if (!trimmed || !spaceId) return null;
  const sid = Number(spaceId);
  const existing = db
    .prepare(`SELECT * FROM contacts WHERE space_id = ? AND name = ? COLLATE NOCASE`)
    .get(sid, trimmed);
  if (existing) {
    if (existing.deleted_at) {
      db.prepare(`UPDATE contacts SET deleted_at = NULL WHERE id = ?`).run(existing.id);
      existing.deleted_at = null;
    }
    return existing;
  }
  const color = pickAvatarColor(trimmed);
  const ts = nowISO();
  const info = db
    .prepare(`INSERT INTO contacts (space_id, name, avatar_color, created_at) VALUES (?, ?, ?, ?)`)
    .run(sid, trimmed, color, ts);
  return db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(info.lastInsertRowid);
}

function findOrCreateTag(spaceId, rawName) {
  const trimmed = String(rawName || '').replace(/^#+/, '').trim();
  if (!trimmed || !spaceId) return null;
  const sid = Number(spaceId);
  const existing = db
    .prepare(`SELECT * FROM tags WHERE space_id = ? AND name = ? COLLATE NOCASE`)
    .get(sid, trimmed);
  if (existing) return existing;
  const ts = nowISO();
  const info = db
    .prepare(`INSERT INTO tags (space_id, name, created_at) VALUES (?, ?, ?)`)
    .run(sid, trimmed, ts);
  return db.prepare(`SELECT * FROM tags WHERE id = ?`).get(info.lastInsertRowid);
}

function syncImportContacts(importId, spaceId, contactNames) {
  const names = Array.isArray(contactNames)
    ? contactNames.map((n) => String(n || '').trim()).filter(Boolean)
    : [];
  const contacts = [];
  const seen = new Set();
  names.forEach((n) => {
    const c = findOrCreateContact(spaceId, n);
    if (c && !seen.has(c.id)) {
      seen.add(c.id);
      contacts.push(c);
    }
  });
  db.prepare(`DELETE FROM import_contacts WHERE import_id = ?`).run(importId);
  const ins = db.prepare(`INSERT OR IGNORE INTO import_contacts (import_id, contact_id) VALUES (?, ?)`);
  contacts.forEach((c) => ins.run(importId, c.id));
  db.prepare(`UPDATE imports SET contact_id = ? WHERE id = ?`).run(contacts[0] ? contacts[0].id : null, importId);
  return contacts;
}

function syncImportTags(importId, spaceId, tagNames) {
  const names = Array.isArray(tagNames)
    ? tagNames.map((n) => String(n || '').replace(/^#+/, '').trim()).filter(Boolean)
    : [];
  const tags = [];
  const seen = new Set();
  names.forEach((n) => {
    const t = findOrCreateTag(spaceId, n);
    if (t && !seen.has(t.id)) {
      seen.add(t.id);
      tags.push(t);
    }
  });
  db.prepare(`DELETE FROM import_tags WHERE import_id = ?`).run(importId);
  const ins = db.prepare(`INSERT OR IGNORE INTO import_tags (import_id, tag_id) VALUES (?, ?)`);
  tags.forEach((t) => ins.run(importId, t.id));
  return tags;
}

// Express 认证中间件
function attachUser(req, res, next) {
  req.user = null;
  req.sessionTokenHash = null;
  const cookies = parseCookies(req.headers.cookie || '');
  let token = cookies[SESSION_COOKIE_NAME] || '';
  if (!token && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
    token = req.headers.authorization.slice(7).trim();
  }
  if (!token) return next();

  const th = hashToken(token);
  const row = db
    .prepare(`
      SELECT s.token_hash, s.expires_at, u.id, u.username, u.display_name, u.avatar_color, u.is_admin
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `)
    .get(th);

  if (!row) return next();
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(th);
    return next();
  }

  req.user = {
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    avatar_color: row.avatar_color,
    is_admin: Boolean(row.is_admin),
  };
  req.sessionTokenHash = th;
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: '请先登录账号。', code: 'AUTH_REQUIRED' });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: '请先登录账号。', code: 'AUTH_REQUIRED' });
  }
  if (!req.user.is_admin) {
    return res.status(403).json({ error: '此操作仅限站长执行。' });
  }
  next();
}

function resolveAccessibleSpaceId(req, rawSpaceId) {
  if (!req.user) return null;
  if (rawSpaceId) {
    const sid = Number(rawSpaceId);
    if (!Number.isFinite(sid) || !isSpaceMember(req.user.id, sid)) return null;
    return sid;
  }
  // 默认回退到用户的个人私密库或第一个所属空间
  const first = db
    .prepare(`
      SELECT s.id FROM spaces s
      JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ?
      ORDER BY s.is_personal DESC, s.id ASC LIMIT 1
    `)
    .get(req.user.id);
  return first ? first.id : null;
}

// 清理超过 N 天的软删除记录与过期会话
function purgeExpiredTrash(days = 30) {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).run(nowISO());

  const expiredImports = db
    .prepare(`SELECT id FROM imports WHERE deleted_at IS NOT NULL AND deleted_at <= ?`)
    .all(cutoff);
  expiredImports.forEach((imp) => {
    const photos = db.prepare(`SELECT stored_name, thumb_name FROM photos WHERE import_id = ?`).all(imp.id);
    db.prepare(`DELETE FROM imports WHERE id = ?`).run(imp.id);
    photos.forEach((p) => {
      if (p.stored_name) fs.unlink(path.join(PHOTOS_DIR, p.stored_name), () => {});
      if (p.thumb_name) fs.unlink(path.join(THUMBS_DIR, p.thumb_name), () => {});
    });
  });

  const expiredPhotos = db
    .prepare(`SELECT id, stored_name, thumb_name FROM photos WHERE deleted_at IS NOT NULL AND deleted_at <= ?`)
    .all(cutoff);
  expiredPhotos.forEach((p) => {
    db.prepare(`DELETE FROM photos WHERE id = ?`).run(p.id);
    if (p.stored_name) fs.unlink(path.join(PHOTOS_DIR, p.stored_name), () => {});
    if (p.thumb_name) fs.unlink(path.join(THUMBS_DIR, p.thumb_name), () => {});
  });

  const expiredContacts = db
    .prepare(`SELECT id FROM contacts WHERE deleted_at IS NOT NULL AND deleted_at <= ?`)
    .all(cutoff);
  expiredContacts.forEach((c) => {
    db.prepare(`UPDATE imports SET contact_id = NULL WHERE contact_id = ?`).run(c.id);
    db.prepare(`DELETE FROM contacts WHERE id = ?`).run(c.id);
  });
}

module.exports = {
  db,
  DATA_DIR,
  PHOTOS_DIR,
  THUMBS_DIR,
  TESS_DIR,
  trigramFtsAvailable,
  ensureMessagesFtsTriggers,
  dropMessagesFtsTriggers,
  nowISO,
  hasAnyUser,
  createPersonalSpaceForUser,
  claimLegacyDataForAdmin,
  isSpaceMember,
  getUserSpaceIds,
  getUserSpaces,
  findOrCreateContact,
  findOrCreateTag,
  syncImportContacts,
  syncImportTags,
  attachUser,
  requireAuth,
  requireAdmin,
  resolveAccessibleSpaceId,
  purgeExpiredTrash,
};

-- FTS5 trigram 中文子串全文索引（3 字及以上走索引，省 D1 每日读取行数额度；1-2 字由搜索接口走 LIKE）
CREATE VIRTUAL TABLE IF NOT EXISTS messages_trigram_fts USING fts5(
  content, sender, content='messages', content_rowid='id', tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_trigram_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_trigram_fts(rowid, content, sender) VALUES (new.id, new.content, new.sender);
END;

CREATE TRIGGER IF NOT EXISTS messages_trigram_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_trigram_fts(messages_trigram_fts, rowid, content, sender) VALUES ('delete', old.id, old.content, old.sender);
END;

CREATE TRIGGER IF NOT EXISTS messages_trigram_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_trigram_fts(messages_trigram_fts, rowid, content, sender) VALUES ('delete', old.id, old.content, old.sender);
  INSERT INTO messages_trigram_fts(rowid, content, sender) VALUES (new.id, new.content, new.sender);
END;

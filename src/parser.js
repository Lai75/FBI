// 统一聊天记录解析器（支持 UTF-8/GBK 编码自动识别、多行引号 CSV、微信 PC 块格式、行内时间格式、手机随手复制的“昵称：内容”格式）
// 输出: { messages: [{sent_at, sender, content, needs_review}], warnings: string[], formatDetected: string }

const TIME_ALIASES = ['time', 'datetime', 'date', '时间', '日期', '发送时间'];
const SENDER_ALIASES = ['sender', 'from', 'name', 'user', '人物', '发送人', '发送者', '昵称', '用户'];
const CONTENT_ALIASES = ['content', 'message', 'text', 'msg', '内容', '消息', '正文'];

const WECHAT_HEADER_RE = /^(.{1,50}?)\s+(\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)\s*$/;
const INLINE_RE = /^\[?(\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2})?)\]?\s*[-–—]?\s*(.+?)\s*[:：]\s*(.*)$/;
const LOOSE_DIALOGUE_RE = /^([^\s:：[\]]{1,24})\s*[:：]\s*(.+)$/;

function decodeTextBuffer(buffer) {
  if (!(buffer instanceof Uint8Array)) return String(buffer || '');
  // Strip UTF-8 BOM
  let buf = buffer;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    buf = buf.subarray(3);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (e) {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(buf);
    } catch (e2) {
      return new TextDecoder('utf-8').decode(buf);
    }
  }
}

function toISO(rawDate) {
  if (!rawDate) return null;
  const normalized = String(rawDate).replace(/\//g, '-').trim();
  // 补齐单数字月/日/时（如 2026-3-5 9:05 -> 2026-03-05T09:05）
  const m = normalized.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/
  );
  if (m) {
    const pad = (s) => String(s).padStart(2, '0');
    const y = m[1];
    const mo = pad(m[2]);
    const d = pad(m[3]);
    const hh = m[4] !== undefined ? pad(m[4]) : '00';
    const mm = m[5] !== undefined ? pad(m[5]) : '00';
    const ss = m[6] !== undefined ? pad(m[6]) : '00';
    const dt = new Date(`${y}-${mo}-${d}T${hh}:${mm}:${ss}`);
    if (!isNaN(dt.getTime())) return dt.toISOString();
  }
  const d = new Date(normalized.replace(' ', 'T'));
  if (isNaN(d.getTime())) return null;
  return d.toISOString();
}

// 支持跨行双引号单元格的完整 CSV 状态机解析器
function parseCSVRecords(text) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cur.trim());
      cur = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  row.push(cur.trim());
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}

function looksLikeCSVHeader(firstLine) {
  if (!firstLine || !firstLine.includes(',')) return false;
  const rows = parseCSVRecords(firstLine);
  if (!rows.length) return false;
  const cols = rows[0].map((c) => c.toLowerCase());
  return cols.some(
    (c) => TIME_ALIASES.includes(c) || SENDER_ALIASES.includes(c) || CONTENT_ALIASES.includes(c)
  );
}

function parseCSV(text) {
  const rows = parseCSVRecords(text);
  const warnings = [];
  const messages = [];
  if (rows.length === 0) return { messages, warnings, formatDetected: 'csv' };

  let startIdx = 0;
  let timeIdx = 0;
  let senderIdx = 1;
  let contentIdx = 2;
  const headerCols = rows[0].map((c) => c.toLowerCase());
  const hasHeader = headerCols.some(
    (c) => TIME_ALIASES.includes(c) || SENDER_ALIASES.includes(c) || CONTENT_ALIASES.includes(c)
  );
  if (hasHeader) {
    startIdx = 1;
    const ti = headerCols.findIndex((c) => TIME_ALIASES.includes(c));
    const si = headerCols.findIndex((c) => SENDER_ALIASES.includes(c));
    const ci = headerCols.findIndex((c) => CONTENT_ALIASES.includes(c));
    if (ti >= 0) timeIdx = ti;
    if (si >= 0) senderIdx = si;
    if (ci >= 0) contentIdx = ci;
    else warnings.push('CSV 表头未找到“内容”列，已按第三列作为正文处理');
  } else {
    warnings.push('CSV 未检测到表头，默认按 时间,发送人,内容 三列顺序解析');
  }

  for (let i = startIdx; i < rows.length; i++) {
    const cols = rows[i];
    const rawTime = timeIdx >= 0 ? cols[timeIdx] || '' : '';
    const sender = senderIdx >= 0 ? (cols[senderIdx] || '').trim() || null : null;
    const content = (
      cols[contentIdx] !== undefined ? cols[contentIdx] : cols.join(',')
    ).trim();
    if (!content) continue;
    const iso = toISO(rawTime);
    const needsReview = !iso || !sender;
    if (needsReview) warnings.push(`第 ${i + 1} 条记录：时间或发送人未能识别，已标记为待确认`);
    messages.push({ sent_at: iso, sender, content, needs_review: needsReview ? 1 : 0 });
  }
  return { messages, warnings, formatDetected: 'csv' };
}

function parseWeChatBlocks(lines) {
  const messages = [];
  const warnings = [];
  let headerCount = 0;
  let i = 0;

  while (i < lines.length) {
    if (lines[i].trim() === '') {
      i++;
      continue;
    }

    const headerMatch = lines[i].trim().match(WECHAT_HEADER_RE);
    if (!headerMatch) {
      const strayLines = [];
      while (i < lines.length && lines[i].trim() !== '' && !WECHAT_HEADER_RE.test(lines[i].trim())) {
        strayLines.push(lines[i]);
        i++;
      }
      const content = strayLines.join('\n').trim();
      if (content) {
        messages.push({ sent_at: null, sender: null, content, needs_review: 1 });
        warnings.push('存在无法识别归属的内容，已标记为待确认');
      }
      continue;
    }

    headerCount++;
    const sender = headerMatch[1].trim();
    const iso = toISO(headerMatch[2]);
    i++;
    const contentLines = [];
    while (i < lines.length && lines[i].trim() !== '' && !WECHAT_HEADER_RE.test(lines[i].trim())) {
      contentLines.push(lines[i]);
      i++;
    }
    const content = contentLines.join('\n').trim();
    if (!content) continue;
    const needsReview = !iso;
    if (needsReview) warnings.push(`"${sender}" 的一条消息时间格式无法识别，已标记为待确认`);
    messages.push({ sent_at: iso, sender, content, needs_review: needsReview ? 1 : 0 });
  }

  return { messages, warnings, headerCount };
}

function parseGenericLines(lines) {
  const messages = [];
  const warnings = [];
  let inlineCount = 0;
  let looseCount = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line.trim()) continue;
    const trimmed = line.trim();

    const m = trimmed.match(INLINE_RE);
    if (m) {
      inlineCount++;
      const iso = toISO(m[1]);
      const sender = m[2].trim();
      const content = m[3].trim();
      if (!content) continue;
      const needsReview = !iso;
      messages.push({ sent_at: iso, sender, content, needs_review: needsReview ? 1 : 0 });
      if (needsReview) warnings.push(`第 ${idx + 1} 行：时间格式无法识别，已标记为待确认`);
      continue;
    }

    // 兼容手机直接复制出来的 “阿华：明天见” 无时间戳对话行
    const loose = trimmed.match(LOOSE_DIALOGUE_RE);
    if (loose && !/^https?$/i.test(loose[1])) {
      looseCount++;
      messages.push({
        sent_at: null,
        sender: loose[1].trim(),
        content: loose[2].trim(),
        needs_review: 0,
      });
      continue;
    }

    // 若紧跟上一条已识别发送者的消息且无冒号，视作多行消息续行或独立未归属行
    messages.push({ sent_at: null, sender: null, content: trimmed, needs_review: 1 });
    warnings.push(`第 ${idx + 1} 行：未包含发送人/时间，已原样保留`);
  }

  let formatDetected = 'fallback-raw';
  if (inlineCount > 0) formatDetected = 'inline';
  else if (looseCount > 0) formatDetected = 'dialogue';

  return { messages, warnings, formatDetected };
}

function parseChatText({ text, filename = '' }) {
  if (!text || !text.trim()) {
    return { messages: [], warnings: ['输入内容为空'], formatDetected: 'empty' };
  }

  const cleanText = text.replace(/^\uFEFF/, '');
  const firstLine = cleanText.split(/\r\n|\r|\n/).find((l) => l.trim().length > 0) || '';
  const isCSV = filename.toLowerCase().endsWith('.csv') || looksLikeCSVHeader(firstLine);
  if (isCSV) {
    return parseCSV(cleanText);
  }

  const lines = cleanText.split(/\r\n|\r|\n/);
  const blockResult = parseWeChatBlocks(lines);
  if (blockResult.headerCount >= 1) {
    return {
      messages: blockResult.messages,
      warnings: blockResult.warnings,
      formatDetected: 'wechat-block',
    };
  }

  return parseGenericLines(lines);
}

export { parseChatText, toISO, decodeTextBuffer };

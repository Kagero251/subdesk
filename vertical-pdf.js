// Minimal vertical-PDF prototype for the standalone Subdesk.
// Embeds the full TTF (no subsetting) as a Type0/CIDFontType2 font.
const MM = 72 / 25.4;

export function parseTtfCmap(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o) => dv.getUint16(o);
  const u32 = (o) => dv.getUint32(o);
  const numTables = u16(4);
  const tables = {};
  for (let i = 0; i < numTables; i++) {
    const o = 12 + i * 16;
    const tag = String.fromCharCode(bytes[o], bytes[o+1], bytes[o+2], bytes[o+3]);
    tables[tag] = { offset: u32(o + 8), length: u32(o + 12) };
  }
  const unitsPerEm = u16(tables.head.offset + 18);
  const numGlyphs = u16(tables.maxp.offset + 4);
  const numHmtx = u16(tables.hhea.offset + 34);
  const advances = new Uint16Array(numGlyphs);
  let last = 0;
  for (let g = 0; g < numGlyphs; g++) {
    if (g < numHmtx) last = u16(tables.hmtx.offset + g * 4);
    advances[g] = last;
  }
  // cmap: prefer format 12, fall back to format 4
  const cmapOff = tables.cmap.offset;
  const nSub = u16(cmapOff + 2);
  let sub = null, subFmt = 0;
  for (let i = 0; i < nSub; i++) {
    const off = cmapOff + u32(cmapOff + 4 + i * 8 + 4);
    const fmt = u16(off);
    if (fmt === 12) { sub = off; subFmt = 12; break; }
    if (fmt === 4 && !sub) { sub = off; subFmt = 4; }
  }
  const map = new Map();
  if (subFmt === 12) {
    const nGroups = u32(sub + 12);
    for (let i = 0; i < nGroups; i++) {
      const o = sub + 16 + i * 12;
      const start = u32(o), end = u32(o + 4), gid = u32(o + 8);
      for (let c = start; c <= end; c++) map.set(c, gid + (c - start));
    }
  } else if (subFmt === 4) {
    const segCount = u16(sub + 6) / 2;
    const endOff = sub + 14;
    const startOff = endOff + 2 * segCount + 2;
    const deltaOff = startOff + 2 * segCount;
    const rangeOff = deltaOff + 2 * segCount;
    for (let s = 0; s < segCount; s++) {
      const end = u16(endOff + s * 2), start = u16(startOff + s * 2);
      const delta = dv.getInt16(deltaOff + s * 2);
      const ro = u16(rangeOff + s * 2);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let gid;
        if (ro === 0) gid = (c + delta) & 0xffff;
        else {
          const giOff = rangeOff + s * 2 + ro + (c - start) * 2;
          gid = u16(giOff);
          if (gid) gid = (gid + delta) & 0xffff;
        }
        if (gid) map.set(c, gid);
      }
    }
  }
  // glyph bounding boxes (for symbol placement)
  const locaFmt = dv.getInt16(tables.head.offset + 50);
  const loca = [];
  for (let g = 0; g <= numGlyphs; g++) {
    loca.push(locaFmt === 0 ? u16(tables.loca.offset + g * 2) * 2 : u32(tables.loca.offset + g * 4));
  }
  const bboxes = new Array(numGlyphs).fill(null);
  for (let g = 0; g < numGlyphs; g++) {
    if (loca[g] === loca[g + 1]) continue;
    const o = tables.glyf.offset + loca[g];
    bboxes[g] = { xMin: dv.getInt16(o + 2), yMin: dv.getInt16(o + 4), xMax: dv.getInt16(o + 6), yMax: dv.getInt16(o + 8) };
  }
  return { unitsPerEm, numGlyphs, advances, cmap: map, bboxes };
}


// Parse a PNG into its header and concatenated IDAT stream. The IDAT data is
// a zlib stream of filtered scanlines, which PDF can embed as-is with
// FlateDecode + PNG predictors, so opaque illustrations stay lossless.
export function parsePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 8 || sig.some((b, i) => bytes[i] !== b)) throw new Error('PNGファイルではありません');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8, ihdr = null, palette = null, trns = null;
  const idatParts = [];
  while (off + 8 <= bytes.length) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(bytes[off+4], bytes[off+5], bytes[off+6], bytes[off+7]);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      ihdr = { width: dv.getUint32(off + 8), height: dv.getUint32(off + 12),
        bitDepth: data[8], colorType: data[9], interlace: data[12] };
    } else if (type === 'PLTE') palette = new Uint8Array(data);
    else if (type === 'tRNS') trns = new Uint8Array(data);
    else if (type === 'IDAT') idatParts.push(new Uint8Array(data));
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (!ihdr || !idatParts.length) throw new Error('PNGの形式が不正です');
  const idat = new Uint8Array(idatParts.reduce((a, c) => a + c.length, 0));
  let pos = 0;
  for (const part of idatParts) { idat.set(part, pos); pos += part.length; }
  return { ...ihdr, palette, trns, idat };
}

const NO_START = new Set([...'、。．，！？」』）〕］｝・：；ーぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ']);
const ROTATE = new Set([...'「」『』（）〔〕［］｛｝ー─―…‥“”‘’']);
const PUNCT = new Set([...'、。．，']);
const SMALL = new Set([...'ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ']);
const UPRIGHT_SYMBOL = new Set([...'！？：；・']);
const DOWN_SYMBOL = new Set([...'？！「（『']);

export function parseMarkup(text) {
  // Returns tokens: {ch} | {ruby:{base:[ch], ruby:[ch]}} | {bouten:[ch]}
  const tokens = [];
  let i = 0;
  const chars = [...text];
  while (i < chars.length) {
    if ((chars[i] === '《' && chars[i+1] === '《') || (chars[i] === '<' && chars[i+1] === '<')) {
      const close = chars[i] === '《' ? '》' : '>';
      const end = chars.indexOf(close, i + 2);
      if (end > i && chars[end+1] === close) {
        tokens.push({ bouten: chars.slice(i + 2, end) });
        i = end + 2; continue;
      }
    }
    if (chars[i] === '｜' || chars[i] === '|') {
      const openIdx = [chars.indexOf('《', i + 1), chars.indexOf('<', i + 1)].filter((v) => v >= 0);
      const open = openIdx.length ? Math.min(...openIdx) : -1;
      const closeChar = open >= 0 && chars[open] === '<' ? '>' : '》';
      const close = open >= 0 ? chars.indexOf(closeChar, open + 1) : -1;
      if (open > i && close > open) {
        tokens.push({ ruby: { base: chars.slice(i + 1, open), ruby: chars.slice(open + 1, close) } });
        i = close + 1; continue;
      }
    }
    // bare kanji run + 《ruby》
    if (/[一-鿿々]/.test(chars[i])) {
      let j = i;
      while (j < chars.length && /[一-鿿々]/.test(chars[j])) j++;
      if (((chars[j] === '《' && chars[j+1] !== '《') || (chars[j] === '<' && chars[j+1] !== '<'))) {
        const close = chars.indexOf(chars[j] === '<' ? '>' : '》', j + 1);
        if (close > j) {
          tokens.push({ ruby: { base: chars.slice(i, j), ruby: chars.slice(j + 1, close) } });
          i = close + 1; continue;
        }
      }
    }
    tokens.push({ ch: chars[i] });
    i++;
  }
  return tokens;
}

function tokenCells(tok) {
  if (tok.ch !== undefined) return [{ ch: tok.ch }];
  if (tok.bouten) return tok.bouten.map((ch) => ({ ch, bouten: true }));
  return tok.ruby.base.map((ch, idx) => ({
    ch,
    ruby: idx === 0 ? tok.ruby.ruby : null,
    rubyBaseLen: tok.ruby.base.length,
  }));
}

export function layoutVertical(text, opts) {
  const { charsPerColumn = 40, columnsPerPage = 15, chapterTitle = '' } = opts;
  const pages = [];
  let page = [], column = [];
  if (chapterTitle) {
    const titleChars = [...chapterTitle];
    for (let i = 0; i < titleChars.length; i += 28) {
      page.push(titleChars.slice(i, i + 28).map((ch) => ({ ch, title: true })));
    }
    page.push([{ ch: null }]);
  }
  const flushColumn = () => { if (column.length) { page.push(column); column = []; } };
  const pushColumn = () => { flushColumn(); if (page.length >= columnsPerPage) { pages.push(page); page = []; } };
  const pushPage = () => { pushColumn(); if (page.length) { pages.push(page); page = []; } };
  for (const para of text.split('\n')) {
    const command = para.trim();
    if (command === '[[改ページ]]') {
      // End the current page here (a blank page if already at a page top);
      // following text starts a fresh page with the normal folio.
      flushColumn(); pages.push(page); page = []; continue;
    }
    const illus = command.match(/^\[\[挿絵:(.+)\]\]$/);
    if (illus) {
      flushColumn();
      if (page.length) { pages.push(page); page = []; }
      pages.push({ type: 'illustration', name: illus[1].trim() });
      continue;
    }
    if (command === '[[白紙]]') {
      // A completely blank page with a hidden folio, like an illustration.
      // splitPoint marks it as coming from this command, so PDF splitting
      // (when enabled) happens only here — not at the blank after the
      // notice page or at blank pages made with [[改ページ]].
      flushColumn();
      if (page.length) { pages.push(page); page = []; }
      pages.push({ type: 'blank', splitPoint: true });
      continue;
    }
    if (para === '') { pushColumn(); column.push({ ch: null }); pushColumn(); continue; }
    const cells = parseMarkup(para).flatMap(tokenCells);
    let idx = 0;
    while (idx < cells.length) {
      const cell = cells[idx];
      if (column.length >= charsPerColumn && (!NO_START.has(cell.ch) || column.length >= charsPerColumn + 2)) pushColumn();
      column.push(cell);
      idx++;
    }
    pushColumn();
  }
  pushPage();
  return pages;
}

// Split a page list at [[白紙]] command pages for multi-file PDF output.
// The blank pages themselves are dropped; each segment keeps the pageOffset
// it had in the unsplit sequence so folios (and odd/even sides) stay as the
// table of contents expects. Blank pages from other sources (the one after
// the notice page, or [[改ページ]] blanks, which are plain column pages)
// never split. Empty segments (blank at the very start/end, or consecutive
// blanks) are skipped.
export function splitPages(pages, enabled) {
  if (!enabled) return [{ pages, pageOffset: 0 }];
  const segments = [];
  let current = [], currentOffset = 0;
  pages.forEach((pageEntry, i) => {
    if (!Array.isArray(pageEntry) && pageEntry.type === 'blank' && pageEntry.splitPoint) {
      if (current.length) segments.push({ pages: current, pageOffset: currentOffset });
      current = [];
      currentOffset = i + 1;
      return;
    }
    current.push(pageEntry);
  });
  if (current.length) segments.push({ pages: current, pageOffset: currentOffset });
  return segments;
}

export function buildVerticalPdf({ fontBytes, font, pages, title = '縦書きPDFテスト', chapterTitle = '第一章', workTitle = 'テスト作品', deflate = null, fontStream = null, pageSize = 'A6', pageOffset = 0, pdfx = false, subsetFont = false, fontNameTag = false, usedGlyphsOut = null }) {
  const pageW = (pageSize === 'B6' ? 134 : 111) * MM, pageH = (pageSize === 'B6' ? 188 : 154) * MM;
  const trim = [3*MM, 3*MM, pageW - 3*MM, pageH - 3*MM];
  const bodySize = 9, advance = 9, pitch = 14;
  const topY = pageH - 16.8 * MM;
  const used = new Map(); // gid -> unicode
  const gidOf = (ch) => {
    const cp = ch.codePointAt(0);
    const gid = font.cmap.get(cp) ?? 0;
    if (!used.has(gid)) used.set(gid, cp);
    return gid;
  };
  const hex = (gid) => gid.toString(16).padStart(4, '0').toUpperCase();
  const glyphCmd = (ch, x, y, size, rotate = false) => {
    const gid = gidOf(ch);
    if (!rotate) return `BT /F1 ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm <${hex(gid)}> Tj ET`;
    // rotate 90deg clockwise around the glyph bbox centre, landing it on (x, y)
    const bb = font.bboxes[gid] || { xMin: 0, yMin: 0, xMax: font.unitsPerEm, yMax: font.unitsPerEm * 0.8 };
    const sc = size / font.unitsPerEm;
    const cx = (bb.xMin + bb.xMax) / 2, cy = (bb.yMin + bb.yMax) / 2;
    const e = x - cy * sc, f = y + cx * sc;
    return `BT /F1 ${size} Tf 0 -1 1 0 ${e.toFixed(2)} ${f.toFixed(2)} Tm <${hex(gid)}> Tj ET`;
  };
  // Illustration pages carry a prepared image (see export.js); assign each
  // unique image an XObject resource name, shared when reused.
  const imageResources = new Map(); // image object -> resource name
  for (const pageEntry of pages) {
    if (!Array.isArray(pageEntry) && pageEntry.type === 'illustration') {
      if (!pageEntry.image) throw new Error(`挿絵「${pageEntry.name || ''}」が見つかりません`);
      if (!imageResources.has(pageEntry.image)) imageResources.set(pageEntry.image, `Im${imageResources.size + 1}`);
    }
  }
  const contents = pages.map((pageEntry, pi) => {
    const page = Array.isArray(pageEntry) ? pageEntry : pageEntry.columns;
    const pageChapterTitle = Array.isArray(pageEntry) ? chapterTitle : (pageEntry.chapterTitle ?? chapterTitle);
    const cmds = pdfx ? ['0 0 0 1 k', '0 0 0 1 K'] : [];
    // pageOffset keeps folio numbers (and odd/even sides) continuous with
    // the unsplit sequence when this PDF is one part of a split output.
    const pageIndex = pi + pageOffset;
    const odd = pageIndex % 2 === 0;
    // Header in the top margin: baseline 12mm from the paper edge, fore-edge side.
    // Odd pages: fore-edge is left. Even pages: fore-edge is right.
    const headSize = 7.5;
    const headY = pageH - 12 * MM;
    const head = odd ? pageChapterTitle : workTitle;
    const folio = String(pageIndex + 1);
    const folioCenterX = odd ? 17 * MM : pageW - 17 * MM;
    const textWidth = (t, size) => [...t].reduce((a, ch) => a + (font.advances[font.cmap.get(ch.codePointAt(0)) ?? 0] / font.unitsPerEm) * size, 0);
    const drawHorizontal = (t, startX, y, size) => {
      let x = startX;
      for (const ch of t) {
        cmds.push(glyphCmd(ch, x, y, size));
        x += (font.advances[font.cmap.get(ch.codePointAt(0)) ?? 0] / font.unitsPerEm) * size;
      }
    };
    if (!Array.isArray(pageEntry) && pageEntry.type) {
      if (pageEntry.type === 'illustration') {
        const img = pageEntry.image;
        const scale = Math.min(pageW / img.width, pageH / img.height);
        const w = img.width * scale, h = img.height * scale;
        const x = (pageW - w) / 2, y = (pageH - h) / 2;
        cmds.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /${imageResources.get(img)} Do Q`);
      }
      // Hidden folio at the gutter-side lower corner.
      const hiddenX = odd ? pageW - 3 * MM - 0.7 * MM - textWidth(folio, 7) : 3 * MM + 0.7 * MM;
      drawHorizontal(folio, hiddenX, 3 * MM + 5 * MM, 7);
      if (pageEntry.type === 'notice' && pageEntry.text) {
        const lines = pageEntry.text.split('\n');
        const lineCells = lines.map((l) => parseMarkup(l).flatMap(tokenCells));
        const size = 9, adv = 9, linePitch = 14;
        const maxLen = Math.max(...lineCells.map((c) => c.length), 1);
        const scale = Math.min(1, (40 * adv) / (maxLen * adv), (15 * linePitch) / (lines.length * linePitch));
        const fs = size * scale, fa = adv * scale, fp = linePitch * scale;
        const blockW = (lines.length - 1) * fp;
        const startX = pageW / 2 + blockW / 2;
        lineCells.forEach((cells, li) => {
          const startY = pageH / 2 + (cells.length * fa) / 2;
          const colX = startX - li * fp;
          cells.forEach((cell, ri) => {
            const ch = cell.ch;
            if (!ch || ch === ' ' || ch === '　') return;
            cmds.push(glyphCmd(ch, colX - fs / 2, startY - ri * fa - fs * 0.82, fs));
            if (cell.bouten) cmds.push(glyphCmd('・', colX + fs * 0.55, startY - ri * fa - fs * 0.82, fs * 0.6));
            if (cell.ruby) {
              const rs = fs / 2, ra = fa / 2;
              const centerY = startY - ri * fa - (cell.rubyBaseLen * fa) / 2;
              const rubyStartY = centerY + (cell.ruby.length * ra) / 2;
              cell.ruby.forEach((rch, rj) => {
                cmds.push(glyphCmd(rch, colX + fs * 0.48, rubyStartY - rj * ra - rs * 0.82 - fs * 0.02, rs));
              });
            }
          });
        });
      }
      if (pageEntry.type === 'toc') {
        const left = 19 * MM, right = pageW - 19 * MM;
        const width = Math.min(right - left, 74 * MM);
        const x0 = left;
        const entries = pageEntry.entries || [];
        const wrapTitle = (title, size, maxWidth) => {
          const out = []; let cur = '';
          for (const ch of title) {
            if (cur && textWidth(cur + ch, size) > maxWidth) { out.push(cur); cur = ch; }
            else cur += ch;
          }
          if (cur) out.push(cur);
          return out.length ? out : [''];
        };
        const entryLines = entries.map((entry) => wrapTitle(entry.title, 10, width - textWidth(String(entry.page), 10) - 14));
        const totalLines = entryLines.reduce((a, l) => a + l.length, 0);
        const blockHeight = 22 + 18 + totalLines * 15 + 12;
        let y = Math.min(pageH - 24 * MM, 11 * MM + blockHeight);
        const rule = (yy) => cmds.push(`${x0.toFixed(2)} ${yy.toFixed(2)} m ${(x0 + width).toFixed(2)} ${yy.toFixed(2)} l 0.5 w S`);
        if (pageEntry.workTitle) { drawHorizontal(pageEntry.workTitle, x0, y + (pageEntry.workSubtitle ? 32 : 22), 15); }
        if (pageEntry.workSubtitle) { drawHorizontal(pageEntry.workSubtitle, x0, y + 21, 8); }
        rule(y + 14); y -= 4;
        drawHorizontal('目　次', x0, y, 13); y -= 18;
        entries.forEach((entry, ei) => {
          const size = 10;
          const pageText = String(entry.page);
          const lines = entryLines[ei];
          lines.forEach((title, li) => {
            drawHorizontal(title, x0, y, size);
            if (li === lines.length - 1) {
              const dotsStart = x0 + textWidth(title, size) + 4;
              const dotsEnd = x0 + width - textWidth(pageText, size) - 4;
              let dots = '';
              while (dotsStart + textWidth(dots + '…', size) < dotsEnd) dots += '…';
              if (dots) drawHorizontal(dots, dotsStart, y, size);
              drawHorizontal(pageText, x0 + width - textWidth(pageText, size), y, size);
            }
            y -= 15;
          });
        });
        rule(y + 6);
      }
      if (pageEntry.type === 'colophon') {
        const left = 16 * MM + 3 * MM, right = pageW - 16 * MM - 3 * MM;
        const width = right - left;
        const wrap = (text, size) => {
          const out = []; let cur = '';
          for (const ch of text) {
            if (cur && textWidth(cur + ch, size) > width) { out.push(cur); cur = ch; }
            else cur += ch;
          }
          if (cur) out.push(cur);
          return out.length ? out : [''];
        };
        const layout = (scale) => {
          const rows = [];
          for (const line of pageEntry.lines || []) {
            if (!line.text) { rows.push({ text: '', size: 10.5 * scale, gap: 6 * scale }); continue; }
            const size = (line.size || 10.5) * scale;
            const parts = wrap(line.text, size);
            parts.forEach((part, i) => rows.push({ text: part, size, gap: i === parts.length - 1 ? (line.gap || 13) * scale : size * 1.5 }));
          }
          return rows;
        };
        let scale = 1;
        let rows = layout(scale);
        const totalHeight = () => rows.reduce((a, r) => a + r.gap, 0);
        const maxAvailable = pageH - 30 * MM - 13 * MM;
        while (totalHeight() > maxAvailable && scale > 0.35) {
          scale -= 0.05;
          rows = layout(scale);
        }
        if (totalHeight() > maxAvailable) throw new Error('奥付けの項目が多すぎて1ページに収まりません。項目や自由文を減らしてください');
        let y = Math.min(pageH - 30 * MM, Math.max(54 * MM, 13 * MM + totalHeight() + 6));
        const rule = (yy) => cmds.push(`${left.toFixed(2)} ${yy.toFixed(2)} m ${right.toFixed(2)} ${yy.toFixed(2)} l 0.5 w S`);
        rule(y + 12); y -= 6;
        for (const row of rows) {
          if (row.text) drawHorizontal(row.text, left, y, row.size);
          y -= row.gap;
        }
        rule(y + 4);
      }
      return cmds.join('\n');
    }
    drawHorizontal(folio, folioCenterX - textWidth(folio, headSize) / 2, headY, headSize);
    if (head) {
      if (odd) drawHorizontal(head, folioCenterX + 6 * MM, headY, headSize);
      else drawHorizontal(head, folioCenterX - 6 * MM - textWidth(head, headSize), headY, headSize);
    }
    // Text block anchored so the fore-edge margin (16mm) is exact;
    // any pitch remainder falls on the gutter side.
    const cols = pageSize === 'B6' ? 20 : 15;
    const blockSpan = (cols - 1) * pitch;
    const firstColX = odd
      ? 16 * MM + bodySize / 2 + blockSpan
      : pageW - 16 * MM - bodySize / 2;
    page.forEach((column, ci) => {
      const x = firstColX - ci * pitch;
      column.forEach((cell, ri) => {
        if (!cell.ch) return;
        if (cell.title) {
          const titleSize = 12, titleAdvance = 12;
          const yTop = topY - 2 * advance - ri * titleAdvance;
          if (ROTATE.has(cell.ch) || /[A-Za-z0-9]/.test(cell.ch)) {
            cmds.push(glyphCmd(cell.ch, x + (cell.ch === '「' ? titleSize * 0.16 : 0), yTop - titleAdvance / 2 + titleSize * (cell.ch === '「' ? -0.14 : DOWN_SYMBOL.has(cell.ch) ? -0.02 : 0.06), titleSize, true));
          } else {
            let tdx = -titleSize / 2, tdy = -titleSize * 0.82;
            if (PUNCT.has(cell.ch)) { tdx += titleSize * 0.58; tdy += titleSize * 0.59; }
            if (UPRIGHT_SYMBOL.has(cell.ch)) tdy += titleSize * 0.06;
            if (DOWN_SYMBOL.has(cell.ch)) tdy -= titleSize * 0.08;
            if (SMALL.has(cell.ch)) { tdx += titleSize * 0.05; tdy += titleSize * 0.17; }
            cmds.push(glyphCmd(cell.ch, x + tdx, yTop + tdy, titleSize));
          }
          return;
        }
        const yTop = topY - ri * advance;
        let dx = -bodySize / 2, dy = -bodySize * 0.82;
        if (PUNCT.has(cell.ch)) { dx += bodySize * 0.58; dy += bodySize * 0.53 + bodySize * 0.06; }
        if (UPRIGHT_SYMBOL.has(cell.ch)) dy += bodySize * 0.06;
        if (DOWN_SYMBOL.has(cell.ch)) dy -= bodySize * 0.08;
        if (SMALL.has(cell.ch)) { dx += bodySize * 0.05; dy += bodySize * 0.17; }
        const rotate = ROTATE.has(cell.ch) || /[A-Za-z0-9]/.test(cell.ch);
        if (rotate) cmds.push(glyphCmd(cell.ch, x + (cell.ch === '「' ? bodySize * 0.16 : 0), yTop - advance / 2 + bodySize * (cell.ch === '「' ? -0.14 : DOWN_SYMBOL.has(cell.ch) ? -0.02 : 0.06), bodySize, true));
        else cmds.push(glyphCmd(cell.ch, x + dx, yTop + dy, bodySize));
        if (cell.bouten) {
          const ds = bodySize * 0.6, dsc = ds / font.unitsPerEm;
          const dbg = font.bboxes[gidOf('・')] || { xMin: 418, yMin: 295, xMax: 606, yMax: 483 };
          const dcx = (dbg.xMin + dbg.xMax) / 2 * dsc, dcy = (dbg.yMin + dbg.yMax) / 2 * dsc;
          cmds.push(glyphCmd('・', x + bodySize * 0.77 - dcx, yTop - advance / 2 - dcy, ds));
        }
        if (cell.ruby) {
          const rubySize = bodySize / 2, rubyAdvance = advance / 2;
          const baseLen = cell.rubyBaseLen;
          const rubyLen = cell.ruby.length;
          const centerY = yTop - (baseLen * advance) / 2;
          const startRubyY = centerY + (rubyLen * rubyAdvance) / 2;
          cell.ruby.forEach((rch, rj) => {
            if (ROTATE.has(rch) || /[A-Za-z0-9]/.test(rch)) {
              cmds.push(glyphCmd(rch, x + bodySize * 0.48 + rubySize / 2, startRubyY - rj * rubyAdvance - rubyAdvance / 2 + rubySize * 0.06, rubySize, true));
            } else {
              let rdx = bodySize * 0.48, rdy = -rubySize * 0.82 + bodySize * 0.06;
              if (PUNCT.has(rch)) { rdx += rubySize * 0.58; rdy += rubySize * 0.59; }
              if (SMALL.has(rch)) { rdx += rubySize * 0.05; rdy += rubySize * 0.17; }
              cmds.push(glyphCmd(rch, x + rdx, startRubyY - rj * rubyAdvance + rdy, rubySize));
            }
          });
        }
      });
    });
    return cmds.join('\n');
  });

  if (usedGlyphsOut) usedGlyphsOut.entries = [...used.entries()];
  const baseFont = (subsetFont || fontNameTag) ? 'SUBDSK+GenEiKoburiMin6-R' : 'GenEiKoburiMin6-R';
  if (subsetFont) {
    fontBytes = subsetFontBytes(fontBytes, used.entries());
    fontStream = null; // streamObj deflates when a deflate function is given
  }
  // Assemble PDF
  const enc = new TextEncoder();
  const objects = []; // {body: Uint8Array}
  const addObj = (body) => { objects.push(typeof body === 'string' ? enc.encode(body) : body); return objects.length; };
  const fontFileId = 3, descriptorId = 4, cidFontId = 5, type0Id = 6, toUnicodeId = 7;
  const pageIds = contents.map((_, i) => 8 + i * 2);
  const contentIds = contents.map((_, i) => 9 + i * 2);
  let nextObjId = 8 + contents.length * 2;
  const imageIds = new Map(); // image object -> {id, smaskId}
  for (const img of imageResources.keys()) {
    imageIds.set(img, { id: nextObjId++, smaskId: img.smask ? nextObjId++ : null });
  }
  const pagesId = 2, catalogId = 1;
  const iccId = pdfx ? nextObjId++ : null;
  const infoId = pdfx ? nextObjId++ : null;
  const wEntries = [...used.keys()].sort((a,b)=>a-b)
    .map((g) => `${g} [${Math.round((font.advances[g] / font.unitsPerEm) * 1000)}]`).join(' ');
  const toUni = ['/CIDInit /ProcSet findresource begin','12 dict begin','begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def','/CMapType 2 def',
    '1 begincodespacerange','<0000> <FFFF>','endcodespacerange',
    ...(() => {
      const entries = [...used.entries()].sort((a,b)=>a[0]-b[0]);
      const blocks = [];
      for (let i = 0; i < entries.length; i += 100) {
        const chunk = entries.slice(i, i + 100);
        blocks.push(`${chunk.length} beginbfchar`,
          ...chunk.map(([g,cp]) => `<${hex(g)}> <${Array.from({length: String.fromCodePoint(cp).length}, (_,i) => String.fromCodePoint(cp).charCodeAt(i).toString(16).padStart(4,'0')).join('').toUpperCase()}>`),
          'endbfchar');
      }
      return blocks;
    })(),
    'endcmap','CMapName currentdict /CMap defineresource pop','end','end'].join('\n');
  const streamObj = (dict, data) => {
    let filter = '';
    if (deflate) { const c = deflate(data); if (c.length < data.length) { data = c; filter = ' /Filter /FlateDecode'; } }
    const head = enc.encode(`<< ${dict}${filter} /Length ${data.length} >>\nstream\n`);
    const tail = enc.encode('\nendstream');
    const out = new Uint8Array(head.length + data.length + tail.length);
    out.set(head); out.set(data, head.length); out.set(tail, head.length + data.length);
    return out;
  };
  const bbox = [0, -200, 1000, 900];
  const objs = new Map();
  objs.set(catalogId, pdfx
    ? `<< /Type /Catalog /Pages ${pagesId} 0 R /OutputIntents [<< /Type /OutputIntent /S /GTS_PDFX /OutputConditionIdentifier (Custom) /RegistryName (http://www.color.org) /Info (Subdesk CMYK synthetic) /DestOutputProfile ${iccId} 0 R >>] >>`
    : `<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  if (pdfx) {
    const icc = cmykIccProfile();
    objs.set(iccId, streamObj(`/N 4 /Alternate /DeviceCMYK`, icc));
    const esc = (t) => String(t).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const date = `D:${now.getFullYear()}${pad(now.getMonth()+1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    objs.set(infoId, `<< /Title (${esc(workTitle || title)}) /Creator (Subdesk) /Producer (Subdesk) /Trapped /False /GTS_PDFXVersion (PDF/X-1:2001) /GTS_PDFXConformance (PDF/X-1a:2001) /CreationDate (${date}) /ModDate (${date}) >>`);
  }
  objs.set(pagesId, `<< /Type /Pages /Kids [${pageIds.map((id)=>`${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  if (fontStream) {
    const head = enc.encode(`<< /Length1 ${fontBytes.length} /Filter /FlateDecode /Length ${fontStream.length} >>\nstream\n`);
    const tail = enc.encode('\nendstream');
    const out = new Uint8Array(head.length + fontStream.length + tail.length);
    out.set(head); out.set(fontStream, head.length); out.set(tail, head.length + fontStream.length);
    objs.set(fontFileId, out);
  } else objs.set(fontFileId, streamObj(`/Length1 ${fontBytes.length}`, fontBytes));
  objs.set(descriptorId, `<< /Type /FontDescriptor /FontName /${baseFont} /Flags 4 /FontBBox [${bbox.join(' ')}] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 /FontFile2 ${fontFileId} 0 R >>`);
  objs.set(cidFontId, `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${baseFont} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptorId} 0 R /DW 1000 /W [${wEntries}] /CIDToGIDMap /Identity >>`);
  objs.set(type0Id, `<< /Type /Font /Subtype /Type0 /BaseFont /${baseFont} /Encoding /Identity-H /DescendantFonts [${cidFontId} 0 R] /ToUnicode ${toUnicodeId} 0 R >>`);
  objs.set(toUnicodeId, streamObj('', enc.encode(toUni)));
  const rawStreamObj = (dict, data, filter) => {
    const head = enc.encode(`<< ${dict}${filter ? ` /Filter /${filter}` : ''} /Length ${data.length} >>\nstream\n`);
    const tail = enc.encode('\nendstream');
    const out = new Uint8Array(head.length + data.length + tail.length);
    out.set(head); out.set(data, head.length); out.set(tail, head.length + data.length);
    return out;
  };
  for (const [img, ids] of imageIds) {
    const colorSpace = Array.isArray(img.colorSpace)
      ? `[/Indexed /DeviceRGB ${img.colorSpace[1].length / 3 - 1} <${[...img.colorSpace[1]].map((b) => b.toString(16).padStart(2, '0')).join('')}>]`
      : `/${img.colorSpace}`;
    objs.set(ids.id, rawStreamObj(
      `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace ${colorSpace} /BitsPerComponent ${img.bitsPerComponent}${img.decodeParms ? ` /DecodeParms ${img.decodeParms}` : ''}${ids.smaskId ? ` /SMask ${ids.smaskId} 0 R` : ''}`,
      img.stream, img.filter));
    if (ids.smaskId) {
      objs.set(ids.smaskId, rawStreamObj(
        `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceGray /BitsPerComponent ${img.smask.bitsPerComponent}`,
        img.smask.stream, img.smask.filter));
    }
  }
  contents.forEach((content, i) => {
    const pageEntry = pages[i];
    const xobject = (!Array.isArray(pageEntry) && pageEntry.type === 'illustration')
      ? ` /XObject << /${imageResources.get(pageEntry.image)} ${imageIds.get(pageEntry.image).id} 0 R >>` : '';
    objs.set(pageIds[i], `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] /TrimBox [${trim.map((v)=>v.toFixed(2)).join(' ')}] /BleedBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] /Resources << /Font << /F1 ${type0Id} 0 R >>${xobject} >> /Contents ${contentIds[i]} 0 R >>`);
    objs.set(contentIds[i], streamObj('', enc.encode(content)));
  });
  const maxId = Math.max(...objs.keys());
  const chunks = [enc.encode(pdfx ? '%PDF-1.3\n%\xE2\xE3\xCF\xD3\n' : '%PDF-1.7\n%\xE2\xE3\xCF\xD3\n')];
  let offset = chunks[0].length;
  const offsets = new Array(maxId + 1).fill(0);
  for (let id = 1; id <= maxId; id++) {
    const body = objs.get(id);
    const data = typeof body === 'string' ? enc.encode(body) : body;
    offsets[id] = offset;
    const head = enc.encode(`${id} 0 obj\n`);
    const tail = enc.encode('\nendobj\n');
    chunks.push(head, data, tail);
    offset += head.length + data.length + tail.length;
  }
  const xrefPos = offset;
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id++) xref += `${String(offsets[id]).padStart(10,'0')} 00000 n \n`;
  const fileId = pdfx ? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase() : null;
  xref += pdfx
    ? `trailer\n<< /Size ${maxId + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R /ID [<${fileId}><${fileId}>] >>\nstartxref\n${xrefPos}\n%%EOF\n`
    : `trailer\n<< /Size ${maxId + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(enc.encode(xref));
  const total = chunks.reduce((a,c)=>a+c.length,0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

// ---------- font subsetting (prototype) ----------
// Build a subset TTF keeping the original glyph IDs: glyphs that are not
// used become empty (zero-length in loca), used glyphs keep their exact
// outlines, and composite components are pulled in by closure. Keeping the
// GID space means the PDF content streams, /W widths and ToUnicode CMap do
// not change at all. Layout tables (GSUB/GPOS/BASE/GDEF) and vertical
// metrics are dropped because this PDF positions every glyph explicitly;
// cmap is rebuilt for the used characters only and post becomes format 3.
// usedEntries: iterable of [gid, unicodeCodePoint].
export function subsetFontBytes(fontBytes, usedEntries) {
  const dv = new DataView(fontBytes.buffer, fontBytes.byteOffset, fontBytes.byteLength);
  const u16 = (o) => dv.getUint16(o);
  const i16 = (o) => dv.getInt16(o);
  const u32 = (o) => dv.getUint32(o);
  const numTables = u16(4);
  const tables = {};
  for (let i = 0; i < numTables; i++) {
    const o = 12 + i * 16;
    const tag = String.fromCharCode(fontBytes[o], fontBytes[o+1], fontBytes[o+2], fontBytes[o+3]);
    tables[tag] = { offset: u32(o + 8), length: u32(o + 12) };
  }
  const numGlyphs = u16(tables.maxp.offset + 4);
  const locaFmt = i16(tables.head.offset + 50);
  const loca = [];
  for (let g = 0; g <= numGlyphs; g++) {
    loca.push(locaFmt === 0 ? u16(tables.loca.offset + g * 2) * 2 : u32(tables.loca.offset + g * 4));
  }
  const glyfOff = tables.glyf.offset;
  // Closure over composite glyph components.
  const keep = new Set([0]);
  const cpOf = new Map();
  for (const [gid, cp] of usedEntries) { keep.add(gid); if (!cpOf.has(gid)) cpOf.set(gid, cp); }
  const stack = [...keep];
  while (stack.length) {
    const gid = stack.pop();
    if (gid >= numGlyphs || loca[gid] === loca[gid + 1]) continue;
    const start = glyfOff + loca[gid];
    if (i16(start) >= 0) continue; // simple glyph
    let p = start + 10;
    for (;;) {
      const flags = u16(p), comp = u16(p + 2);
      p += 4 + ((flags & 0x0001) ? 4 : 2);
      if (flags & 0x0008) p += 2;
      else if (flags & 0x0040) p += 4;
      else if (flags & 0x0080) p += 8;
      if (!keep.has(comp)) { keep.add(comp); stack.push(comp); }
      if (!(flags & 0x0020)) break;
    }
  }
  // New glyf + loca (long format).
  const glyfParts = [];
  const newLoca = new Uint32Array(numGlyphs + 1);
  let glyfLen = 0;
  for (let g = 0; g < numGlyphs; g++) {
    newLoca[g] = glyfLen;
    if (!keep.has(g) || loca[g] === loca[g + 1]) continue;
    const data = fontBytes.subarray(glyfOff + loca[g], glyfOff + loca[g + 1]);
    const padded = new Uint8Array(Math.ceil(data.length / 4) * 4);
    padded.set(data);
    glyfParts.push(padded);
    glyfLen += padded.length;
  }
  newLoca[numGlyphs] = glyfLen;
  const glyf = new Uint8Array(glyfLen);
  { let p = 0; for (const part of glyfParts) { glyf.set(part, p); p += part.length; } }
  const locaBytes = new Uint8Array((numGlyphs + 1) * 4);
  { const d = new DataView(locaBytes.buffer); for (let g = 0; g <= numGlyphs; g++) d.setUint32(g * 4, newLoca[g]); }
  // cmap format 12 with one group per used character.
  const cmapEntries = [...cpOf.entries()].filter(([g]) => g !== 0)
    .map(([g, cp]) => [cp, g]).sort((a, b) => a[0] - b[0]);
  const cmapSubLen = 16 + cmapEntries.length * 12;
  const cmap = new Uint8Array(12 + cmapSubLen);
  { const d = new DataView(cmap.buffer);
    d.setUint16(0, 0); d.setUint16(2, 1); // version, numTables
    d.setUint16(4, 3); d.setUint16(6, 10); d.setUint32(8, 12); // (3,10) -> offset 12
    d.setUint16(12, 12); d.setUint16(14, 0); d.setUint32(16, cmapSubLen);
    d.setUint32(20, 0); d.setUint32(24, cmapEntries.length);
    cmapEntries.forEach(([cp, g], i) => {
      d.setUint32(28 + i * 12, cp); d.setUint32(32 + i * 12, cp); d.setUint32(36 + i * 12, g);
    }); }
  // post format 3.0 (no glyph names).
  const post = new Uint8Array(32);
  { const d = new DataView(post.buffer); d.setUint32(0, 0x00030000); }
  const copy = (tag) => new Uint8Array(fontBytes.subarray(tables[tag].offset, tables[tag].offset + tables[tag].length));
  const head = copy('head');
  { const d = new DataView(head.buffer);
    d.setUint32(8, 0); // checkSumAdjustment, filled in below
    d.setInt16(50, 1); } // indexToLocFormat = long
  const out = { head, hhea: copy('hhea'), maxp: copy('maxp'), 'OS/2': copy('OS/2'),
    hmtx: copy('hmtx'), cmap, glyf, loca: locaBytes, post, name: copy('name') };
  for (const tag of ['cvt ', 'fpgm', 'prep', 'gasp']) if (tables[tag]) out[tag] = copy(tag);
  // Assemble the sfnt.
  const tags = Object.keys(out).sort();
  const searchRange = 16 * 2 ** Math.floor(Math.log2(tags.length));
  const headerLen = 12 + tags.length * 16;
  let offset = headerLen;
  const records = tags.map((tag) => {
    const data = out[tag];
    const rec = { tag, data, offset };
    offset += Math.ceil(data.length / 4) * 4;
    return rec;
  });
  const font = new Uint8Array(offset);
  const fd = new DataView(font.buffer);
  fd.setUint32(0, 0x00010000);
  fd.setUint16(4, tags.length);
  fd.setUint16(6, searchRange);
  fd.setUint16(8, Math.floor(Math.log2(tags.length)));
  fd.setUint16(10, tags.length * 16 - searchRange);
  const checksum = (data) => {
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum = (sum + (((data[i] || 0) << 24) | ((data[i+1] || 0) << 16) | ((data[i+2] || 0) << 8) | (data[i+3] || 0))) >>> 0;
    }
    return sum >>> 0;
  };
  records.forEach((rec, i) => {
    const o = 12 + i * 16;
    for (let j = 0; j < 4; j++) font[o + j] = rec.tag.charCodeAt(j);
    fd.setUint32(o + 4, checksum(rec.data));
    fd.setUint32(o + 8, rec.offset);
    fd.setUint32(o + 12, rec.data.length);
    font.set(rec.data, rec.offset);
  });
  const headRec = records.find((r) => r.tag === 'head');
  fd.setUint32(headRec.offset + 8, (0xB1B0AFBA - checksum(font)) >>> 0);
  return font;
}

// ---------- synthetic CMYK ICC profile (prototype) ----------
// No real printing-condition profile (e.g. Japan Color) is available in
// this environment, so a minimal ICC v2 output profile is generated: an
// mft2 LUT built from the simple CMYK<->RGB formulas. It satisfies the
// structural PDF/X-1a requirement of an embedded DestOutputProfile, but it
// does NOT describe a real press condition; colours are approximate.
export function cmykIccProfile() {
  const enc = new TextEncoder();
  const s15 = (v) => Math.round(v * 65536);
  const rgbToLab = (r, g, b) => {
    const lin = (c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    const [R, G, B] = [lin(r), lin(g), lin(b)];
    // sRGB D65 -> XYZ, then Bradford-ish scale to D50 white.
    let X = (R * 0.4124 + G * 0.3576 + B * 0.1805) * (0.9642 / 0.9505);
    let Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
    let Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) * (0.8249 / 1.0890);
    const f = (t) => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
    const [fx, fy, fz] = [f(X / 0.9642), f(Y), f(Z / 0.8249)];
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  };
  const labEnc = ([L, a, b]) => [
    Math.max(0, Math.min(65535, Math.round(L * 65535 / 100))),
    Math.max(0, Math.min(65535, Math.round((a + 128) * 65535 / 255))),
    Math.max(0, Math.min(65535, Math.round((b + 128) * 65535 / 255))),
  ];
  const mft2 = (inCh, outCh, clut) => {
    const grid = 2, inEntries = 256, outEntries = 256;
    const size = 52 + inCh * inEntries * 2 + clut.length * 2 + outCh * outEntries * 2;
    const buf = new Uint8Array(size);
    const d = new DataView(buf.buffer);
    buf.set(enc.encode('mft2'), 0);
    buf[8] = inCh; buf[9] = outCh; buf[10] = grid;
    for (let i = 0; i < 3; i++) d.setInt32(12 + i * 12 + i * 4, s15(1));
    d.setUint16(48, inEntries); d.setUint16(50, outEntries);
    let p = 52;
    for (let c = 0; c < inCh; c++) for (let i = 0; i < inEntries; i++) { d.setUint16(p, i * 257); p += 2; }
    for (const v of clut) { d.setUint16(p, v); p += 2; }
    for (let c = 0; c < outCh; c++) for (let i = 0; i < outEntries; i++) { d.setUint16(p, i * 257); p += 2; }
    return buf;
  };
  // A2B0: CMYK corners -> Lab.
  const a2bClut = [];
  for (const c of [0, 1]) for (const m of [0, 1]) for (const y of [0, 1]) for (const k of [0, 1]) {
    a2bClut.push(...labEnc(rgbToLab((1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k))));
  }
  // B2A0: Lab corners -> CMYK (rough inverse via RGB).
  const b2aClut = [];
  for (const L of [0, 100]) for (const a of [-128, 127]) for (const b of [-128, 127]) {
    // Very rough: treat Lab corner as grey-ish; only structure matters here.
    const grey = L / 100;
    const k = 1 - grey;
    b2aClut.push(0, 0, 0, Math.round(k * 65535));
  }
  const descText = 'Subdesk CMYK (synthetic)';
  const desc = new Uint8Array(8 + 4 + descText.length + 1 + 4 + 4 + 4 + 67);
  { const d = new DataView(desc.buffer);
    desc.set(enc.encode('desc'), 0);
    d.setUint32(8, descText.length + 1);
    desc.set(enc.encode(descText), 12); }
  const cprtText = 'Generated by Subdesk (prototype)';
  const cprt = new Uint8Array(8 + cprtText.length + 1);
  cprt.set(enc.encode('text'), 0);
  cprt.set(enc.encode(cprtText), 8);
  const xyz = (x, y, z) => {
    const buf = new Uint8Array(20);
    const d = new DataView(buf.buffer);
    buf.set(enc.encode('XYZ '), 0);
    d.setInt32(8, s15(x)); d.setInt32(12, s15(y)); d.setInt32(16, s15(z));
    return buf;
  };
  const tags = [
    ['desc', desc], ['cprt', cprt],
    ['wtpt', xyz(0.9642, 1.0, 0.8249)], ['bkpt', xyz(0, 0, 0)],
    ['A2B0', mft2(4, 3, a2bClut)], ['B2A0', mft2(3, 4, b2aClut)],
  ];
  const headerLen = 128 + 4 + tags.length * 12;
  let offset = headerLen;
  const records = tags.map(([tag, data]) => {
    const rec = { tag, data, offset };
    offset += Math.ceil(data.length / 4) * 4;
    return rec;
  });
  const profile = new Uint8Array(offset);
  const d = new DataView(profile.buffer);
  d.setUint32(0, offset);
  profile.set(enc.encode('subd'), 4);
  d.setUint32(8, 0x02100000); // ICC v2.1
  profile.set(enc.encode('prtr'), 12);
  profile.set(enc.encode('CMYK'), 16);
  profile.set(enc.encode('Lab '), 20);
  const now = new Date();
  [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()]
    .forEach((v, i) => d.setUint16(24 + i * 2, v));
  profile.set(enc.encode('acsp'), 36);
  d.setInt32(68, s15(0.9642)); d.setInt32(72, s15(1.0)); d.setInt32(76, s15(0.8249));
  profile.set(enc.encode('subd'), 80);
  d.setUint32(128, tags.length);
  records.forEach((rec, i) => {
    const o = 132 + i * 12;
    profile.set(enc.encode(rec.tag), o);
    d.setUint32(o + 4, rec.offset);
    d.setUint32(o + 8, rec.data.length);
    profile.set(rec.data, rec.offset);
  });
  return profile;
}

// Vertical-PDF builder for the standalone Subdesk.
// Embeds the TTF (subset to the used glyphs) as a Type0/CIDFontType2 font.
const MM = 72 / 25.4;
const hex = (gid) => gid.toString(16).padStart(4, '0').toUpperCase();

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
// Fullwidth alphanumerics stand upright, one per cell, like kanji/kana;
// halfwidth alphanumerics lie sideways (rotated 90 degrees) as before.
const FULLWIDTH_ALNUM = /[Ａ-Ｚａ-ｚ０-９]/;
const HALFWIDTH_ALNUM = /[A-Za-z0-9]/;
const rotatesInVertical = (ch) =>
  !FULLWIDTH_ALNUM.test(ch) && (ROTATE.has(ch) || HALFWIDTH_ALNUM.test(ch));
// Halfwidth alphanumerics and the halfwidth space form sideways runs whose
// letter spacing follows the font's own advance widths (proportional, like
// ordinary Latin typesetting) instead of one fixed cell per character,
// plus a touch of extra tracking (0.02em per character, spaces included)
// so the run does not feel cramped. Cell widths are measured in whole
// cells (1 = one Japanese character, and the advance of a halfwidth run
// character is in em), so a run of Latin text takes more or fewer cells
// than its character count.
const HALFWIDTH_RUN = /[A-Za-z0-9 ]/;
const HALFWIDTH_TRACKING = 0.02; // em, added to each halfwidth run advance
const isHalfwidthRun = (ch) => HALFWIDTH_RUN.test(ch);
function cellWidth(ch, font) {
  if (!font || !isHalfwidthRun(ch)) return 1;
  const gid = font.cmap.get(ch.codePointAt(0));
  if (gid === undefined) return 0.55 + HALFWIDTH_TRACKING;
  return font.advances[gid] / font.unitsPerEm + HALFWIDTH_TRACKING;
}

function parseMarkup(text) {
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

function tokenCells(tok, font = null) {
  if (tok.ch !== undefined) return [{ ch: tok.ch, w: cellWidth(tok.ch, font) }];
  if (tok.bouten) return tok.bouten.map((ch) => ({ ch, bouten: true, w: cellWidth(ch, font) }));
  const rubyBaseWidth = tok.ruby.base.reduce((a, ch) => a + cellWidth(ch, font), 0);
  return tok.ruby.base.map((ch, idx) => ({
    ch,
    w: cellWidth(ch, font),
    ruby: idx === 0 ? tok.ruby.ruby : null,
    rubyBaseWidth,
  }));
}

export function layoutVertical(text, opts) {
  const { charsPerColumn = 40, columnsPerPage = 15, chapterTitle = '', font = null } = opts;
  const pages = [];
  let page = [], column = [], colWidth = 0;
  if (chapterTitle) {
    // Title columns hold 28 cells' worth of width; halfwidth runs take
    // their proportional width here too.
    let line = [], lineWidth = 0;
    for (const ch of chapterTitle) {
      const w = cellWidth(ch, font);
      if (line.length && lineWidth + w > 28) { page.push(line); line = []; lineWidth = 0; }
      line.push({ ch, title: true, w });
      lineWidth += w;
    }
    if (line.length) page.push(line);
    page.push([{ ch: null }]);
  }
  const flushColumn = () => { if (column.length) { page.push(column); column = []; colWidth = 0; } };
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
    if (para === '') { pushColumn(); column.push({ ch: null }); colWidth = 1; pushColumn(); continue; }
    const cells = parseMarkup(para).flatMap((tok) => tokenCells(tok, font));
    let idx = 0;
    while (idx < cells.length) {
      const cell = cells[idx];
      const w = cell.w ?? 1;
      // A halfwidth space that lands at the top of a wrapped column is
      // dropped, as in ordinary Latin typesetting (a space at the very
      // start of a paragraph is kept).
      if (cell.ch === ' ' && !column.length && idx > 0) { idx++; continue; }
      if (column.length && colWidth + w > charsPerColumn + 1e-9
          && !(NO_START.has(cell.ch) && colWidth < charsPerColumn + 2 - 1e-9)) {
        pushColumn();
        continue;
      }
      column.push(cell);
      colWidth += w;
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

// Lay out every page's content stream, recording which glyphs are drawn
// (gid -> unicode, in first-use order). With collectOnly, only that glyph
// recording happens: no content strings are formatted, so callers can
// learn the used glyphs without subsetting the font or assembling a PDF
// they would only throw away. Layout decisions (wrapping, dot leaders,
// overflow checks) are identical either way, so the collected set is
// exactly what a full build would use.
function buildPageContents({ font, pages, chapterTitle, workTitle, pageSize, pageOffset, pdfx, collectOnly = false }) {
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
  const glyphCmd = (ch, x, y, size, rotate = false) => {
    const gid = gidOf(ch);
    if (collectOnly) return '';
    if (!rotate) return `BT /F1 ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm <${hex(gid)}> Tj ET`;
    // rotate 90deg clockwise around the glyph bbox centre, landing it on (x, y)
    const bb = font.bboxes[gid] || { xMin: 0, yMin: 0, xMax: font.unitsPerEm, yMax: font.unitsPerEm * 0.8 };
    const sc = size / font.unitsPerEm;
    const cx = (bb.xMin + bb.xMax) / 2, cy = (bb.yMin + bb.yMax) / 2;
    const e = x - cy * sc, f = y + cx * sc;
    return `BT /F1 ${size} Tf 0 -1 1 0 ${e.toFixed(2)} ${f.toFixed(2)} Tm <${hex(gid)}> Tj ET`;
  };
  // Sideways halfwidth runs are placed like ordinary Latin text rotated
  // 90 degrees clockwise: a shared baseline, each glyph's origin spaced by
  // its own advance width. originY is where the glyph's advance starts
  // (the top of its slice of the column); the glyph extends downward.
  // The baseline sits 0.35em left of the column centre, so capitals are
  // centred much as the old bbox-centred placement had them, while
  // lowercase and descenders keep a true common baseline.
  const glyphCmdRun = (ch, baselineX, originY, size) => {
    const gid = gidOf(ch);
    if (collectOnly || ch === ' ') return '';
    return `BT /F1 ${size} Tf 0 -1 1 0 ${baselineX.toFixed(2)} ${originY.toFixed(2)} Tm <${hex(gid)}> Tj ET`;
  };
  // Ruby text beside a base whose total width is rubyBaseWidth cells.
  // centreX is the centre of the ruby column; halfwidth run characters in
  // the ruby advance proportionally, everything else one ruby cell each.
  const drawRuby = (cmds, ruby, centreX, centreY, rubySize, rubyAdvance, uprightDy, adjust) => {
    const widths = ruby.map((rch) => cellWidth(rch, font));
    const total = widths.reduce((a, w) => a + w, 0) * rubyAdvance;
    let cum = 0;
    const startY = centreY + total / 2;
    ruby.forEach((rch, rj) => {
      if (isHalfwidthRun(rch)) {
        cmds.push(glyphCmdRun(rch, centreX - rubySize * 0.35, startY - cum, rubySize));
      } else if (rotatesInVertical(rch)) {
        cmds.push(glyphCmd(rch, centreX, startY - cum - rubyAdvance / 2 + rubySize * 0.06, rubySize, true));
      } else {
        let rdx = -rubySize / 2, rdy = uprightDy;
        if (adjust && PUNCT.has(rch)) { rdx += rubySize * 0.58; rdy += rubySize * 0.59; }
        if (adjust && SMALL.has(rch)) { rdx += rubySize * 0.05; rdy += rubySize * 0.17; }
        cmds.push(glyphCmd(rch, centreX + rdx, startY - cum + rdy, rubySize));
      }
      cum += widths[rj] * rubyAdvance;
    });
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
    const cmds = !collectOnly && pdfx ? ['0 0 0 1 k', '0 0 0 1 K'] : [];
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
        if (!collectOnly) cmds.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /${imageResources.get(img)} Do Q`);
      }
      // Hidden folio at the gutter-side lower corner.
      const hiddenX = odd ? pageW - 3 * MM - 0.7 * MM - textWidth(folio, 7) : 3 * MM + 0.7 * MM;
      drawHorizontal(folio, hiddenX, 3 * MM + 5 * MM, 7);
      if (pageEntry.type === 'notice' && pageEntry.text) {
        const lines = pageEntry.text.split('\n');
        const lineCells = lines.map((l) => parseMarkup(l).flatMap((tok) => tokenCells(tok, font)));
        const lineWidths = lineCells.map((cells) => cells.reduce((a, c) => a + (c.w ?? 1), 0));
        const size = 9, adv = 9, linePitch = 14;
        const maxLen = Math.max(...lineWidths, 1);
        const scale = Math.min(1, (40 * adv) / (maxLen * adv), (15 * linePitch) / (lines.length * linePitch));
        const fs = size * scale, fa = adv * scale, fp = linePitch * scale;
        const blockW = (lines.length - 1) * fp;
        const startX = pageW / 2 + blockW / 2;
        lineCells.forEach((cells, li) => {
          const startY = pageH / 2 + (lineWidths[li] * fa) / 2;
          const colX = startX - li * fp;
          let yOff = 0;
          cells.forEach((cell) => {
            const w = cell.w ?? 1;
            const cellTop = startY - yOff * fa;
            yOff += w;
            const ch = cell.ch;
            if (!ch || ch === '　') return;
            // Same orientation and spacing rules as the body: fullwidth
            // alphanumerics upright, halfwidth runs sideways with
            // proportional letter spacing, ROTATE symbols sideways.
            if (isHalfwidthRun(ch)) {
              cmds.push(glyphCmdRun(ch, colX - fs * 0.35, cellTop, fs));
            } else if (rotatesInVertical(ch)) {
              cmds.push(glyphCmd(ch, colX + (ch === '「' ? fs * 0.16 : 0),
                cellTop - fa / 2 + fs * (ch === '「' ? -0.14 : DOWN_SYMBOL.has(ch) ? -0.02 : 0.06), fs, true));
            } else {
              cmds.push(glyphCmd(ch, colX - fs / 2, cellTop - fs * 0.82, fs));
            }
            if (cell.bouten) cmds.push(glyphCmd('・', colX + fs * 0.55, cellTop - (w * fa) / 2 - fs * 0.32, fs * 0.6));
            if (cell.ruby) {
              const rs = fs / 2, ra = fa / 2;
              const centreY = cellTop - ((cell.rubyBaseWidth ?? 1) * fa) / 2;
              drawRuby(cmds, cell.ruby, colX + fs * 0.48 + rs / 2, centreY, rs, ra, -rs * 0.82 - fs * 0.02, false);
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
        const rule = collectOnly ? () => {} : (yy) => cmds.push(`${x0.toFixed(2)} ${yy.toFixed(2)} m ${(x0 + width).toFixed(2)} ${yy.toFixed(2)} l 0.5 w S`);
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
        const rule = collectOnly ? () => {} : (yy) => cmds.push(`${left.toFixed(2)} ${yy.toFixed(2)} m ${right.toFixed(2)} ${yy.toFixed(2)} l 0.5 w S`);
        rule(y + 12); y -= 6;
        for (const row of rows) {
          if (row.text) drawHorizontal(row.text, left, y, row.size);
          y -= row.gap;
        }
        rule(y + 4);
      }
      return collectOnly ? '' : cmds.join('\n');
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
      let yOff = 0; // in cells; halfwidth runs advance by their own width
      column.forEach((cell) => {
        const w = cell.w ?? 1;
        const cellOff = yOff;
        yOff += w;
        if (!cell.ch) return;
        if (cell.title) {
          const titleSize = 12, titleAdvance = 12;
          const yTop = topY - 2 * advance - cellOff * titleAdvance;
          if (isHalfwidthRun(cell.ch)) {
            cmds.push(glyphCmdRun(cell.ch, x - titleSize * 0.35, yTop, titleSize));
          } else if (rotatesInVertical(cell.ch)) {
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
        const yTop = topY - cellOff * advance;
        if (isHalfwidthRun(cell.ch)) {
          cmds.push(glyphCmdRun(cell.ch, x - bodySize * 0.35, yTop, bodySize));
        } else if (rotatesInVertical(cell.ch)) {
          cmds.push(glyphCmd(cell.ch, x + (cell.ch === '「' ? bodySize * 0.16 : 0), yTop - advance / 2 + bodySize * (cell.ch === '「' ? -0.14 : DOWN_SYMBOL.has(cell.ch) ? -0.02 : 0.06), bodySize, true));
        } else {
          let dx = -bodySize / 2, dy = -bodySize * 0.82;
          if (PUNCT.has(cell.ch)) { dx += bodySize * 0.58; dy += bodySize * 0.53 + bodySize * 0.06; }
          if (UPRIGHT_SYMBOL.has(cell.ch)) dy += bodySize * 0.06;
          if (DOWN_SYMBOL.has(cell.ch)) dy -= bodySize * 0.08;
          if (SMALL.has(cell.ch)) { dx += bodySize * 0.05; dy += bodySize * 0.17; }
          cmds.push(glyphCmd(cell.ch, x + dx, yTop + dy, bodySize));
        }
        if (cell.bouten) {
          const ds = bodySize * 0.6, dsc = ds / font.unitsPerEm;
          const dbg = font.bboxes[gidOf('・')] || { xMin: 418, yMin: 295, xMax: 606, yMax: 483 };
          const dcx = (dbg.xMin + dbg.xMax) / 2 * dsc, dcy = (dbg.yMin + dbg.yMax) / 2 * dsc;
          cmds.push(glyphCmd('・', x + bodySize * 0.77 - dcx, yTop - (w * advance) / 2 - dcy, ds));
        }
        if (cell.ruby) {
          const rubySize = bodySize / 2, rubyAdvance = advance / 2;
          const centreY = yTop - ((cell.rubyBaseWidth ?? 1) * advance) / 2;
          drawRuby(cmds, cell.ruby, x + bodySize * 0.48 + rubySize / 2, centreY,
            rubySize, rubyAdvance, -rubySize * 0.82 + bodySize * 0.06, true);
        }
      });
    });
    return collectOnly ? '' : cmds.join('\n');
  });

  return { contents, used, imageResources, pageW, pageH, trim };
}

// The glyphs a build of these pages would draw, as [gid, unicode] entries
// in first-use order — for subsetting the font before the real build.
export function collectUsedGlyphs({ font, pages, chapterTitle = '第一章', workTitle = 'テスト作品', pageSize = 'A6', pageOffset = 0 }) {
  const { used } = buildPageContents({ font, pages, chapterTitle, workTitle, pageSize, pageOffset, pdfx: false, collectOnly: true });
  return [...used.entries()];
}

export function buildVerticalPdf({ fontBytes, font, pages, title = '縦書きPDFテスト', chapterTitle = '第一章', workTitle = 'テスト作品', deflate = null, fontStream = null, pageSize = 'A6', pageOffset = 0, pdfx = false, pdfxProfile = null, pdfxProfileStream = null }) {
  const { contents, used, imageResources, pageW, pageH, trim } =
    buildPageContents({ font, pages, chapterTitle, workTitle, pageSize, pageOffset, pdfx });
  // The embedded font is always a subset (SUBDSK+ tag). Callers may pass
  // fontStream as the already-deflated subset of fontBytes (the browser
  // path, where deflating is async); otherwise subset here and let
  // streamObj deflate when a deflate function is given.
  const baseFont = 'SUBDSK+GenEiKoburiMin6-R';
  if (!fontStream) fontBytes = subsetFontBytes(fontBytes, used.entries());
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
  if (pdfx) {
    if (!pdfxProfile) throw new Error('PDF/X-1a出力にはCMYKプロファイルが必要です');
    for (const img of imageResources.keys()) {
      if (img.colorSpace !== 'DeviceCMYK' || img.smask) throw new Error('PDF/X-1aでは挿絵はCMYK変換済みで透過なしである必要があります');
    }
  }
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
    ? `<< /Type /Catalog /Pages ${pagesId} 0 R /OutputIntents [<< /Type /OutputIntent /S /GTS_PDFX /OutputConditionIdentifier (JC200103) /OutputCondition (Japan Color 2001 Coated) /RegistryName (http://www.color.org) /Info (Japan Color 2001 Coated) /DestOutputProfile ${iccId} 0 R >>] >>`
    : `<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  if (pdfx) {
    // Embed the real profile unaltered (only Flate-compressed as a stream).
    if (pdfxProfileStream) {
      const head = enc.encode(`<< /N 4 /Alternate /DeviceCMYK /Filter /FlateDecode /Length ${pdfxProfileStream.length} >>\nstream\n`);
      const tail = enc.encode('\nendstream');
      const out = new Uint8Array(head.length + pdfxProfileStream.length + tail.length);
      out.set(head); out.set(pdfxProfileStream, head.length); out.set(tail, head.length + pdfxProfileStream.length);
      objs.set(iccId, out);
    } else objs.set(iccId, streamObj(`/N 4 /Alternate /DeviceCMYK`, pdfxProfile));
    const utf16hex = (s) => '<FEFF' + [...String(s)].map((ch) => {
      const cp = ch.codePointAt(0);
      return cp > 0xFFFF
        ? (0xD800 + ((cp - 0x10000) >> 10)).toString(16).padStart(4, '0') + (0xDC00 + ((cp - 0x10000) & 0x3FF)).toString(16).padStart(4, '0')
        : cp.toString(16).padStart(4, '0');
    }).join('').toUpperCase() + '>';
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const tzMin = -now.getTimezoneOffset();
    const tz = `${tzMin < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(tzMin) / 60))}'${pad(Math.abs(tzMin) % 60)}'`;
    const date = `D:${now.getFullYear()}${pad(now.getMonth()+1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}${tz}`;
    objs.set(infoId, `<< /Title ${utf16hex(workTitle || title)} /Creator (Subdesk) /Producer (Subdesk) /Trapped /False /GTS_PDFXVersion (PDF/X-1:2001) /GTS_PDFXConformance (PDF/X-1a:2001) /CreationDate (${date}) /ModDate (${date}) >>`);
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
    objs.set(pageIds[i], `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] /TrimBox [${trim.map((v)=>v.toFixed(2)).join(' ')}] /BleedBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] /Resources << /ProcSet [/PDF /Text /ImageC] /Font << /F1 ${type0Id} 0 R >>${xobject} >> /Contents ${contentIds[i]} 0 R >>`);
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

// ---------- font subsetting ----------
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


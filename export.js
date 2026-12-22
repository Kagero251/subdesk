import { parseTtfCmap } from './vertical-pdf.js?v=101';
import { NOTICE_PRESETS, ADULT_NOTICES } from './notices.js?v=101';

export function download(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

async function deflateBytes(bytes) {
  if (!('CompressionStream' in window)) return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

let fontCache = null;
export async function loadFont() {
  if (fontCache) return fontCache;
  let fontBytes = null;
  for (const path of ['GenEiKoburiMin6-R.ttf', 'fonts/GenEiKoburiMin6-R.ttf']) {
    try {
      const res = await fetch(path, { cache: 'no-cache' });
      if (!res.ok) continue;
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > 1000000) { fontBytes = buf; break; }
    } catch {}
  }
  if (!fontBytes) throw new Error('フォントを読み込めませんでした');
  fontCache = { fontBytes, font: parseTtfCmap(fontBytes), fontStream: await deflateBytes(fontBytes) };
  return fontCache;
}
export function releaseFont() { fontCache = null; }

// Build colophon lines for the whole-work PDF from a work's colophon settings.
export function colophonLines(work) {
  const colo = work?.colophon || {};
  const lines = [{ text: work?.title || '', size: 16, gap: 26 }];
  if (colo.subtitle) lines.push({ text: colo.subtitle, size: 12.5, gap: 19 });
  lines.push({ text: '' });
  for (const issue of colo.issues || []) if (issue.date || issue.note) lines.push({ text: [issue.date, issue.note].filter(Boolean).join('　') });
  const publishRows = (colo.publishRows || []).filter((r) => r.value);
  if (publishRows.length) for (const row of publishRows) lines.push({ text: `${row.label}　${row.value}` });
  else {
    if (work?.author) lines.push({ text: `著者　${work.author}` });
    if (work?.publisher) lines.push({ text: `発行　${work.publisher}` });
  }
  const contactRows = (colo.contactRows || []).filter((r) => r.value);
  if (contactRows.length) for (const row of contactRows) lines.push({ text: `${row.label}　${row.value}` });
  else if (work?.contact) lines.push({ text: `連絡先　${work.contact}` });
  for (const [id, text] of NOTICE_PRESETS) if ((colo.notices || []).includes(id)) lines.push({ text, size: 8 });
  for (const n of colo.notices || []) if (n && !NOTICE_PRESETS.some(([id]) => id === n)) lines.push({ text: n, size: 8 });
  if (colo.adult) for (const text of ADULT_NOTICES) lines.push({ text, size: 8 });
  for (const text of String(colo.freeNotice || '').split('\n')) if (text.trim()) lines.push({ text: text.trim(), size: 8 });
  return lines;
}

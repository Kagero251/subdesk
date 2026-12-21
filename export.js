import { parseTtfCmap } from './vertical-pdf.js';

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

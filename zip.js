// ZIP packing for export / Dropbox sync (ver.1.40).
//
// The backup used to be a single JSON with illustrations embedded as
// base64 data URLs, which inflates every image by ~33%. The ZIP form
// keeps subdesk.json (deflated; image records point at files) plus
// the illustration bytes as-is under images/. Reading accepts both
// the ZIP form and the legacy plain JSON, so old backups and a
// not-yet-updated device still work.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes) {
  if (!('CompressionStream' in globalThis)) return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function inflateRaw(bytes) {
  if (!('DecompressionStream' in globalThis)) throw new Error('このブラウザではZIPを展開できません');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  try {
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch { throw new Error('ZIPファイルが壊れています'); }
}

// entries: [{ name, data: Uint8Array, compress?: boolean }]
export async function createZip(entries) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((Math.max(1980, now.getFullYear()) - 1980) << 9)
    | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    let method = 0;
    let stored = entry.data;
    if (entry.compress) {
      const deflated = await deflateRaw(entry.data);
      if (deflated && deflated.length < entry.data.length) { method = 8; stored = deflated; }
    }
    const crc = crc32(entry.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true); // version needed
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, method, true);
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, stored.length, true);
    local.setUint32(22, entry.data.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, stored);

    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true); // version made by
    cen.setUint16(6, 20, true); // version needed
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, method, true);
    cen.setUint16(12, dosTime, true);
    cen.setUint16(14, dosDate, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, stored.length, true);
    cen.setUint32(24, entry.data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + stored.length;
  }
  const centralSize = central.reduce((sum, c) => sum + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}

// Returns a Map of name -> Uint8Array. Verifies CRC and sizes.
export async function readZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Find the end-of-central-directory record (no archive comment in ours,
  // but scan back a little for foreign zips).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65536); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIPファイルとして読めませんでした');
  const count = dv.getUint16(eocd + 10, true);
  let pos = dv.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (pos + 46 > bytes.length || dv.getUint32(pos, true) !== 0x02014b50) {
      throw new Error('ZIPファイルが壊れています');
    }
    const method = dv.getUint16(pos + 10, true);
    const crc = dv.getUint32(pos + 16, true);
    const storedSize = dv.getUint32(pos + 20, true);
    const size = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const localOffset = dv.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;
    if (localOffset + 30 > bytes.length || dv.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error('ZIPファイルが壊れています');
    }
    const localNameLen = dv.getUint16(localOffset + 26, true);
    const localExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const stored = bytes.subarray(dataStart, dataStart + storedSize);
    if (stored.length !== storedSize) throw new Error('ZIPファイルが壊れています');
    let data;
    if (method === 0) data = new Uint8Array(stored);
    else if (method === 8) data = await inflateRaw(stored);
    else throw new Error('未対応のZIP圧縮形式です');
    if (data.length !== size || crc32(data) !== crc) throw new Error('ZIPファイルが壊れています');
    files.set(name, data);
  }
  return files;
}

const PNG_PREFIX = 'data:image/png;base64,';
const STORED_PREFIX = 'data:application/vnd.subdesk.illustration;base64,';

function dataUrlToBytes(dataUrl) {
  const base64 = String(dataUrl).split(',')[1] || '';
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// Pack the export object ({schemaVersion, exportedAt, state}) into a ZIP Blob.
export async function packData(data) {
  const state = JSON.parse(JSON.stringify(data.state, (k, v) => k === '_chars' ? undefined : v));
  const entries = [];
  for (const img of state.images || []) {
    const isStored = typeof img.data === 'string' && img.data.startsWith(STORED_PREFIX);
    const file = `images/${img.id}.${isStored ? 'bin' : 'png'}`;
    entries.push({ name: file, data: dataUrlToBytes(img.data) });
    img.file = file;
    delete img.data;
    if (img.preview) {
      const previewFile = `images/${img.id}-preview.png`;
      entries.push({ name: previewFile, data: dataUrlToBytes(img.preview) });
      img.previewFile = previewFile;
      delete img.preview;
    }
  }
  const json = new TextEncoder().encode(JSON.stringify({ ...data, state }));
  entries.unshift({ name: 'subdesk.json', data: json, compress: true });
  return createZip(entries);
}

// Read a backup/sync payload: ZIP (current) or plain JSON (legacy).
export async function unpackData(bytes) {
  const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    && bytes[2] === 0x03 && bytes[3] === 0x04;
  if (!isZip) return JSON.parse(new TextDecoder().decode(bytes));
  const files = await readZip(bytes);
  const jsonBytes = files.get('subdesk.json');
  if (!jsonBytes) throw new Error('ZIPの中にsubdesk.jsonがありません');
  const data = JSON.parse(new TextDecoder().decode(jsonBytes));
  const images = data?.state?.images || [];
  for (const img of images) {
    if (img.file) {
      const fileBytes = files.get(img.file);
      if (!fileBytes) throw new Error(`ZIPの中に挿絵ファイル（${img.file}）がありません`);
      img.data = (img.file.endsWith('.bin') ? STORED_PREFIX : PNG_PREFIX) + bytesToBase64(fileBytes);
      delete img.file;
    }
    if (img.previewFile) {
      const previewBytes = files.get(img.previewFile);
      if (!previewBytes) throw new Error(`ZIPの中に挿絵プレビュー（${img.previewFile}）がありません`);
      img.preview = PNG_PREFIX + bytesToBase64(previewBytes);
      delete img.previewFile;
    }
  }
  return data;
}

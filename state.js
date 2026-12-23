// データの形とバックアップ検証
export const SCHEMA_VERSION = 2;

export const emptyState = () => ({
  schemaVersion: SCHEMA_VERSION,
  works: [], chapters: [], notes: [], timeline: [], relations: [], progress: [], images: [],
  splitPdfAtBlank: false,
  pdfxExport: false,
  genericCmykSource: false,
  currentWorkId: null, currentChapterId: null, currentNoteId: null, currentTimelineId: null,
  nextId: 1,
});

export function validateState(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('形式が違います');
  // Accept both the wrapped form {schemaVersion, exportedAt, state} and the legacy flat form.
  const st = (data.state && typeof data.state === 'object') ? data.state : data;
  for (const version of [data.schemaVersion, st.schemaVersion]) {
    if (version !== undefined && version !== 1 && version !== SCHEMA_VERSION) throw new Error(`未対応の版です（schemaVersion: ${version}）`);
  }
  for (const key of ['works','chapters','notes','timeline','relations','progress']) {
    if (!Array.isArray(st[key])) throw new Error(`${key} がありません`);
    for (const item of st[key]) {
      if (!item || typeof item !== 'object' || !Number.isSafeInteger(item.id) || item.id <= 0) throw new Error(`${key} の項目が不正です`);
    }
  }
  for (const key of ['works','chapters','notes','timeline','relations','progress']) {
    const ids = st[key].map((i) => i.id);
    if (new Set(ids).size !== ids.length) throw new Error(`${key} のIDが重複しています`);
  }
  const workIds = new Set(st.works.map((w) => w.id));
  for (const c of st.chapters) if (c.workId != null && !workIds.has(c.workId)) throw new Error('章の作品参照が不正です');
  for (const n of st.notes) if (n.workId != null && !workIds.has(n.workId)) throw new Error('メモの作品参照が不正です');
  for (const t of st.timeline) if (t.workId != null && !workIds.has(t.workId)) throw new Error('年表の作品参照が不正です');
  for (const r of st.relations) if (r.workId != null && !workIds.has(r.workId)) throw new Error('関係図の作品参照が不正です');
  for (const pr of st.progress) {
    if (pr.workId != null && !workIds.has(pr.workId)) throw new Error('進捗の作品参照が不正です');
    if (pr.date !== undefined && (typeof pr.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(pr.date))) throw new Error('進捗の日付が不正です');
  }
  // Illustrations are optional so data saved before they existed still loads.
  const images = st.images === undefined ? [] : st.images;
  if (!Array.isArray(images)) throw new Error('images が不正です');
  for (const img of images) {
    if (!img || typeof img !== 'object' || !Number.isSafeInteger(img.id) || img.id <= 0) throw new Error('挿絵の項目が不正です');
    if (typeof img.name !== 'string' || !img.name.trim() || /[\[\]\n]/.test(img.name)) throw new Error('挿絵の名前が不正です');
    if (typeof img.data !== 'string'
      || !(img.data.startsWith('data:image/png;base64,')
        || img.data.startsWith('data:application/vnd.subdesk.illustration;base64,'))) {
      throw new Error('挿絵の画像データが不正です');
    }
    if (img.preview !== undefined
      && (typeof img.preview !== 'string' || !img.preview.startsWith('data:image/png;base64,'))) {
      throw new Error('挿絵のプレビューが不正です');
    }
    if (img.format !== undefined && !['png', 'psd'].includes(img.format)) throw new Error('挿絵の形式が不正です');
    if (img.colorMode !== undefined && !['cmyk', 'rgb', 'gray'].includes(img.colorMode)) throw new Error('挿絵のカラーモードが不正です');
    if (img.workId !== undefined && img.workId !== null && (!Number.isSafeInteger(img.workId) || img.workId <= 0)) throw new Error('挿絵の作品が不正です');
    if (img.mono !== undefined && typeof img.mono !== 'boolean') throw new Error('挿絵のモノクロ判定が不正です');
    if (img.iccName !== undefined && img.iccName !== null && typeof img.iccName !== 'string') throw new Error('挿絵のICCプロファイル名が不正です');
  }
  for (const img of images) if (img.workId != null && !workIds.has(img.workId)) throw new Error('挿絵の作品参照が不正です');
  if (new Set(images.map((i) => i.id)).size !== images.length) throw new Error('挿絵のIDが重複しています');
  if (new Set(images.map((i) => `${i.workId === undefined ? 'common' : i.workId}:${i.name}`)).size !== images.length) throw new Error('挿絵の名前が重複しています');
  // Optional so data saved before this setting existed still loads.
  const splitPdfAtBlank = st.splitPdfAtBlank === undefined ? false : st.splitPdfAtBlank;
  if (typeof splitPdfAtBlank !== 'boolean') throw new Error('PDF分割の設定が不正です');
  const pdfxExport = st.pdfxExport === undefined ? false : st.pdfxExport;
  if (typeof pdfxExport !== 'boolean') throw new Error('PDF/X-1aの設定が不正です');
  // Generic CMYK premise conversion for CMYK PSD illustrations
  // (ver.1.23 briefly, removed ver.1.24, restored ver.1.30 for PSD).
  // Optional so data saved before it existed still loads.
  const genericCmykSource = st.genericCmykSource === undefined ? false : st.genericCmykSource;
  if (typeof genericCmykSource !== 'boolean') throw new Error('Generic CMYK前提の設定が不正です');
  // Removed setting, ignored in old data: subsetFont (subsetting is
  // always on since ver.1.15).
  const { subsetFont: _s, ...restState } = st;
  if (st.currentWorkId != null && st.currentWorkId !== 0 && !workIds.has(st.currentWorkId)) throw new Error('現在の作品参照が不正です');
  if (st.currentChapterId != null && !st.chapters.some((c) => c.id === st.currentChapterId)) throw new Error('現在の章参照が不正です');
  if (st.currentNoteId != null && !st.notes.some((n) => n.id === st.currentNoteId)) throw new Error('現在のメモ参照が不正です');
  if (st.currentTimelineId != null && !st.timeline.some((t) => t.id === st.currentTimelineId)) throw new Error('現在の年表参照が不正です');
  if (st.nextId !== undefined && !Number.isSafeInteger(st.nextId)) throw new Error('nextId が不正です');
  const maxId = Math.max(0, ...['works','chapters','notes','timeline','relations','progress'].flatMap((k) => st[k].map((i) => i.id)), ...images.map((i) => i.id));
  // IDs may overlap across collections in migrated data; uid() uses one shared
  // counter, so keeping nextId above every existing ID prevents new collisions.
  const nextId = (Number.isSafeInteger(st.nextId) && st.nextId > maxId) ? st.nextId : maxId + 1;
  // v1 -> v2 migration: progress gains workId (null = uncategorised),
  // timeline items gain title/body, legacy relation text is kept as-is.
  const progress = st.progress.map((pr) => ({ workId: null, ...pr }));
  const timeline = st.timeline.map((t) => ({ title: t.title || t.text || '', body: t.body || t.detail || '', ...t }));
  return { ...emptyState(), ...restState, progress, timeline, images, splitPdfAtBlank, pdfxExport, genericCmykSource, schemaVersion: SCHEMA_VERSION, nextId };
}

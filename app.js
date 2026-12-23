import { layoutVertical, buildVerticalPdf, collectUsedGlyphs, parsePng, splitPages, subsetFontBytes } from './vertical-pdf.js?v=143';
import { download, loadFont, releaseFont, colophonLines, prepareIllustration, judgeMonochrome, deflateBytes, loadCmykProfile } from './export.js?v=143';
import { SCHEMA_VERSION, emptyState, validateState } from './state.js?v=143';
import { packData, unpackData } from './zip.js?v=143';
import { syncAppKey, setSyncAppKey, syncConnected, syncDisconnect, syncConnect, syncHandleRedirect, syncDownload, syncUpload } from './sync.js?v=143';
import { loadState, writeState } from './storage.js?v=143';
import { NOTICE_PRESETS, ADULT_NOTICES } from './notices.js?v=143';



let state = emptyState();
const pageSize = () => document.getElementById('pageSize')?.value || 'A6';
// The font is passed so halfwidth alphanumeric runs can be laid out with
// proportional letter spacing (see vertical-pdf.js).
const layoutBody = (body, title, font) => pageSize() === 'B6'
  ? layoutVertical(body, { charsPerColumn: 50, columnsPerPage: 20, chapterTitle: title, font })
  : layoutVertical(body, { charsPerColumn: 40, columnsPerPage: 15, chapterTitle: title, font });
const $ = (id) => document.getElementById(id);
const now = () => new Date().toISOString();
const uid = () => state.nextId++;
const work = () => state.works.find((w) => w.id === state.currentWorkId) || null;
// Illustrations belong to a work (workId). Images registered before
// ver.1.36 have no workId and stay visible in every work as 共通;
// re-registering the same name inside a work scopes it to that work.
const currentWorkKey = () => (state.currentWorkId === 0 ? null : state.currentWorkId);
const currentImages = () => (state.images || []).filter((i) => i.workId === undefined || i.workId === currentWorkKey());
const chapter = () => state.chapters.find((c) => c.id === state.currentChapterId) || null;
const note = () => state.notes.find((n) => n.id === state.currentNoteId) || null;
const timelineItem = () => state.timeline.find((t) => t.id === state.currentTimelineId) || null;

function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2200);
}

let saveTimer = null;
let suppressEditedFlag = false;
let saveQueue = Promise.resolve();
let dbBlocked = false;
function flushSave() {
  if (dbBlocked) return Promise.resolve();
  clearTimeout(saveTimer); saveTimer = null;
  saveQueue = saveQueue.catch(() => {}).then(() => writeState(state)).then(() => {
    const t = new Date();
    $('saveState').textContent = `保存済み ${String(t.getHours()).padStart(2,'0')}:${String(t.getMinutes()).padStart(2,'0')}`;
  }).catch((err) => {
    $('saveState').textContent = '保存に失敗しました';
    toast(`保存に失敗しました: ${err.message}。書き出しで退避してください`);
  });
  return saveQueue;
}
function save() {
  if (dbBlocked) { $('saveState').textContent = '保存できません'; return; }
  if (!suppressEditedFlag) {
    localStorage.setItem('subdesk-edited', '1');
    localStorage.setItem('subdesk-local-changed-at', new Date().toISOString());
  }
  $('saveState').textContent = '未保存…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 1000);
  scheduleSync();
}
let syncTimer = null;
let syncReady = false; // auto-upload stays off until the first remote check finishes
let uploadQueue = Promise.resolve();
const syncData = () => ({ schemaVersion: SCHEMA_VERSION, exportedAt: new Date().toISOString(), state: JSON.parse(JSON.stringify(state, (k, v) => k === '_chars' ? undefined : v)) });
function renderSyncState() {
  const el = document.getElementById('syncState');
  if (el) el.textContent = syncConnected() ? '（接続中）' : '（未接続）';
  const input = document.getElementById('dropboxAppKey');
  if (input && document.activeElement !== input) input.value = syncAppKey();
}
function uploadSync(showToast = false) {
  if (!syncConnected() || dbBlocked) return Promise.resolve('skipped');
  uploadQueue = uploadQueue.then(async () => {
    const data = syncData();
    const rev = localStorage.getItem('subdesk-sync-rev') || null;
    const meta = await syncUpload(data, rev);
    if (meta && meta.rev) localStorage.setItem('subdesk-sync-rev', meta.rev);
    localStorage.setItem('subdesk-last-sync-at', data.exportedAt);
    localStorage.setItem('subdesk-local-changed-at', data.exportedAt);
    if (showToast) toast('Dropboxへ同期しました');
    return 'uploaded';
  }).catch((err) => { toast(err.message); return 'error'; });
  return uploadQueue;
}
function scheduleSync() {
  if (suppressEditedFlag || !syncConnected()) return;
  localStorage.setItem('subdesk-local-changed-at', new Date().toISOString());
  if (!syncReady) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => uploadSync(false), 3000);
}
const localHasData = () => {
  if (localStorage.getItem('subdesk-edited')) return true;
  // Untouched initial state only: no works, or one default work with one
  // empty default chapter and nothing else. Any title/metadata edit counts.
  if (state.notes.length || state.timeline.length || state.relations.length || state.progress.length || (state.images || []).length || state.splitPdfAtBlank || state.pdfxExport) return true;
  if (state.works.length === 0) return state.chapters.length > 0;
  if (state.works.length > 1) return true;
  const w = state.works[0];
  if (!['新しい作品', 'はじめの作品'].includes(w.title) || w.memo || w.author || w.publisher || w.contact) return true;
  if (w.colophon && Object.keys(w.colophon).length) return true;
  if (state.chapters.length > 1) return true;
  const c = state.chapters[0];
  if (!c) return false;
  const sampleBody = '　ここに本文を書きます。｜黄昏《たそがれ》のルビや《《傍点》》も使えます。';
  return !(c.title === '第一章' && (!c.body || c.body === sampleBody) && !c.synopsis && !c.memo && (c.status || 'draft') === 'draft');
};
let syncBusy = false;
async function importRemoteState(remoteData) {
  clearTimeout(saveTimer); saveTimer = null;
  const validated = validateState(remoteData);
  const locked = [...document.querySelectorAll('input, textarea, select, button')].filter((el) => !el.disabled);
  locked.forEach((el) => { el.disabled = true; });
  try {
    const task = saveQueue.catch(() => {}).then(() => writeState(validated));
    saveQueue = task.catch(() => {});
    await task;
    state = validated;
  } finally {
    locked.forEach((el) => { el.disabled = false; });
  }
}
async function downloadSyncIfNewer() {
  if (!syncConnected() || dbBlocked || syncBusy) return 'skipped';
  syncBusy = true;
  const up = document.getElementById('syncUploadBtn'), down = document.getElementById('syncDownloadBtn');
  if (up) up.disabled = true; if (down) down.disabled = true;
  clearTimeout(syncTimer); syncTimer = null;
  try {
    const remote = await syncDownload();
    if (!remote) { syncReady = true; await uploadSync(false); return 'uploaded'; }
    const lastSync = localStorage.getItem('subdesk-last-sync-at') || '';
    const localChanged = localStorage.getItem('subdesk-local-changed-at') || '';
    const remoteData = remote.data;
    if (remoteData.exportedAt && remoteData.exportedAt > lastSync) {
      const firstSync = !lastSync;
      if ((firstSync && localHasData()) || localChanged > lastSync) {
        if (!confirm('Dropbox側とこの端末の両方にデータがあります。Dropbox側を取り込んでこの端末を上書きしますか？（キャンセルすると、どちらも上書きせず、自動同期も止めたままにします）')) {
          syncReady = false;
          return 'cancelled';
        }
      }
      await importRemoteState(remoteData);
      if (remote.rev) localStorage.setItem('subdesk-sync-rev', remote.rev);
      localStorage.setItem('subdesk-last-sync-at', remoteData.exportedAt);
      localStorage.setItem('subdesk-local-changed-at', remoteData.exportedAt);
      syncReady = true;
      render();
      toast('Dropboxから取り込みました');
      return 'imported';
    }
    if (remote.rev) localStorage.setItem('subdesk-sync-rev', remote.rev);
    syncReady = true;
    return 'no-conflict';
  } catch (err) { syncReady = false; toast(err.message); return 'error'; }
  finally {
    syncBusy = false;
    if (up) up.disabled = false; if (down) down.disabled = false;
  }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });
window.addEventListener('pagehide', () => flushSave());


// ---------- helpers ----------
function countChars(text) {
  return [...String(text ?? '').replace(/^\s*\[\[(?:改ページ|白紙|挿絵:[^\]]+)\]\]\s*$/gm, '')
    .replace(/[｜|]([^《<]+)[《<][^》>]*[》>]/g, '$1')
    .replace(/([一-鿿々]+)[《<][^》>]*[》>]/g, '$1')
    .replace(/《《([^》]+)》》/g, '$1')
    .replace(/<<([^>]+)>>/g, '$1')].filter((c) => c !== '\n').length;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// ---------- render ----------

let monoJudging = false;
const monoJudgeFailed = new Set();
async function judgeExistingImages() {
  if (monoJudging) return;
  const targets = (state.images || []).filter((i) => i.mono === undefined && !monoJudgeFailed.has(i.id));
  if (!targets.length) return;
  monoJudging = true;
  let changed = false;
  for (const img of targets) {
    try { img.mono = await judgeMonochrome(img.data); changed = true; }
    catch { monoJudgeFailed.add(img.id); }
  }
  monoJudging = false;
  if (changed) { save(); render(); }
}

// ---- data size breakdown (ver.1.39, ZIP-based since ver.1.41) ----
// Approximate sizes as they land in the export ZIP: illustrations at
// their binary size (no base64 inflation), text as the deflated JSON.
// Computed only when the データ容量 box is opened.
const fmtSize = (bytes) => bytes <= 0 ? '0KB' : bytes >= 1024 * 1024
  ? `${(bytes / 1024 / 1024).toFixed(1)}MB`
  : `${Math.max(1, Math.round(bytes / 1024))}KB`;
const jsonBytes = (value) => new TextEncoder().encode(
  JSON.stringify(value, (k, v) => k === '_chars' ? undefined : v) || '').length;
// Binary size behind a base64 data URL, without decoding it.
const dataUrlBytes = (dataUrl) => {
  if (!dataUrl) return 0;
  const base64 = String(dataUrl).split(',')[1] || '';
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor(base64.length / 4) * 3 - padding;
};
async function renderSizeBreakdown() {
  const images = state.images || [];
  const imageBytes = (img) => dataUrlBytes(img.data) + dataUrlBytes(img.preview);
  const imagesTotal = images.reduce((sum, img) => sum + imageBytes(img), 0);
  // ZIP total estimate: deflated JSON (image records as file refs,
  // as packData writes them) + image bytes + ZIP headers.
  // Shallow copy with image records replaced by file refs, so the
  // base64 payloads are never duplicated just to measure size.
  let overhead = 22;
  const zipImages = images.map((img) => {
    const { data, preview, ...rest } = img;
    const name = `images/${img.id}.${String(data).includes('vnd.subdesk') ? 'bin' : 'png'}`;
    overhead += 76 + name.length * 2;
    rest.file = name;
    if (preview) { overhead += 76 + (name.length + 8) * 2; rest.previewFile = `images/${img.id}-preview.png`; }
    return rest;
  });
  const zipState = { ...state, images: zipImages };
  const jsonRaw = new TextEncoder().encode(JSON.stringify(
    { schemaVersion: SCHEMA_VERSION, exportedAt: '', state: zipState },
    (k, v) => k === '_chars' ? undefined : v));
  let jsonSize = jsonRaw.length;
  if ('CompressionStream' in globalThis) {
    const stream = new Blob([jsonRaw]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    jsonSize = (await new Response(stream).arrayBuffer()).byteLength;
  }
  const total = jsonSize + imagesTotal + overhead + 76 + 'subdesk.json'.length * 2;
  const rows = [];
  rows.push(`<div class="item"><span>全体（書き出しZIP）</span><small>約${fmtSize(total)}</small></div>`);
  rows.push(`<div class="item"><span>挿絵 合計（${images.length}枚）</span><small>約${fmtSize(imagesTotal)}</small></div>`);
  rows.push(`<div class="item"><span>テキスト・設定（JSON圧縮後）</span><small>約${fmtSize(jsonSize)}</small></div>`);
  const textBytesFor = (workId) => ['chapters', 'notes', 'timeline', 'relations', 'progress']
    .reduce((sum, key) => sum + jsonBytes((state[key] || []).filter((i) => (workId === null ? i.workId == null : i.workId === workId))), 0);
  for (const w of state.works) {
    const imgs = images.filter((i) => i.workId === w.id);
    const imgSize = imgs.reduce((sum, img) => sum + imageBytes(img), 0);
    rows.push(`<div class="item"><span>${esc(w.title || '（無題）')}</span><small>テキスト 約${fmtSize(textBytesFor(w.id))}／挿絵 ${imgs.length}枚 約${fmtSize(imgSize)}</small></div>`);
  }
  const common = images.filter((i) => i.workId === undefined);
  if (common.length) {
    rows.push(`<div class="item"><span>共通の挿絵</span><small>${common.length}枚 約${fmtSize(common.reduce((sum, img) => sum + imageBytes(img), 0))}</small></div>`);
  }
  const uncatText = textBytesFor(null);
  const uncatImgs = images.filter((i) => i.workId === null);
  if (uncatText > 1024 || uncatImgs.length) {
    rows.push(`<div class="item"><span>未分類</span><small>テキスト 約${fmtSize(uncatText)}／挿絵 ${uncatImgs.length}枚 約${fmtSize(uncatImgs.reduce((sum, img) => sum + imageBytes(img), 0))}</small></div>`);
  }
  $('sizeList').innerHTML = rows.join('');
}

function render() {
  judgeExistingImages();
  const ws = $('workSelect');
  ws.innerHTML = state.works.map((w) => `<option value="${w.id}">${esc(w.title || '（無題）')}</option>`).join('')
    + '<option value="0">（未分類）</option>';
  ws.value = String(state.currentWorkId ?? state.works[0]?.id ?? 0);
  $('workTitle').value = work()?.title || '';
  const chs = state.chapters.filter((c) => state.currentWorkId === 0 ? c.workId == null : c.workId === state.currentWorkId)
    .sort((a, b) => a.order - b.order);
  const cs = $('chapterSelect');
  cs.innerHTML = chs.map((c) => `<option value="${c.id}">${esc(c.title || '（無題の章）')}</option>`).join('');
  if (chapter()) cs.value = String(chapter().id);
  $('chapterTitle').value = chapter()?.title || '';
  if (document.activeElement !== $('chapterBody')) $('chapterBody').value = chapter()?.body || '';
  $('charCount').textContent = chapter() ? `${countChars(chapter().body)}字` : '';
  $('chapterList').innerHTML = chs.map((c) =>
    `<div class="item ${c.id === state.currentChapterId ? 'selected' : ''}"><button data-chapter="${c.id}" style="flex:1;text-align:left;border:none;background:none;padding:0"><span>${esc(c.title || '（無題の章）')}</span> <small>${countChars(c.body)}字</small></button><button data-move="${c.id}:-1" aria-label="上へ">↑</button><button data-move="${c.id}:1" aria-label="下へ">↓</button></div>`).join('') || '<p class="muted">章はまだありません</p>';
  if (document.activeElement !== $('chapterSynopsis')) $('chapterSynopsis').value = chapter()?.synopsis || '';
  $('chapterStatus').value = chapter()?.status || 'not_started';
  if (document.activeElement !== $('chapterMemo')) $('chapterMemo').value = chapter()?.memo || '';
  if (document.activeElement !== $('workMemo')) $('workMemo').value = work()?.memo || '';
  const colo = work()?.colophon || {};
  if (document.activeElement !== $('colophonSubtitle')) $('colophonSubtitle').value = colo.subtitle || '';
  if (document.activeElement !== $('noticePageText')) $('noticePageText').value = colo.noticePageText || '';
  if (document.activeElement !== $('freeNotice')) $('freeNotice').value = colo.freeNotice || '';
  const editingColo = ['issueRows','publishRows','contactRows','noticeRows'].some((id) => $(id).contains(document.activeElement));
  if (!editingColo) {
    const rowHtml = (key, rows, fields) => rows.map((r, i) =>
      `<div class="row">${fields.map(([f, ph]) => `<input type="text" data-colo="${key}:${i}:${f}" placeholder="${ph}" value="${esc(typeof r === 'string' ? r : (r[f] || ''))}">`).join('')}<button data-colo-del="${key}:${i}" type="button">削除</button></div>`).join('');
    $('issueRows').innerHTML = rowHtml('issues', colo.issues || [], [['date','日付'],['note','版・備考']]);
    $('publishRows').innerHTML = rowHtml('publishRows', colo.publishRows || [], [['label','項目'],['value','内容']]);
    $('contactRows').innerHTML = rowHtml('contactRows', colo.contactRows || [], [['label','項目'],['value','内容']]);
    $('noticeRows').innerHTML = NOTICE_PRESETS.map(([id, text]) =>
      `<label style="display:block;margin:6px 0"><input type="checkbox" data-notice-preset="${id}" ${(colo.notices || []).includes(id) ? 'checked' : ''}> ${esc(text)}</label>`).join('')
      + `<label style="display:block;margin:10px 0 2px"><input type="checkbox" id="adultNotice" ${colo.adult ? 'checked' : ''}> 成人向けの本（オンにすると、次の2文がまとめて入ります）</label>`
      + ADULT_NOTICES.map((t) => `<p class="muted" style="margin:2px 0 2px 24px">${esc(t)}</p>`).join('');
    document.querySelectorAll('[data-notice-preset]').forEach((cb) => cb.onchange = () => {
      if (!work()) return;
      work().colophon = work().colophon || {};
      const set = new Set(work().colophon.notices || []);
      if (cb.checked) set.add(cb.dataset.noticePreset); else set.delete(cb.dataset.noticePreset);
      work().colophon.notices = NOTICE_PRESETS.map(([id]) => id).filter((id) => set.has(id));
      save();
    });
    $('adultNotice').onchange = (e) => { if (!work()) return; work().colophon = work().colophon || {}; work().colophon.adult = e.target.checked; save(); };
    document.querySelectorAll('[data-colo]').forEach((input) => input.oninput = () => {
      if (!work()) return;
      work().colophon = work().colophon || {};
      const [key, i, f] = input.dataset.colo.split(':');
      if (key === 'notices') work().colophon.notices[Number(i)] = input.value;
      else work().colophon[key][Number(i)][f] = input.value;
      save();
    });
    document.querySelectorAll('[data-colo-del]').forEach((b) => b.onclick = () => {
      if (!work()) return;
      const [key, i] = b.dataset.coloDel.split(':');
      work().colophon[key].splice(Number(i), 1);
      save(); render();
    });
  }
  const cat = $('noteCategory').value;
  const notes = state.notes.filter((n) => (state.currentWorkId === 0 ? n.workId == null : n.workId === state.currentWorkId) && n.category === cat);
  $('noteList').innerHTML = notes.map((n) =>
    `<button class="item ${n.id === state.currentNoteId ? 'selected' : ''}" data-note="${n.id}"><span>${esc(n.title || '（無題）')}</span></button>`).join('') || '<p class="muted">メモはまだありません</p>';
  if (document.activeElement !== $('noteTitle')) $('noteTitle').value = note()?.title || '';
  if (document.activeElement !== $('noteBody')) $('noteBody').value = note()?.body || '';
  const itemText = (i) => i.text || (i.title ? `${i.era ? i.era + '：' : ''}${i.title}${i.detail ? ' ― ' + i.detail : ''}`
    : (i.fromName ? `${i.fromName} → ${i.toName}${i.label ? '（' + i.label + '）' : ''}` : ''));
  const list = (items, key) => items.filter((i) => state.currentWorkId === 0 ? i.workId == null : i.workId === state.currentWorkId)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((i) => `<div class="item"><span>${esc(itemText(i))}</span><button data-edit="${key}:${i.id}">編集</button><button data-del="${key}:${i.id}">削除</button></div>`).join('') || '<p class="muted">まだありません</p>';
  const timelineItems = state.timeline.filter((i) => state.currentWorkId === 0 ? i.workId == null : i.workId === state.currentWorkId)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  $('timelineList').innerHTML = timelineItems.map((i) =>
    `<button class="item ${i.id === state.currentTimelineId ? 'selected' : ''}" data-timeline="${i.id}"><span>${esc(i.title || i.text || '（無題）')}</span></button>`).join('') || '<p class="muted">年表はまだありません</p>';
  if (document.activeElement !== $('timelineTitle')) $('timelineTitle').value = timelineItem() ? (timelineItem().title || timelineItem().text || '') : '';
  if (document.activeElement !== $('timelineBody')) $('timelineBody').value = timelineItem() ? (timelineItem().body || timelineItem().detail || (timelineItem().era ? `時代：${timelineItem().era}` : '')) : '';
  const workRelations = state.relations.filter((i) => state.currentWorkId === 0 ? i.workId == null : i.workId === state.currentWorkId);
  const characterNames = [...new Set([
    ...state.notes.filter((n) => (state.currentWorkId === 0 ? n.workId == null : n.workId === state.currentWorkId) && n.category === 'character').map((n) => n.title).filter(Boolean),
    ...workRelations.flatMap((r) => [r.fromName, r.toName]).filter(Boolean),
  ])];
  if (!characterNames.includes(state.currentCharacter)) state.currentCharacter = characterNames[0] || null;
  $('characterList').innerHTML = characterNames.map((name) =>
    `<button class="item ${name === state.currentCharacter ? 'selected' : ''}" data-character="${esc(name)}"><span>${esc(name)}</span></button>`).join('') || '<p class="muted">キャラクターはまだありません</p>';
  const related = workRelations.filter((r) => r.fromName === state.currentCharacter || r.toName === state.currentCharacter);
  const noteCharacterNames = state.notes.filter((n) => (state.currentWorkId === 0 ? n.workId == null : n.workId === state.currentWorkId) && n.category === 'character').map((n) => n.title).filter(Boolean);
  const characterOptions = noteCharacterNames.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join('');
  for (const id of ['relationFrom', 'relationTo']) {
    const sel = $(id);
    const current = sel.value;
    sel.innerHTML = characterOptions;
    if (noteCharacterNames.includes(current)) sel.value = current;
  }
  const legacyRelations = workRelations.filter((r) => !r.fromName && !r.toName && r.text);
  const legacyHtml = legacyRelations.length
    ? `<h3>旧形式の相関メモ</h3>` + legacyRelations.map((r) => `<div class="item"><span>${esc(r.text)}</span><button data-del="relations:${r.id}">削除</button></div>`).join('')
    : '';
  $('relationDetail').innerHTML = (state.currentCharacter
    ? `<p class="muted">${esc(state.currentCharacter)}の相関</p>` + (related.map((r) => {
        const other = r.fromName === state.currentCharacter ? r.toName : r.fromName;
        return `<div class="item"><span class="relation-name">${esc(other || '')}</span><span class="relation-label">${esc(r.label || r.text || '')}</span><button data-del="relations:${r.id}">削除</button></div>`;
      }).join('') || '<p class="muted">関わりのあるキャラクターはまだありません</p>')
    : '') + legacyHtml;
  const workProgress = state.progress.filter((pr) => state.currentWorkId === 0 ? pr.workId == null : pr.workId === state.currentWorkId);
  const total = state.chapters.filter((c) => state.currentWorkId === 0 ? c.workId == null : c.workId === state.currentWorkId)
    .reduce((a, c) => a + (c._chars ??= countChars(c.body)), 0);
  $('progressSummary').textContent = `この作品の累計 ${total}字 ／ 記録 ${workProgress.length}件`;
  $('progressList').innerHTML = [...workProgress].reverse()
    .map((p) => `<div class="item"><span>${esc(p.text)}</span><small>${esc(p.date)}</small></div>`).join('') || '<p class="muted">まだありません</p>';
  $('splitPdfAtBlank').checked = !!state.splitPdfAtBlank;
  $('pdfxExport').checked = !!state.pdfxExport;
  const imageKey = `${state.currentWorkId}|` + currentImages().map((i) => `${i.id}:${i.name}:${i.data.length}:${(i.preview || '').length}:${i.mono}:${i.workId}`).join('|');
  if (render._imageKey !== imageKey) {
    render._imageKey = imageKey;
    $('illustrationList').innerHTML = currentImages().map((img) =>
      `<div class="item image-item"><img alt="" src="${img.preview || img.data}"><span class="image-name">${esc(img.name)} <small>${img.width && img.height ? `${img.width}×${img.height} ` : ''}${img.workId === undefined ? '共通 ' : ''}${img.mono === true ? 'モノクロ（K版のみ） ' : img.mono === false ? 'カラー ' : '判定中… '}${img.format === 'psd' ? `PSD・${{ cmyk: 'CMYK', rgb: 'RGB', gray: 'グレースケール' }[img.colorMode] || ''}${img.iccName ? `・ICC: ${esc(img.iccName)}` : img.colorMode === 'cmyk' ? '・ICCなし' : ''} ` : ''}${Math.max(1, Math.round(img.data.length * 3 / 4 / 1024))}KB</small></span><button data-illus-insert="${img.id}" type="button">本文へ挿入</button><button data-illus-del="${img.id}" type="button">削除</button></div>`).join('')
      || '<p class="muted">この作品の挿絵はまだありません</p>';
    document.querySelectorAll('[data-illus-insert]').forEach((b) => b.onclick = () => {
      const img = (state.images || []).find((i) => i.id === Number(b.dataset.illusInsert));
      if (img) insertCommandLine(`[[挿絵:${img.name}]]`);
    });
    document.querySelectorAll('[data-illus-del]').forEach((b) => b.onclick = () => {
      const img = (state.images || []).find((i) => i.id === Number(b.dataset.illusDel));
      if (!img || !confirm(`挿絵「${img.name}」を削除しますか？（本文のコマンドは残り、PDF出力時にエラーになります）`)) return;
      state.images = state.images.filter((i) => i.id !== img.id);
      save(); render();
    });
  }
  document.querySelectorAll('[data-chapter]').forEach((b) => b.onclick = () => { state.currentChapterId = Number(b.dataset.chapter); save(); render(); });
  document.querySelectorAll('[data-note]').forEach((b) => b.onclick = () => { state.currentTimelineId = null; state.currentNoteId = Number(b.dataset.note); save(); render(); });
  document.querySelectorAll('[data-character]').forEach((b) => b.onclick = () => { state.currentCharacter = b.dataset.character; save(); render(); });
  document.querySelectorAll('[data-timeline]').forEach((b) => b.onclick = () => { state.currentTimelineId = Number(b.dataset.timeline); save(); render(); });
  document.querySelectorAll('[data-move]').forEach((b) => b.onclick = () => {
    const [id, dir] = b.dataset.move.split(':');
    const list = state.chapters.filter((c) => state.currentWorkId === 0 ? c.workId == null : c.workId === state.currentWorkId)
      .sort((a, b2) => (a.order ?? 0) - (b2.order ?? 0));
    const i = list.findIndex((c) => c.id === Number(id));
    const j = i + Number(dir);
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    list.forEach((c, k) => { c.order = k * 10; });
    save(); render();
  });
  document.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => {
    const [key, id] = b.dataset.edit.split(':');
    const item = state[key].find((i) => i.id === Number(id));
    if (!item) return;
    const next = prompt('編集', itemText(item));
    if (next === null || !next.trim()) return;
    item.text = next.trim();
    delete item.era; delete item.title; delete item.detail;
    delete item.fromName; delete item.toName; delete item.label;
    item.updatedAt = now();
    save(); render();
  });
  document.querySelectorAll('[data-del]').forEach((b) => b.onclick = () => {
    const [key, id] = b.dataset.del.split(':');
    state[key] = state[key].filter((i) => i.id !== Number(id)); save(); render();
  });
}

function switchTab(name) {
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('active', s.id === `tab-${name}`));
}

// ---------- actions ----------
function newWork(title = '新しい作品') {
  const w = { id: uid(), title, memo: '', colophon: null, createdAt: now(), updatedAt: now() };
  state.works.push(w); state.currentWorkId = w.id;
  newChapter('第一章', false);
  save(); render();
}
function newChapter(title = '新しい章', renderAfter = true) {
  if (!work() && state.currentWorkId !== 0) return;
  const wid = work() ? work().id : null;
  const order = state.chapters.filter((c) => c.workId === wid).length;
  const c = { id: uid(), workId: wid, title, body: '', synopsis: '', status: 'draft', memo: '', order, createdAt: now(), updatedAt: now() };
  state.chapters.push(c); state.currentChapterId = c.id;
  if (renderAfter) { save(); render(); }
}


function insertCommandLine(command) {
  if (!chapter()) { toast('先に章を選んでください'); return; }
  const ta = $('chapterBody');
  const pos = ta.selectionStart ?? ta.value.length;
  const before = ta.value.slice(0, pos);
  const after = ta.value.slice(pos);
  const prefix = before && !before.endsWith('\n') ? '\n' : '';
  const suffix = after.startsWith('\n') ? '' : '\n';
  ta.value = before + prefix + command + suffix + after;
  const cursor = (before + prefix + command + suffix).length;
  ta.focus(); ta.setSelectionRange(cursor, cursor);
  ta.dispatchEvent(new Event('input'));
}

async function resolveIllustrations(pages) {
  const cmykProfile = state.pdfxExport ? await loadCmykProfile() : null;
  const prepared = new Map();
  const out = [];
  for (const page of pages) {
    if (Array.isArray(page) || page.type !== 'illustration') { out.push(page); continue; }
    const img = (state.images || []).find((i) => i.name === page.name && i.workId === currentWorkKey())
      || (state.images || []).find((i) => i.name === page.name && i.workId === undefined);
    if (!img) throw new Error(`挿絵「${page.name}」が見つかりません。挿絵を登録するか、本文のコマンドを直してください`);
    if (!prepared.has(img.id)) prepared.set(img.id, await prepareIllustration(img.data, { cmykProfile }));
    out.push({ ...page, image: prepared.get(img.id) });
  }
  return out;
}

// Build and download the PDF, splitting at [[白紙]] pages when the setting
// is on. Returns how many files were downloaded.
async function downloadPdf(pages, baseName, buildOpts) {
  const segments = splitPages(pages, !!state.splitPdfAtBlank);
  // PDF/X-1a embeds the real Japan Color 2001 Coated profile (deflated
  // once here; buildVerticalPdf is synchronous).
  const pdfxProfile = state.pdfxExport ? await loadCmykProfile() : null;
  const pdfxProfileStream = pdfxProfile ? await deflateBytes(pdfxProfile.bytes) : null;
  if (!segments.length) throw new Error('出力するページがありません');
  for (let i = 0; i < segments.length; i++) {
    let opts = { ...buildOpts, pages: segments[i].pages, pageOffset: segments[i].pageOffset, pdfx: !!state.pdfxExport, pdfxProfile: pdfxProfile?.bytes || null, pdfxProfileStream };
    // Collect the used glyphs first (layout only — no subsetting or PDF
    // assembly), then subset the font and deflate it (CompressionStream
    // is async), then build once with the pre-deflated subset as
    // fontStream. Glyph IDs are preserved by the subset, so the build
    // draws exactly the same content. Without CompressionStream, skip
    // the pre-pass and let buildVerticalPdf subset it (uncompressed).
    if ('CompressionStream' in window) {
      const subset = subsetFontBytes(buildOpts.fontBytes, collectUsedGlyphs(opts));
      const subsetStream = await deflateBytes(subset);
      if (subsetStream) opts = { ...opts, fontBytes: subset, fontStream: subsetStream };
    }
    const pdf = buildVerticalPdf(opts);
    const name = segments.length > 1 ? `${baseName}-${i + 1}.pdf` : `${baseName}.pdf`;
    download(name, new Blob([pdf], { type: 'application/pdf' }));
    // Give the browser a moment between downloads so none are dropped.
    if (i + 1 < segments.length) await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return segments.length;
}

function bind() {
  document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => switchTab(b.dataset.tab));
  document.querySelectorAll('.subtabs button').forEach((b) => b.onclick = () => {
    document.querySelectorAll('.subtabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.sub').forEach((s) => s.classList.toggle('active', s.id === `sub-${b.dataset.sub}`));
  });
  $('workSelect').onchange = (e) => {
    state.currentWorkId = Number(e.target.value);
    state.currentChapterId = state.chapters.find((c) => state.currentWorkId === 0 ? c.workId == null : c.workId === state.currentWorkId)?.id ?? null;
    state.currentTimelineId = null; state.currentNoteId = null; save(); render();
  };
  $('newWorkBtn').onclick = () => newWork();
  $('deleteWorkBtn').onclick = () => {
    if (!work() || !confirm(`作品「${work().title}」を削除しますか？`)) return;
    const id = work().id;
    state.works = state.works.filter((w) => w.id !== id);
    state.chapters = state.chapters.filter((c) => c.workId !== id);
    state.notes = state.notes.filter((n) => n.workId !== id);
    state.timeline = state.timeline.filter((i) => i.workId !== id);
    state.relations = state.relations.filter((i) => i.workId !== id);
    state.images = (state.images || []).filter((i) => i.workId !== id);
    state.currentWorkId = state.works[0]?.id ?? null;
    state.currentChapterId = state.chapters.find((c) => c.workId === state.currentWorkId)?.id ?? null;
    save(); render();
  };
  $('workTitle').onchange = (e) => { if (work()) { work().title = e.target.value; work().updatedAt = now(); save(); render(); } };
  $('chapterSelect').onchange = (e) => { state.currentChapterId = Number(e.target.value); save(); render(); };
  $('newChapterBtn').onclick = () => newChapter();
  $('deleteChapterBtn').onclick = () => {
    if (!chapter() || !confirm(`章「${chapter().title}」を削除しますか？`)) return;
    state.chapters = state.chapters.filter((c) => c.id !== chapter().id);
    state.currentChapterId = state.chapters.find((c) => c.workId === state.currentWorkId)?.id ?? null;
    save(); render();
  };
  $('chapterTitle').oninput = (e) => { if (chapter()) { chapter().title = e.target.value; save(); } };
  $('chapterTitle').onchange = () => render();
  $('chapterBody').oninput = (e) => {
    if (!chapter()) return;
    chapter().body = e.target.value; chapter().updatedAt = now(); chapter()._chars = countChars(chapter().body);
    $('charCount').textContent = `${countChars(chapter().body)}字`; save();
  };
  const wrapSelection = (before, after) => {
    const ta = $('chapterBody');
    const { selectionStart: s, selectionEnd: e, value } = ta;
    const sel = value.slice(s, e) || '文字';
    ta.value = value.slice(0, s) + before + sel + after + value.slice(e);
    ta.focus(); ta.dispatchEvent(new Event('input'));
  };
  $('rubyBtn').onclick = () => wrapSelection('｜', '《るび》');
  $('boutenBtn').onclick = () => wrapSelection('《《', '》》');
  $('pageBreakBtn').onclick = () => insertCommandLine('[[改ページ]]');
  $('blankPageBtn').onclick = () => insertCommandLine('[[白紙]]');
  $('splitPdfAtBlank').onchange = (e) => { state.splitPdfAtBlank = e.target.checked; save(); };
  $('pdfxExport').onchange = (e) => { state.pdfxExport = e.target.checked; save(); };
  $('illustrationBtn').onclick = () => {
    const imgs = currentImages();
    if (!imgs.length) { toast('先に下の挿絵欄からPNGを保存してください'); document.getElementById('illustrationBox')?.scrollIntoView({ behavior: 'smooth' }); return; }
    if (imgs.length === 1) { insertCommandLine(`[[挿絵:${imgs[0].name}]]`); return; }
    const list = imgs.map((img, i) => `${i + 1}. ${img.name}`).join('\n');
    const answer = prompt(`挿入する挿絵の番号を選んでください\n${list}`);
    const img = imgs[Number(answer) - 1];
    if (img) insertCommandLine(`[[挿絵:${img.name}]]`);
  };
  $('illustrationFile').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const name = ($('illustrationName').value.trim() || file.name.replace(/\.png$/i, '')).trim();
      if (!name || /[\[\]\n]/.test(name)) { toast('挿絵の名前に [ ] や改行は使えません'); return; }
      // PNG only (PSD acceptance removed in ver.1.37; illustrations
      // registered from PSD before that still export as stored).
      if (bytes.length >= 4 && String.fromCharCode(...bytes.subarray(0, 4)) === '8BPS') {
        toast('PSDは受け付けていません。sRGB（IEC61966-2.1）のPNGで書き出してください');
        return;
      }
      const png = parsePng(bytes);
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('画像を読み込めませんでした'));
        reader.readAsDataURL(file);
      });
      const record = {
        data, preview: null, width: png.width, height: png.height,
        format: 'png', colorMode: null, iccName: null,
      };
      let detail = 'PNG';
      record.workId = currentWorkKey();
      record.mono = await judgeMonochrome(record.data);
      detail += record.mono ? '・モノクロ（K版のみ）' : '・カラー';
      state.images = state.images || [];
      const existing = state.images.find((i) => i.name === name && i.workId === record.workId)
        || state.images.find((i) => i.name === name && i.workId === undefined);
      if (existing) {
        if (!confirm(existing.workId === undefined && record.workId !== null
          ? `挿絵「${name}」は全作品共通で登録されています。この作品用に置き換えますか？`
          : `挿絵「${name}」は既にあります。置き換えますか？`)) return;
        Object.assign(existing, record, { updatedAt: now() });
        if (!record.preview) delete existing.preview;
        if (!record.colorMode) delete existing.colorMode;
        if (!record.iccName) delete existing.iccName;
      } else {
        const image = { id: uid(), name, ...record, createdAt: now(), updatedAt: now() };
        if (!image.preview) delete image.preview;
        if (!image.colorMode) delete image.colorMode;
        if (!image.iccName) delete image.iccName;
        state.images.push(image);
      }
      $('illustrationName').value = '';
      save(); render();
      toast(`挿絵「${name}」（${record.width}×${record.height}・${detail}）を保存しました`);
    } catch (err) { toast(`挿絵を保存できませんでした: ${err.message}`); }
  };
  $('noteCategory').onchange = () => { state.currentTimelineId = null; state.currentNoteId = null; render(); };
  $('newNoteBtn').onclick = () => {
    if (!work() && state.currentWorkId !== 0) return;
    const n = { id: uid(), workId: work() ? work().id : null, category: $('noteCategory').value, title: '新しいメモ', body: '', createdAt: now(), updatedAt: now() };
    state.notes.push(n); state.currentTimelineId = null; state.currentNoteId = n.id; save(); render();
  };
  $('saveNoteBtn').onclick = () => {
    if (!note()) { toast('先にメモを選んでください'); return; }
    note().title = $('noteTitle').value; note().body = $('noteBody').value; note().updatedAt = now();
    save(); render(); toast('メモを保存しました');
  };
  $('deleteNoteBtn').onclick = () => {
    if (!note() || !confirm('このメモを削除しますか？')) return;
    state.notes = state.notes.filter((n) => n.id !== note().id);
    state.currentTimelineId = null; state.currentNoteId = null; save(); render();
  };
  const addItem = (key, inputId) => () => {
    const text = $(inputId).value.trim();
    if (!text) return;
    state[key].push({ id: uid(), workId: state.currentWorkId === 0 ? null : work()?.id ?? null, text, createdAt: now() });
    $(inputId).value = ''; save(); render();
  };
  $('newTimelineBtn').onclick = () => {
    const t = { id: uid(), workId: state.currentWorkId === 0 ? null : work()?.id ?? null, title: '新しい出来事', body: '', createdAt: now(), updatedAt: now() };
    state.timeline.push(t); state.currentTimelineId = t.id; save(); render();
  };
  $('saveTimelineBtn').onclick = () => {
    if (!timelineItem()) { toast('先に年表を選んでください'); return; }
    timelineItem().title = $('timelineTitle').value;
    timelineItem().body = $('timelineBody').value;
    delete timelineItem().text; delete timelineItem().detail; delete timelineItem().era;
    timelineItem().updatedAt = now();
    save(); render(); toast('年表を保存しました');
  };
  $('deleteTimelineBtn').onclick = () => {
    if (!timelineItem() || !confirm('この年表を削除しますか？')) return;
    state.timeline = state.timeline.filter((t) => t.id !== timelineItem().id);
    state.currentTimelineId = null; save(); render();
  };
  $('addRelationBtn').onclick = () => {
    const fromName = $('relationFrom').value.trim();
    const toName = $('relationTo').value.trim();
    const label = $('relationLabel').value.trim();
    if (!fromName || !toName) { toast('キャラクターを2人入れてください'); return; }
    state.relations.push({ id: uid(), workId: state.currentWorkId === 0 ? null : work()?.id ?? null, fromName, toName, label, createdAt: now(), updatedAt: now() });
    state.currentCharacter = fromName;
    $('relationFrom').value = ''; $('relationTo').value = ''; $('relationLabel').value = '';
    save(); render();
  };
  $('addProgressBtn').onclick = () => {
    const text = $('progressText').value.trim();
    if (!text) return;
    state.progress.push({ id: uid(), workId: state.currentWorkId === 0 ? null : work()?.id ?? null, date: new Date().toISOString().slice(0, 10), text, createdAt: now() });
    $('progressText').value = ''; save(); render();
  };
  $('chapterSynopsis').oninput = (e) => { if (chapter()) { chapter().synopsis = e.target.value; save(); } };
  $('chapterStatus').onchange = (e) => { if (chapter()) { chapter().status = e.target.value; save(); } };
  $('chapterMemo').oninput = (e) => { if (chapter()) { chapter().memo = e.target.value; save(); } };
  $('workMemo').oninput = (e) => { if (work()) { work().memo = e.target.value; save(); } };
  const coloField = (id, apply) => { $(id).oninput = (e) => { if (!work()) return; work().colophon = work().colophon || {}; apply(e.target.value); save(); }; };
  coloField('colophonSubtitle', (v) => { work().colophon.subtitle = v; });
  coloField('noticePageText', (v) => { work().colophon.noticePageText = v; });
  coloField('freeNotice', (v) => { work().colophon.freeNotice = v; });
  const addColoRow = (key, row) => () => {
    if (!work()) return;
    work().colophon = work().colophon || {};
    work().colophon[key] = work().colophon[key] || [];
    work().colophon[key].push(row);
    save(); render();
  };
  $('addIssueBtn').onclick = addColoRow('issues', { date: '', note: '' });
  $('addPublishBtn').onclick = addColoRow('publishRows', { label: '', value: '' });
  $('addContactBtn').onclick = addColoRow('contactRows', { label: '', value: '' });
  $('syncConnectBtn').onclick = async () => {
    try { setSyncAppKey($('dropboxAppKey').value); await syncConnect(); }
    catch (err) { toast(err.message); }
  };
  $('syncUploadBtn').onclick = async () => {
    if (!syncConnected()) { toast('先にDropboxに接続してください'); return; }
    if (syncBusy) return;
    syncBusy = true; $('syncUploadBtn').disabled = true; $('syncDownloadBtn').disabled = true;
    try {
      const remote = await syncDownload();
      const storedRev = localStorage.getItem('subdesk-sync-rev') || null;
      if (remote && remote.rev !== storedRev) {
        if (!confirm('Dropbox側がこの端末の知らない間に更新されています。この端末のデータで上書きしますか？')) return;
        if (remote.rev) localStorage.setItem('subdesk-sync-rev', remote.rev);
      }
      syncReady = true;
      await uploadSync(true);
    } catch (err) { toast(err.message); }
    finally { syncBusy = false; $('syncUploadBtn').disabled = false; $('syncDownloadBtn').disabled = false; renderSyncState(); }
  };
  $('syncDownloadBtn').onclick = async () => {
    if (!syncConnected()) { toast('先にDropboxに接続してください'); return; }
    if (syncBusy) return;
    syncBusy = true; $('syncUploadBtn').disabled = true; $('syncDownloadBtn').disabled = true;
    clearTimeout(syncTimer); syncTimer = null; syncReady = false;
    try {
      await uploadQueue;
      const remote = await syncDownload();
      if (!remote) { toast('Dropbox側にデータがありません'); return; }
      if (!confirm('Dropbox側のデータを取り込んで、この端末のデータを上書きしますか？')) return;
      await importRemoteState(remote.data);
      if (remote.rev) localStorage.setItem('subdesk-sync-rev', remote.rev);
      if (remote.data.exportedAt) {
        localStorage.setItem('subdesk-last-sync-at', remote.data.exportedAt);
        localStorage.setItem('subdesk-local-changed-at', remote.data.exportedAt);
      }
      syncReady = true;
      render();
      toast('Dropboxから読み込みました');
    } catch (err) { toast(err.message); }
    finally { syncBusy = false; $('syncUploadBtn').disabled = false; $('syncDownloadBtn').disabled = false; renderSyncState(); }
  };
  $('syncDisconnectBtn').onclick = () => { syncDisconnect(); renderSyncState(); toast('Dropboxの接続を切りました'); };
  $('sizeBox').addEventListener('toggle', (e) => { if (e.target.open) renderSizeBreakdown(); });
  $('exportBtn').onclick = async () => {
    try {
      const data = { schemaVersion: SCHEMA_VERSION, exportedAt: now(), state };
      download(`subdesk-backup-${new Date().toISOString().slice(0,10)}.zip`, await packData(data));
      toast('全データを書き出しました');
    } catch (err) { toast(`書き出せませんでした: ${err.message}`); }
  };
  $('importFile').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const data = await unpackData(new Uint8Array(await file.arrayBuffer()));
      const validated = validateState(data);
      if (!confirm(dbBlocked
        ? '保存データを読み込めない状態です。このバックアップで復元しますか？　保存に成功するまで復元完了にはなりません。'
        : '読み込むと現在のデータを置き換えます。よろしいですか？')) return;
      state = validated;
      try {
        await writeState(state);
      } catch (err) {
        dbBlocked = true;
        $('saveState').textContent = '復元できませんでした';
        render();
        toast(`読み込んだデータを保存できませんでした: ${err.message}。まだ復元できていません。書き出しで退避してください`);
        return;
      }
      dbBlocked = false;
      $('saveState').textContent = '保存済み';
      render(); toast('読み込みました');
    } catch (err) { toast(`読み込めませんでした: ${err.message}`); }
    e.target.value = '';
  };
  $('txtBtn').onclick = () => {
    if (!chapter()) return;
    download(`${work()?.title || '作品'}-${chapter().title || '章'}.txt`,
      new Blob([`${chapter().title}\n\n${chapter().body}\n`], { type: 'text/plain;charset=utf-8' }));
  };
  const workChapters = () => state.chapters
    .filter((c) => state.currentWorkId === 0 ? c.workId == null : c.workId === state.currentWorkId)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  $('workTxtBtn').onclick = () => {
    const chs = workChapters();
    if (!chs.length) { toast('章がありません'); return; }
    const text = `${work()?.title || '作品'}\n\n` + chs.map((c) => `${c.title || '（無題の章）'}\n\n${c.body || ''}`).join('\n\n\n') + '\n';
    download(`${work()?.title || '作品'}-全文.txt`, new Blob([text], { type: 'text/plain;charset=utf-8' }));
    toast('作品全体を書き出しました');
  };
  $('workPdfBtn').onclick = async () => {
    const chs = workChapters();
    if (!chs.length) { toast('章がありません'); return; }
    toast('PDFを生成しています…');
    try {
      const { fontBytes, font } = await loadFont();
      const colo = work()?.colophon || {};
      const front = colo.noticePageText ? [{ type: 'notice', text: colo.noticePageText }, { type: 'blank' }] : [];
      const bodyPages = chs.flatMap((c) => layoutBody(c.body || '　', c.title || '', font)
        .map((entry) => Array.isArray(entry)
          ? { columns: entry, chapterTitle: c.title || '' }
          : { ...entry, chapterTitle: c.title || '' }));
      const lines = colophonLines(work());
      const tocWidth = Math.min((pageSize() === 'B6' ? 134 : 111) * 2.83465 - 38 * 2.83465, 74 * 2.83465);
      const tocTextWidth = (t, size) => [...t].reduce((a, ch) => a + (font.advances[font.cmap.get(ch.codePointAt(0)) ?? 0] / font.unitsPerEm) * size, 0);
      const tocLineCount = (c) => {
        const title = c.title || '（無題の章）';
        const maxWidth = tocWidth - tocTextWidth('999', 10) - 14;
        let lines = 1, cur = '';
        for (const ch of title) {
          if (cur && tocTextWidth(cur + ch, 10) > maxWidth) { lines++; cur = ch; }
          else cur += ch;
        }
        return lines;
      };
      const tocGroups = [[]];
      for (const c of chs) {
        const cur = tocGroups[tocGroups.length - 1];
        if (cur.length && cur.reduce((a, x) => a + tocLineCount(x), 0) + tocLineCount(c) > 16) tocGroups.push([]);
        tocGroups[tocGroups.length - 1].push(c);
      }
      const tocCount = tocGroups.length;
      let cursor = front.length + tocCount;
      const entries = chs.map((c) => {
        const count = layoutBody(c.body || '　', c.title || '', font).length;
        const entry = { title: c.title || '（無題の章）', page: cursor + 1 };
        cursor += count;
        return entry;
      });
      const tocPages = [];
      let entryIndex = 0;
      for (let i = 0; i < tocCount; i++) {
        const group = tocGroups[i];
        tocPages.push({ type: 'toc', workTitle: i === 0 ? (work()?.title || '') : '', workSubtitle: i === 0 ? (work()?.colophon?.subtitle || '') : '', entries: entries.slice(entryIndex, entryIndex + group.length) });
        entryIndex += group.length;
      }
      const pages = await resolveIllustrations([...front, ...tocPages, ...bodyPages, { type: 'colophon', lines }]);
      const count = await downloadPdf(pages, `${work()?.title || '作品'}-全文`,
        { fontBytes, font, workTitle: work()?.title || '', pageSize: pageSize() });
      toast(count > 1 ? `作品全体の縦書きPDFを${count}分割して出力しました` : '作品全体の縦書きPDFを出力しました');
      releaseFont();
    } catch (err) { toast(`PDF生成に失敗しました: ${err.message}`); }
  };
  $('pdfBtn').onclick = async () => {
    if (!chapter()) return;
    toast('PDFを生成しています…');
    try {
      const { fontBytes, font } = await loadFont();
      const pages = await resolveIllustrations(layoutBody(chapter().body || '　', chapter().title || '', font));
      const count = await downloadPdf(pages, `${work()?.title || '作品'}-${chapter().title || '章'}`,
        { fontBytes, font, chapterTitle: chapter().title || '', workTitle: work()?.title || '', pageSize: pageSize() });
      toast(count > 1 ? `縦書きPDFを${count}分割して出力しました` : '縦書きPDFを出力しました');
      releaseFont();
    } catch (err) { toast(`PDF生成に失敗しました: ${err.message}`); }
  };
}

async function init() {
  bind();
  renderSyncState();
  try { if (await syncHandleRedirect()) toast('Dropboxに接続しました'); } catch (err) { toast(err.message); }
  renderSyncState();
  let saved = null;
  try {
    saved = await loadState();
  } catch (err) {
    dbBlocked = true;
    $('saveState').textContent = '保存データを読み込めませんでした';
    toast(`保存データを読み込めませんでした: ${err.message}。上書きを避けるため編集と保存を止めています。バックアップの読み込みで復元できます`);
    render();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
    return;
  }
  if (saved) {
    try {
      state = validateState(saved);
    } catch (err) {
      dbBlocked = true;
      $('saveState').textContent = '保存データが壊れています';
      toast(`保存データの検証に失敗しました: ${err.message}。上書きを避けるため編集と保存を止めています。バックアップの読み込みで復元できます`);
      render();
      if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
      return;
    }
  }
  if (saved && !localStorage.getItem('subdesk-edited') && !localStorage.getItem('subdesk-initial-sample')) {
    // Data saved before the edited flag existed: treat conservatively.
    localStorage.setItem('subdesk-edited', '1');
  }
  if (!state.works.length) {
    suppressEditedFlag = true;
    localStorage.setItem('subdesk-initial-sample', '1');
    newWork('はじめの作品');
    if (chapter()) chapter().body = '　ここに本文を書きます。｜黄昏《たそがれ》のルビや《《傍点》》も使えます。';
    save();
    suppressEditedFlag = false;
  }
  render();
  renderSyncState();
  downloadSyncIfNewer();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();

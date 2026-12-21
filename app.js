import { parseTtfCmap, layoutVertical, buildVerticalPdf } from './vertical-pdf.js';

const DB_NAME = 'subdesk-standalone';
const STORE = 'state';
const SCHEMA_VERSION = 1;

const emptyState = () => ({
  schemaVersion: SCHEMA_VERSION,
  works: [], chapters: [], notes: [], timeline: [], relations: [], progress: [],
  currentWorkId: null, currentChapterId: null, currentNoteId: null,
  nextId: 1,
});

let state = emptyState();
const $ = (id) => document.getElementById(id);
const now = () => new Date().toISOString();
const uid = () => state.nextId++;
const work = () => state.works.find((w) => w.id === state.currentWorkId) || null;
const chapter = () => state.chapters.find((c) => c.id === state.currentChapterId) || null;
const note = () => state.notes.find((n) => n.id === state.currentNoteId) || null;

function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2200);
}

// ---------- IndexedDB ----------
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function loadState() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get('main');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}
let saveTimer = null;
let saveQueue = Promise.resolve();
let dbBlocked = false;
async function writeState() {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(JSON.parse(JSON.stringify(state, (k, v) => k === '_chars' ? undefined : v)), 'main');
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('保存が中断されました'));
  });
  db.close();
}
function flushSave() {
  if (dbBlocked) return Promise.resolve();
  clearTimeout(saveTimer); saveTimer = null;
  saveQueue = saveQueue.then(writeState).then(() => {
    const t = new Date();
    $('saveState').textContent = `保存済み ${String(t.getHours()).padStart(2,'0')}:${String(t.getMinutes()).padStart(2,'0')}`;
  }).catch((err) => {
    $('saveState').textContent = '保存に失敗しました';
    toast(`保存に失敗しました: ${err.message}。JSON書き出しで退避してください`);
  });
  return saveQueue;
}
function save() {
  if (dbBlocked) { $('saveState').textContent = '保存できません'; return; }
  $('saveState').textContent = '未保存…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 1000);
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });
window.addEventListener('pagehide', () => flushSave());

// ---------- backup validation ----------
function validateState(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('形式が違います');
  // Accept both the wrapped form {schemaVersion, exportedAt, state} and the legacy flat form.
  const st = (data.state && typeof data.state === 'object') ? data.state : data;
  for (const version of [data.schemaVersion, st.schemaVersion]) {
    if (version !== undefined && version !== SCHEMA_VERSION) throw new Error(`未対応の版です（schemaVersion: ${version}）`);
  }
  for (const key of ['works','chapters','notes','timeline','relations','progress']) {
    if (!Array.isArray(st[key])) throw new Error(`${key} がありません`);
    for (const item of st[key]) {
      if (!item || typeof item !== 'object' || !Number.isInteger(item.id) || item.id <= 0) throw new Error(`${key} の項目が不正です`);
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
    if (pr.date !== undefined && (typeof pr.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(pr.date))) throw new Error('進捗の日付が不正です');
  }
  if (st.currentWorkId != null && st.currentWorkId !== 0 && !workIds.has(st.currentWorkId)) throw new Error('現在の作品参照が不正です');
  if (st.currentChapterId != null && !st.chapters.some((c) => c.id === st.currentChapterId)) throw new Error('現在の章参照が不正です');
  if (st.currentNoteId != null && !st.notes.some((n) => n.id === st.currentNoteId)) throw new Error('現在のメモ参照が不正です');
  if (st.nextId !== undefined && !Number.isSafeInteger(st.nextId)) throw new Error('nextId が不正です');
  const maxId = Math.max(0, ...['works','chapters','notes','timeline','relations','progress'].flatMap((k) => st[k].map((i) => i.id)));
  // IDs may overlap across collections in migrated data; uid() uses one shared
  // counter, so keeping nextId above every existing ID prevents new collisions.
  const nextId = (Number.isSafeInteger(st.nextId) && st.nextId > maxId) ? st.nextId : maxId + 1;
  return { ...emptyState(), ...st, schemaVersion: SCHEMA_VERSION, nextId };
}

// ---------- helpers ----------
export function countChars(text) {
  return [...String(text ?? '').replace(/｜([^《]+)《[^》]*》/g, '$1')
    .replace(/([一-鿿々]+)《[^》]*》/g, '$1')
    .replace(/《《([^》]+)》》/g, '$1')].filter((c) => c !== '\n').length;
}
function download(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// ---------- render ----------
const NOTICE_PRESETS = [
  ['no-repost', '本誌の無断転載・複製・アップロードを禁じます。'],
  ['unofficial', '本誌は個人が制作した非公式の二次創作です。原作者・出版社・公式とは一切関係ありません。'],
  ['no-online', '本誌の内容の一部または全部を、インターネット上に公開することを禁じます。'],
  ['no-resale', 'ネットオークションやフリマアプリへの出品など、本誌の転売行為はお断りします。'],
  ['disposal', '手放す際は、一般の方の目に触れないようにしたうえで可燃ゴミとして処分してください。'],
  ['no-repost-en', 'Do not repost, reproduce, or upload this book without permission.'],
];
const ADULT_NOTICES = ['本誌は成人向け（R18）作品です。18歳未満の方の閲覧・購入はお断りします。', 'This book contains adult content. Not for readers under 18.'];
function render() {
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
    .map((i) => `<div class="item"><span>${esc(itemText(i))}</span><button data-del="${key}:${i.id}">削除</button></div>`).join('') || '<p class="muted">まだありません</p>';
  $('timelineList').innerHTML = list(state.timeline, 'timeline');
  $('relationList').innerHTML = list(state.relations, 'relations');
  const total = state.chapters.reduce((a, c) => a + (c._chars ??= countChars(c.body)), 0);
  $('progressSummary').textContent = `累計 ${total}字 ／ 記録 ${state.progress.length}件`;
  $('progressList').innerHTML = [...state.progress].reverse()
    .map((p) => `<div class="item"><span>${esc(p.text)}</span><small>${esc(p.date)}</small></div>`).join('') || '<p class="muted">まだありません</p>';
  document.querySelectorAll('[data-chapter]').forEach((b) => b.onclick = () => { state.currentChapterId = Number(b.dataset.chapter); save(); render(); });
  document.querySelectorAll('[data-note]').forEach((b) => b.onclick = () => { state.currentNoteId = Number(b.dataset.note); save(); render(); });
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

async function deflateBytes(bytes) {
  if (!('CompressionStream' in window)) return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
let fontCache = null;
async function loadFont() {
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

function bind() {
  document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => switchTab(b.dataset.tab));
  document.querySelectorAll('.subtabs button').forEach((b) => b.onclick = () => {
    document.querySelectorAll('.subtabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.sub').forEach((s) => s.classList.toggle('active', s.id === `sub-${b.dataset.sub}`));
  });
  $('workSelect').onchange = (e) => {
    state.currentWorkId = Number(e.target.value);
    state.currentChapterId = state.chapters.find((c) => state.currentWorkId === 0 ? c.workId == null : c.workId === state.currentWorkId)?.id ?? null;
    state.currentNoteId = null; save(); render();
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
  $('noteCategory').onchange = () => { state.currentNoteId = null; render(); };
  $('newNoteBtn').onclick = () => {
    if (!work() && state.currentWorkId !== 0) return;
    const n = { id: uid(), workId: work() ? work().id : null, category: $('noteCategory').value, title: '新しいメモ', body: '', createdAt: now(), updatedAt: now() };
    state.notes.push(n); state.currentNoteId = n.id; save(); render();
  };
  $('saveNoteBtn').onclick = () => {
    if (!note()) { toast('先にメモを選んでください'); return; }
    note().title = $('noteTitle').value; note().body = $('noteBody').value; note().updatedAt = now();
    save(); render(); toast('メモを保存しました');
  };
  $('deleteNoteBtn').onclick = () => {
    if (!note() || !confirm('このメモを削除しますか？')) return;
    state.notes = state.notes.filter((n) => n.id !== note().id);
    state.currentNoteId = null; save(); render();
  };
  const addItem = (key, inputId) => () => {
    const text = $(inputId).value.trim();
    if (!text || !work()) return;
    state[key].push({ id: uid(), workId: work().id, text, createdAt: now() });
    $(inputId).value = ''; save(); render();
  };
  $('addTimelineBtn').onclick = addItem('timeline', 'timelineText');
  $('addRelationBtn').onclick = addItem('relations', 'relationText');
  $('addProgressBtn').onclick = () => {
    const text = $('progressText').value.trim();
    if (!text) return;
    state.progress.push({ id: uid(), date: new Date().toISOString().slice(0, 10), text, createdAt: now() });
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
  $('exportBtn').onclick = () => {
    const data = { schemaVersion: SCHEMA_VERSION, exportedAt: now(), state: JSON.parse(JSON.stringify(state, (k, v) => k === '_chars' ? undefined : v)) };
    download(`subdesk-backup-${new Date().toISOString().slice(0,10)}.json`,
      new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    toast('全データを書き出しました');
  };
  $('importFile').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const validated = validateState(data);
      if (!confirm(dbBlocked
        ? '保存データを読み込めない状態です。このバックアップで復元しますか？　保存に成功するまで復元完了にはなりません。'
        : '読み込むと現在のデータを置き換えます。よろしいですか？')) return;
      state = validated;
      try {
        await writeState();
      } catch (err) {
        dbBlocked = true;
        $('saveState').textContent = '復元できませんでした';
        render();
        toast(`読み込んだデータを保存できませんでした: ${err.message}。まだ復元できていません。JSON書き出しで退避してください`);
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
      const { fontBytes, font, fontStream } = await loadFont();
      const colo = work()?.colophon || {};
      const front = colo.noticePageText ? [{ type: 'notice', text: colo.noticePageText }, { type: 'blank' }] : [];
      const bodyPages = chs.flatMap((c) => layoutVertical(c.body || '　', { charsPerColumn: 40, columnsPerPage: 15, chapterTitle: c.title || '' })
        .map((columns) => ({ columns, chapterTitle: c.title || '' })));
      const lines = [{ text: work()?.title || '', size: 16, gap: 10 }];
      if (colo.subtitle) lines.push({ text: colo.subtitle, size: 12.5, gap: 19 });
      lines.push({ text: '' });
      for (const issue of colo.issues || []) if (issue.date || issue.note) lines.push({ text: [issue.date, issue.note].filter(Boolean).join('　') });
      const publishRows = (colo.publishRows || []).filter((r) => r.value);
      if (publishRows.length) for (const row of publishRows) lines.push({ text: `${row.label}　${row.value}` });
      else {
        if (work()?.author) lines.push({ text: `著者　${work().author}` });
        if (work()?.publisher) lines.push({ text: `発行　${work().publisher}` });
      }
      const contactRows = (colo.contactRows || []).filter((r) => r.value);
      if (contactRows.length) for (const row of contactRows) lines.push({ text: `${row.label}　${row.value}` });
      else if (work()?.contact) lines.push({ text: `連絡先　${work().contact}` });
      for (const [id, text] of NOTICE_PRESETS) if ((colo.notices || []).includes(id)) lines.push({ text, size: 9.5 });
      for (const n of colo.notices || []) if (n && !NOTICE_PRESETS.some(([id]) => id === n)) lines.push({ text: n, size: 9.5 });
      if (colo.adult) for (const text of ADULT_NOTICES) lines.push({ text, size: 9.5 });
      for (const text of String(colo.freeNotice || '').split('\n')) if (text.trim()) lines.push({ text: text.trim(), size: 9.5 });
      const perTocPage = 16;
      const tocCount = Math.max(1, Math.ceil(chs.length / perTocPage));
      let cursor = front.length + tocCount;
      const entries = chs.map((c) => {
        const count = layoutVertical(c.body || '　', { charsPerColumn: 40, columnsPerPage: 15, chapterTitle: c.title || '' }).length;
        const entry = { title: c.title || '（無題の章）', page: cursor + 1 };
        cursor += count;
        return entry;
      });
      const tocPages = [];
      for (let i = 0; i < tocCount; i++) {
        tocPages.push({ type: 'toc', workTitle: i === 0 ? (work()?.title || '') : '', entries: entries.slice(i * perTocPage, (i + 1) * perTocPage) });
      }
      const pages = [...front, ...tocPages, ...bodyPages, { type: 'colophon', lines }];
      const pdf = buildVerticalPdf({ fontBytes, font, fontStream, pages, workTitle: work()?.title || '' });
      download(`${work()?.title || '作品'}-全文.pdf`, new Blob([pdf], { type: 'application/pdf' }));
      toast('作品全体の縦書きPDFを出力しました');
      fontCache = null;
    } catch (err) { toast(`PDF生成に失敗しました: ${err.message}`); }
  };
  $('pdfBtn').onclick = async () => {
    if (!chapter()) return;
    toast('PDFを生成しています…');
    try {
      const { fontBytes, font, fontStream } = await loadFont();
      const pages = layoutVertical(chapter().body || '　', { charsPerColumn: 40, columnsPerPage: 15, chapterTitle: chapter().title || '' });
      const pdf = buildVerticalPdf({ fontBytes, font, fontStream, pages,
        chapterTitle: chapter().title || '', workTitle: work()?.title || '' });
      download(`${work()?.title || '作品'}-${chapter().title || '章'}.pdf`,
        new Blob([pdf], { type: 'application/pdf' }));
      toast('縦書きPDFを出力しました');
      fontCache = null;
    } catch (err) { toast(`PDF生成に失敗しました: ${err.message}`); }
  };
}

async function init() {
  bind();
  let saved = null;
  try {
    saved = await loadState();
  } catch (err) {
    dbBlocked = true;
    $('saveState').textContent = '保存データを読み込めませんでした';
    toast(`保存データを読み込めませんでした: ${err.message}。上書きを避けるため編集と保存を止めています。バックアップJSONの読み込みで復元できます`);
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
      toast(`保存データの検証に失敗しました: ${err.message}。上書きを避けるため編集と保存を止めています。バックアップJSONの読み込みで復元できます`);
      render();
      if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
      return;
    }
  }
  if (!state.works.length) {
    newWork('はじめの作品');
    if (chapter()) chapter().body = '　ここに本文を書きます。｜黄昏《たそがれ》のルビや《《傍点》》も使えます。';
    save();
  }
  render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();

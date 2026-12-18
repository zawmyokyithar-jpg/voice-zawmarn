/* Zaw Marn Voice — UI state, microphone, storage and worker messaging. */

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('zmv:' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('zmv:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

/* ───────────── Voices ─────────────
 * Nara Mini v1 ships four adult voices. Child/cartoon voices are pitch effects on top of them.
 */
const nara = (id, name, base, semitones, icon, note, group, tempo = 1) =>
  ({ id, name, icon, note, group, engine: 'nara', key: base, base, semitones, tempo });
const kk = (id, name, icon, note) =>
  ({ id, name, icon, note, group: 'en', engine: 'kokoro', kokoroVoice: id, semitones: 0 });

// Styles are pitch/tempo variations of the four Nara voices, not separate trained voices.
const BUILTIN = [
  nara('khinnwe', 'ခင်နွယ်', 'thazin', 0, '👩', 'ပုံမှန်', 'f'),
  nara('nwayoo', 'နွေဦး', 'shoon', 0, '👩‍💼', 'ပုံမှန်', 'f'),
  nara('f_clear', 'ကြည်လင်သံ', 'shoon', 1.5, '💧', 'ကြည်လင်', 'f'),
  nara('f_soft', 'နူးညံ့သံ', 'thazin', -1, '🌸', 'နူးညံ့', 'f', 0.93),
  nara('f_young', 'ငယ်ရွယ်သံ', 'shoon', 3.5, '🎀', 'ငယ်ရွယ်', 'f', 1.05),
  nara('f_low', 'အနိမ့်သံ', 'thazin', -3, '🌙', 'အနိမ့်', 'f'),
  nara('thura', 'သူရ', 'htet-myat', 0, '👨', 'ပုံမှန်', 'm'),
  nara('koman', 'ကိုမာန်', 'ko-banyar', 0, '🧔', 'ပုံမှန်', 'm'),
  nara('m_proud', 'မာနသံ', 'htet-myat', 1, '🦁', 'မာနကြီး', 'm', 1.04),
  nara('m_deep', 'အသံနက်', 'ko-banyar', -4, '🌑', 'နက်ရှိုင်း', 'm', 0.96),
  nara('m_mature', 'ရင့်ကျတ်သံ', 'htet-myat', -2, '🎻', 'ရင့်ကျတ်', 'm', 0.92),
  nara('chocho', 'ချိုချိုကလေးမလေး', 'shoon', 4, '👧', 'ကလေးမလေး', 'kids'),
  nara('myamya', 'မြမြကလေး', 'thazin', 3, '🧒', 'ကလေး', 'kids'),
  nara('duck', 'ဘဲကလေး', 'shoon', 8, '🦆', 'ကာတွန်း', 'kids'),
  kk('af_heart', 'Heart', '🌸', 'English · female'),
  kk('am_michael', 'Michael', '🎙️', 'English · male'),
];
const PREVIEW = {
  nara: 'မြန်မာစကားကို မြန်မာလိုပီသစွာ အခမဲ့ကူးပြောင်းပေးမှာ ဖြစ်ပါတယ်။',
  kokoro: 'Hello, this is a preview of my voice.',
};

let custom = [];
const voices = () => [...BUILTIN, ...custom];
let selected = store.get('voice', 'khinnwe');

const voiceById = (id) => voices().find((v) => v.id === id) || BUILTIN[3];

/* ───────────── Custom profiles (IndexedDB) ───────────── */

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('zmv-profiles', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('p', { keyPath: 'id' });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('p', mode);
      const req = fn(tx.objectStore('p'));
      tx.oncomplete = () => { open.result.close(); resolve(req.result); };
      tx.onerror = () => { open.result.close(); reject(tx.error); };
    };
  });
}

/* ───────────── Worker ───────────── */

let worker;
const jobs = new Map();
let jobId = 0;

let helpers = []; // extra single-thread workers, started for long texts (see poolTTS)
let helperTimer;
const HELPER_IDLE_MS = 180000;
function terminateHelpers() {
  clearTimeout(helperTimer);
  helpers.forEach((h) => h.terminate());
  helpers = [];
  jobs.forEach((j, id) => { if (j.onUnit) jobs.delete(id); });
}

function startWorker() {
  terminateHelpers();
  worker = spawn($('#threads').checked ? 'multi-thread' : 'single-thread');
}

function spawn(name) {
  const w = new Worker('worker.js', { type: 'module', name });
  w.onmessage = ({ data }) => {
    if (data.type === 'download') return showDownload(data);
    if (data.type === 'warn') return toast(data.message);
    const job = jobs.get(data.id);
    if (!job) return;
    if (data.type === 'progress') return job.onProgress?.(data);
    if (data.type === 'unit') return job.onUnit?.(data);
    if (data.type === 'chunk') return playChunk(data.pcm);
    jobs.delete(data.id);
    data.type === 'done' ? job.resolve(data) : job.reject(new Error(data.message));
  };
  w.onerror = (e) => {
    jobs.forEach((j) => j.reject(new Error(e.message || 'Worker failed to start')));
    jobs.clear();
  };
  return w;
}

/* Play sentences as soon as they are rendered. */
let live = null;
function openLive() {
  stopLive();
  live = { ctx: new AudioContext(), next: 0, queue: [], started: false, finished: false };
  live.ctx.resume();
}
function scheduleChunk(pcm) {
  const { ctx } = live;
  const buf = ctx.createBuffer(1, pcm.length, 24000);
  buf.copyToChannel(pcm, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  const at = Math.max(live.next, ctx.currentTime + 0.05);
  src.start(at);
  live.next = at + buf.duration;
  $('#stop-live').classList.remove('hidden');
  src.onended = () => {
    if (live?.ctx === ctx && ctx.currentTime >= live.next - 0.1) $('#stop-live').classList.add('hidden');
  };
}
/* Rendering can be slower than speech. Starting at once would leave a gap after every sentence,
 * so playback waits until the audio already rendered lasts longer than the rendering still to do. */
function pumpLive() {
  if (!live || live.started) return;
  const buffered = live.queue.reduce((n, p) => n + p.length, 0) / 24000;
  const need = live.rate === undefined ? Infinity : (live.rate * live.left) / 1000 * 1.3 + 0.5;
  if (live.finished || buffered >= need) {
    live.started = true;
    for (const pcm of live.queue.splice(0)) scheduleChunk(pcm);
  }
}
function liveProgress({ done, total, chars, totalChars }) {
  if (!live) return;
  const now = performance.now();
  if (!live.mark) live.mark = { t: now, c: chars }; // baseline: model loading is not counted
  else if (chars > live.mark.c) live.rate = (now - live.mark.t) / (chars - live.mark.c); // ms per character
  live.left = Math.max(0, totalChars - chars);
  live.finished = done >= total;
  pumpLive();
}
function playChunk(pcm) {
  if (!live || !pcm.length) return;
  if (live.started) return scheduleChunk(pcm);
  live.queue.push(pcm);
  pumpLive();
}
function stopLive() {
  live?.ctx.close();
  live = null;
  $('#stop-live').classList.add('hidden');
}

function callOn(w, type, payload = {}, handlers = {}) {
  return new Promise((resolve, reject) => {
    const id = ++jobId;
    jobs.set(id, { resolve, reject, ...handlers });
    w.postMessage({ type, id, backend: $('#backend').value, ...payload });
  });
}
const call = (type, payload, onProgress) => callOn(worker, type, payload, { onProgress });

/* ───────────── UI helpers ───────────── */

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 4500);
}

function setBar(prefix, pct, label) {
  $(`#${prefix}-progress`).classList.remove('hidden');
  $(`#${prefix}-bar`).style.width = pct + '%';
  $(`#${prefix}-status`).textContent = label;
}
const hideBar = (prefix) => $(`#${prefix}-progress`).classList.add('hidden');

let activeTab = 'tts';
function showDownload({ label, loaded, total }) {
  const mb = (n) => (n / 1048576).toFixed(1);
  setBar(activeTab, total ? (100 * loaded) / total : 30, `⬇ ${label} — ${mb(loaded)}${total ? ' / ' + mb(total) : ''} MB`);
}

function setTab(tab) {
  activeTab = tab;
  for (const t of ['tts', 'stt']) {
    $(`#panel-${t}`).classList.toggle('hidden', t !== tab);
    const b = $(`#tab-${t}`);
    b.setAttribute('aria-selected', t === tab);
    b.classList.toggle('bg-red-500', t === tab);
    b.classList.toggle('text-white', t === tab);
  }
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ───────────── Voice cards & story mapping ───────────── */

const GROUPS = [['kids', 'ကလေး နဲ့ ကာတွန်း'], ['f', 'အမျိုးသမီး'], ['m', 'အမျိုးသား'], ['en', 'English'], ['custom', 'ကိုယ်ပိုင်အသံ']];

/* Which voices are on this device? Nara voices are 3 cached files each; Kokoro is one model. */
const modelKey = (v) => (v.engine === 'kokoro' ? 'kokoro' : v.files ? null : (v.base || v.key));
const have = new Set();
let dlBusy = null;

function stateBtn(v) {
  const key = modelKey(v);
  if (!key || have.has(key)) return '<span class="dl-ok" title="ဒေါင်းပြီး — offline သုံးနိုင်">✓</span>';
  if (key === dlBusy) return '<span class="dl-wait" title="ဒေါင်းနေသည်">⏳</span>';
  return `<button data-download="${esc(key)}" class="dl" aria-label="${esc(v.name)} ကို ဒေါင်းလုပ်လုပ်မည်" title="ဒေါင်းလုပ်လုပ်မည်">⬇</button>`;
}

const NARA_BASE = 'https://huggingface.co/YeeNyunn/nara-mini-v1/resolve/main/onnx/';
const NARA_MIN = { 'encoder.onnx': 1e6, 'decoder.onnx': 1e6, 'voice.json': 1 }; // smaller than this = incomplete

/** Size of a cached file; 0 when missing, Infinity when the size is unknown. A ✓ must mean "complete and usable offline". */
async function cachedSize(cache, req) {
  const res = await cache.match(req);
  if (!res) return 0;
  const len = Number(res.headers.get('content-length'));
  return len > 0 ? len : Infinity;
}

async function refreshHave() {
  have.clear();
  try {
    const cache = await caches.open('zmv-models-v1');
    for (const b of ['shoon', 'thazin', 'ko-banyar', 'htet-myat']) {
      const files = Object.keys(NARA_MIN);
      const sizes = await Promise.all(files.map((f) => cachedSize(cache, `${NARA_BASE}${b}/${f}`)));
      if (files.every((f, i) => sizes[i] >= NARA_MIN[f])) have.add(b);
    }
    if (await caches.has('transformers-cache')) {
      const tc = await caches.open('transformers-cache');
      for (const req of await tc.keys()) {
        if (/onnx\/model[^/]*\.onnx/.test(req.url) && (await cachedSize(tc, req)) >= 1e7) { have.add('kokoro'); break; }
      }
    }
  } catch { /* Cache API unavailable: every voice shows as not downloaded */ }
  renderVoices();
}

async function downloadVoice(key) {
  if (busy) return toast('လုပ်ဆောင်နေဆဲ ဖြစ်ပါသည်');
  dlBusy = key;
  renderVoices();
  await guarded(async () => { await call('prefetch', { model: key }); });
  dlBusy = null;
  await refreshHave();
  if (have.has(key)) {
    navigator.storage?.persist?.(); // ask the browser to keep the files
    updateStorage();
    toast('ဒေါင်းပြီးပါပြီ ✓ — နောက်တစ်ခါ ပြန်ဒေါင်းစရာမလိုပါ');
    warmSamples();
  }
}

/* Samples rendered on this device are kept, so previews work offline and without samples.json. */
function sidb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('zmv-samples', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('s', { keyPath: 'id' });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('s', mode);
      const req = fn(tx.objectStore('s'));
      tx.oncomplete = () => { open.result.close(); resolve(req.result); };
      tx.onerror = () => { open.result.close(); reject(tx.error); };
    };
  });
}
/* Samples are keyed by voice + preview text, so changing PREVIEW never plays an old recording. */
const textHash = (t) => [...t].reduce((h, c) => (Math.imul(h, 31) + c.codePointAt(0)) >>> 0, 7).toString(36);
const sampleKey = (v) => `${v.id}:${textHash(PREVIEW[v.engine])}`;
const saveSample = (id, blob) => sidb('readwrite', (s) => s.put({ id, blob })).catch(() => {});
const loadSample = (id) => sidb('readonly', (s) => s.get(id)).catch(() => undefined);
const hasSample = async (id) => !!((await getSamples())[id] || (await loadSample(id)));

async function sampleUrl(id) {
  const shipped = (await getSamples())[id];
  if (shipped) return 'data:audio/wav;base64,' + shipped;
  const rec = await loadSample(id);
  return rec ? URL.createObjectURL(rec.blob) : null;
}

let warming = false;
async function warmSamples() {
  if (warming) return;
  warming = true;
  try {
    for (const v of voices()) {
      const key = modelKey(v);
      if (v.group === 'custom' || !have.has(key) || await hasSample(sampleKey(v))) continue;
      const res = await call('tts', { segments: [{ text: PREVIEW[v.engine], voice: v }], speed: 1, dictionary: [] });
      await saveSample(sampleKey(v), new Blob([res.wav], { type: 'audio/wav' }));
    }
  } catch { /* best effort */ } finally { warming = false; }
}

function renderVoices() {
  const card = (v) => `
    <div class="vcard ${v.id === selected ? 'vcard-on' : ''}">
      <button data-select="${esc(v.id)}" aria-pressed="${v.id === selected}" aria-label="${esc(v.name)} — ရွေးပြီး နားထောင်မည်" class="vsel">
        <span data-preview="${esc(v.id)}" class="pbtn" aria-hidden="true">▶</span>
        <span class="min-w-0 flex-1"><span class="vname">${esc(v.name)}</span><span class="vnote">${esc(v.note)}</span></span>
      </button>
      ${stateBtn(v)}
      ${v.group === 'custom' ? `<button data-delete="${esc(v.id)}" class="px-1 text-red-300" aria-label="ဖျက်မည်">🗑</button>` : ''}
    </div>`;
  $('#voice-list').innerHTML = GROUPS.map(([g, label]) => {
    const list = voices().filter((v) => v.group === g);
    return list.length ? `<h3 class="gh">${label}</h3><div class="grid grid-cols-2 gap-1.5 sm:grid-cols-3">${list.map(card).join('')}</div>` : '';
  }).join('');
  $('#picked').textContent = voiceById(selected).name;
  renderStoryMap();
  paintPlay();
}

const LINE = /^\s*([^:：\[\]\n]{1,30}?)\s*[:：]\s*(.*)$/;
const speakers = () => [...new Set($('#text').value.split('\n').map((l) => l.match(LINE)?.[1]).filter(Boolean))];

function renderStoryMap() {
  const box = $('#story-map');
  if (!$('#story').checked) return box.classList.add('hidden');
  box.classList.remove('hidden');
  const map = store.get('map', {});
  const rotation = ['khinnwe', 'thura', 'chocho', 'koman', 'nwayoo', 'myamya'];
  const names = speakers();
  box.innerHTML = names.length
    ? names.map((n, i) => `
      <label class="flex items-center justify-between gap-3">
        <span class="leading-loose">${esc(n)}</span>
        <select data-speaker="${esc(n)}" class="rounded-lg bg-slate-800 p-2 text-sm">
          ${voices().map((v) => `<option value="${esc(v.id)}" ${v.id === (map[n] || rotation[i % rotation.length]) ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}
        </select>
      </label>`).join('')
    : '<p class="text-sm text-slate-400">ဥပမာ — "ပြောသူ ၁: မင်္ဂလာပါ" ပုံစံဖြင့် ရေးပါ</p>';
}

function buildSegments() {
  const text = $('#text').value;
  if (!$('#story').checked) return [{ text, voice: voiceById(selected) }];
  const chosen = {};
  document.querySelectorAll('[data-speaker]').forEach((s) => { chosen[s.dataset.speaker] = s.value; });
  const segs = [];
  let voice = voiceById(selected);
  for (const line of text.split('\n')) {
    const m = line.match(LINE);
    if (m) voice = voiceById(chosen[m[1]]);
    segs.push({ text: m ? m[2] : line, voice });
  }
  return segs;
}

/* ───────────── Generate & player ───────────── */

let wavBlob = null, peaks = null;
const audio = $('#player-audio');

/* The last generated audio is kept in IndexedDB so it survives a page refresh. */
const LAST = '__last__';
const saveLast = (blob, pk, seconds, took) =>
  sidb('readwrite', (s) => s.put({ id: LAST, blob, peaks: pk, seconds, took })).catch(() => {});

function showResult({ blob, peaks: pk, seconds, took }) {
  wavBlob = blob;
  peaks = pk;
  URL.revokeObjectURL(audio.src);
  audio.src = URL.createObjectURL(wavBlob);
  $('#took').textContent = took ? `⏱ ထုတ်ချိန် ${took} s` : '';
  $('#player').classList.remove('hidden');
}

async function restoreLast() {
  const rec = await loadSample(LAST);
  if (rec?.blob) showResult(rec);
}

async function synthesize(segments, speed, stream = false) {
  let started = 0, first = 0;
  const res = await runTTSJob({ segments, speed, stream, english: $('#english-mode').value, dictionary: store.get('dict', []) },
    (p) => {
      liveProgress(p);
      // Progress follows the amount of text rendered, so long sentences count for more than short ones.
      const frac = p.totalChars ? p.chars / p.totalChars : p.done / p.total;
      // Time the pace from the first progress message so model loading is not counted.
      if (!started) { started = performance.now(); first = frac; }
      const left = frac > first ? Math.ceil(((performance.now() - started) / 1000 / (frac - first)) * (1 - frac)) : 0;
      setBar('tts', 100 * frac, `အသံထုတ်နေသည်… ${Math.round(100 * frac)}%${left ? ` · ခန့်မှန်း ${clock(left)} ကျန်` : ''}`);
    });
  return res.blob ? res : { ...res, blob: new Blob([res.wav], { type: 'audio/wav' }) };
}

/* ───────────── Long texts: several workers render sentences at the same time ─────────────
 * One worker renders sentence after sentence. For a long text the page asks one worker for a "plan"
 * (sentences, voices, styles), hands batches of sentences to several workers and joins the audio in reading order.
 * Every worker keeps its own copy of the voice model in memory, so phones get fewer workers (⚙ settings).
 */
const POOL_MIN_CHARS = 400;
const OUT_RATE = 24000;
let cancelEpoch = 0;

function poolSize() {
  if ($('#backend').value === 'webgpu') return 1; // one GPU session is enough
  const pick = store.get('workers', 'auto');
  if (pick !== 'auto') return Math.max(1, Math.min(6, Number(pick) || 1));
  const cores = navigator.hardwareConcurrency || 2;
  const small = (navigator.deviceMemory || 4) <= 4 || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  return Math.max(1, Math.min(small ? 2 : 4, Math.floor(cores / 2)));
}

const cancelAll = () => {
  cancelEpoch++;
  [worker, ...helpers].forEach((w) => w.postMessage({ type: 'cancel' }));
};

function runTTSJob(payload, onProgress) {
  const n = poolSize();
  const chars = payload.segments.reduce((s, g) => s + g.text.length, 0);
  return n > 1 && chars >= POOL_MIN_CHARS ? poolTTS(payload, onProgress, n) : call('tts', payload, onProgress);
}

function joinPcm(parts) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function peakNormalize(x, target = 0.92) {
  let peak = 0;
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  if (peak < 1e-4) return x;
  const g = Math.min(target / peak, 8);
  for (let i = 0; i < x.length; i++) x[i] *= g;
  return x;
}

async function poolTTS(payload, onProgress, n) {
  const { segments, speed, stream, english, dictionary } = payload;
  const epoch = cancelEpoch;
  const stopped = () => { if (epoch !== cancelEpoch) throw new Error('cancelled'); };

  const { units } = await call('plan', { segments, dictionary, english });
  stopped();
  units.forEach((u, i) => { u.idx = i; });
  const todo = units.filter((u) => u.text);
  if (!todo.length) return call('tts', payload, onProgress); // the single worker reports "no text"

  // Download each model once, here, so the workers do not all download it at the same time.
  const need = new Set();
  for (const u of todo) {
    const v = u.voice;
    const key = v.engine === 'kokoro' ? 'kokoro' : v.files ? null : (v.base || v.key);
    if (key && !have.has(key)) need.add(key);
  }
  for (const key of need) {
    try { await call('prefetch', { model: key }); }
    catch (e) { if (key !== 'kokoro' || e.message === 'cancelled') throw e; } // without Kokoro, English words are skipped
    stopped();
  }
  if (need.size) await refreshHave();

  await call('release'); // the first worker is idle now; give its memory back
  clearTimeout(helperTimer);
  while (helpers.length < n) helpers.push(spawn('single-thread'));
  const crew = helpers.slice(0, n);

  // Batches: the first ones are small so every worker starts at once and sound begins early.
  // One batch never mixes two models, so a worker does not reload a model inside a batch.
  const groupOf = (u) => u.host || (u.voice.engine === 'kokoro' ? 'kokoro' : u.voice.key);
  const batches = [];
  for (const g of new Set(todo.map(groupOf))) {
    let cur = [], size = 0;
    for (const u of todo) {
      if (groupOf(u) !== g) continue;
      cur.push(u);
      size += u.text.length;
      if (size >= (batches.length < n ? 120 : 400)) { batches.push(cur); cur = []; size = 0; }
    }
    if (cur.length) batches.push(cur);
  }

  const total = todo.length;
  const totalChars = todo.reduce((s, u) => s + u.text.length, 0);
  let done = 0, doneChars = 0, sent = 0;
  const gap = new Float32Array(Math.round((OUT_RATE * 0.2) / speed));
  const gapAfter = (i) => (units[i + 1]?.text && !units[i + 1].noGap ? [gap] : []);
  const silence = (s) => new Float32Array(Math.round(OUT_RATE * s));
  // Hand finished audio to the live player in reading order, even though batches finish in any order.
  const flush = () => {
    for (; sent < units.length; sent++) {
      const u = units[sent];
      if (u.text && !u.pcm) return;
      playChunk(u.pause !== undefined ? silence(u.pause) : joinPcm([u.pcm, ...gapAfter(sent)]));
    }
  };
  const onUnit = ({ i, pcm }) => {
    units[i].pcm = pcm;
    done++;
    doneChars += units[i].text.length;
    onProgress?.({ done, total, chars: doneChars, totalChars });
    if (stream) flush();
  };

  const queue = [...batches];
  try {
    await Promise.all(crew.map(async (w) => {
      for (let b; (b = queue.shift());) {
        stopped();
        await callOn(w, 'tts', { units: b, raw: true, speed, english }, { onUnit });
      }
    }));
  } catch (e) {
    queue.length = 0;
    cancelAll(); // stop the workers that are still busy
    if (e.message !== 'cancelled') terminateHelpers(); else helperTimer = setTimeout(terminateHelpers, HELPER_IDLE_MS);
    throw e;
  }
  helperTimer = setTimeout(terminateHelpers, HELPER_IDLE_MS); // free the models' memory when nothing is generated for a while

  const parts = [];
  units.forEach((u, i) => {
    if (u.pause !== undefined) parts.push(silence(u.pause));
    else parts.push(u.pcm, ...gapAfter(i));
  });
  const samples = peakNormalize(joinPcm(parts));
  const peaks = new Float32Array(400);
  for (let i = 0; i < samples.length; i++) {
    const b = Math.floor((i * peaks.length) / samples.length);
    peaks[b] = Math.max(peaks[b], Math.abs(samples[i]));
  }
  return { blob: pcmToWav(samples, OUT_RATE), peaks, seconds: samples.length / OUT_RATE };
}

let busy = false;
async function guarded(fn) {
  if (busy) return toast('လုပ်ဆောင်နေဆဲ ဖြစ်ပါသည်');
  busy = true;
  $('#generate').disabled = true;
  $('#cancel').classList.remove('hidden');
  setBar('tts', 2, 'Model ပြင်ဆင်နေသည်…');
  try { await fn(); }
  catch (e) { if (e.message !== 'cancelled') toast('⚠ ' + e.message); }
  finally {
    busy = false;
    $('#generate').disabled = false;
    $('#cancel').classList.add('hidden');
    hideBar('tts');
  }
}

const generate = () => guarded(async () => {
  stopPreview();
  audio.pause();
  if ($('#autoplay').checked) openLive();
  const info = $('#gen-info'), t0 = performance.now();
  const lap = () => ((performance.now() - t0) / 1000).toFixed(1);
  info.classList.remove('hidden');
  const tick = setInterval(() => { info.textContent = `⏱ ${lap()} s`; }, 200);
  let res;
  try { res = await synthesize(buildSegments(), Number($('#speed').value), $('#autoplay').checked); }
  catch (e) { info.classList.add('hidden'); throw e; }
  finally { clearInterval(tick); }
  if (live && !live.started) { live.finished = true; pumpLive(); } // never leave audio waiting
  const took = lap();
  info.textContent = `✓ ${took} s`;
  showResult({ blob: res.blob, peaks: res.peaks, seconds: res.seconds, took });
  if (Number(took) > 0) $('#took').textContent += ` · ${Math.round([...$('#text').value].length / Number(took))} စာလုံး/s`;
  saveLast(res.blob, res.peaks, res.seconds, took);
  refreshHave().then(warmSamples);
});

let samples = null;
async function getSamples() {
  if (samples) return samples;
  try {
    const r = await fetch('samples.json');
    samples = r.ok ? await r.json() : {};
  } catch { samples = {}; }
  return samples;
}

let playing = null; // { id, audio, loading }
function paintPlay() {
  document.querySelectorAll('[data-preview]').forEach((b) => {
    const on = playing?.id === b.dataset.preview;
    b.textContent = on ? '⏹' : '▶';
    b.classList.toggle('pbtn-on', on);
    b.setAttribute('aria-label', on ? 'ရပ်မည်' : 'နမူနာ နားထောင်မည်');
  });
}
function stopPreview() {
  if (!playing) return;
  playing.audio?.pause();
  if (playing.loading) worker.postMessage({ type: 'cancel' });
  playing = null;
  paintPlay();
}

async function togglePreview(id) {
  if (playing?.id === id) return stopPreview();
  stopPreview();
  audio.pause();
  stopLive();
  const v = voiceById(id);
  const me = (playing = { id });
  paintPlay();
  let url;
  url = await sampleUrl(sampleKey(v));
  if (playing !== me) return;
  if (!url) {
    const key = modelKey(v);
    // Tapping a voice must never start a 181 MB download by itself.
    if (key && !have.has(key)) {
      toast('နမူနာ မရှိသေးပါ — ⬇ ကို တစ်ကြိမ်နှိပ်ပြီး voice ကို ဒေါင်းလုပ်လုပ်ပါ');
      return stopPreview();
    }
    me.loading = true;
    await guarded(async () => {
      const res = await synthesize([{ text: PREVIEW[v.engine], voice: v }], 1);
      saveSample(sampleKey(v), res.blob);
      if (playing === me) url = URL.createObjectURL(res.blob);
    });
    me.loading = false;
  }
  if (playing !== me) return;
  if (!url) return stopPreview();
  me.audio = new Audio(url);
  me.audio.onended = me.audio.onerror = () => { if (playing === me) stopPreview(); };
  me.audio.play().catch(() => stopPreview());
}

/* Site owner: render every sample once and download samples.json to deploy beside index.html. */
async function makeSamples() {
  if (!confirm('Nara မြန်မာအသံ ၄ မျိုးနှင့် Kokoro ကို ဒေါင်းပြီး နမူနာအားလုံး ထုတ်ပါမည် (model ~900 MB၊ တစ်ကြိမ်သာ)။ ဆက်မလား?')) return;
  await guarded(async () => {
    const list = voices().filter((v) => v.group !== 'custom')
      .sort((a, b) => (a.engine + a.key).localeCompare(b.engine + b.key)); // one model load per base voice
    const out = {};
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      const res = await call('tts', { segments: [{ text: PREVIEW[v.engine], voice: v }], speed: 1, dictionary: [] });
      let bin = '';
      const bytes = new Uint8Array(res.wav);
      for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(k, k + 0x8000));
      out[sampleKey(v)] = btoa(bin);
      setBar('tts', (100 * (i + 1)) / list.length, `နမူနာ ထုတ်နေသည် ${i + 1}/${list.length}`);
    }
    samples = out;
    download(new Blob([JSON.stringify(out)], { type: 'application/json' }), 'samples.json');
    toast('samples.json ကို index.html နှင့် တစ်နေရာတည်း တင်ပါ');
  });
}

const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

audio.onplay = () => { stopLive(); stopPreview(); };

async function share() {
  if (!wavBlob) return;
  const file = new File([wavBlob], 'zaw-marn-voice.wav', { type: 'audio/wav' });
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file], title: 'Zaw Marn Voice' }).catch(() => {});
  } else toast('ဤ browser တွင် Share မရပါ — WAV ဒေါင်းလုပ် ကို သုံးပါ');
}

/* ───────────── Custom voices ───────────── */

async function addPack(fileList) {
  const files = {};
  for (const f of fileList) files[f.name] = f;
  const name = $('#custom-name').value.trim() || `ကျွန်ုပ်အသံ ${custom.length + 1}`;
  const base = $('#custom-base').value;
  const id = 'c' + Date.now();
  let profile;
  const json = files['voice.json'] || Object.values(files).find((f) => f.name.endsWith('.json'));
  if (files['encoder.onnx'] && files['decoder.onnx'] && json) {
    profile = { files: { 'encoder.onnx': files['encoder.onnx'], 'decoder.onnx': files['decoder.onnx'], 'voice.json': json }, note: 'Full voice pack', key: id };
  } else if (json) {
    try { JSON.parse(await json.text()); } catch { return toast('⚠ JSON ဖိုင် မမှန်ပါ'); }
    profile = { meta: json, base, note: `Style profile · ${base}`, key: id };
  } else return toast('encoder.onnx + decoder.onnx + voice.json (သို့) voice.json ကို ရွေးပါ');
  await saveCustom({ id, name, icon: '🧬', group: 'custom', engine: 'nara', semitones: 0, ...profile });
}

/** Build a pitch-matched profile (a base Nara voice shifted to the reference pitch) from 16 kHz samples. */
async function profileFromSamples(samples, name) {
  const { pitch } = await call('analyze', { samples, rate: 16000 });
  if (!pitch) return toast('အသံ pitch ကို ဖမ်းမရပါ — ရှင်းလင်းသော အသံ ၅ စက္ကန့်ခန့် သုံးပါ');
  const male = pitch < 165;
  const base = male ? 'ko-banyar' : 'thazin';
  // Assumed typical pitch of the base voices; adjust with care.
  const semitones = Math.max(-5, Math.min(5, Math.round(12 * Math.log2(pitch / (male ? 120 : 210)))));
  const id = 'c' + Date.now();
  await saveCustom({
    id, name, icon: '🎚️', group: 'custom',
    engine: 'nara', key: base, base, semitones, note: `Pitch match ${Math.round(pitch)} Hz (clone မဟုတ်ပါ)`,
  });
}

async function addReference(file) {
  if (!file) return;
  try {
    const samples = await decodeTo16k(file);
    await profileFromSamples(samples, $('#custom-name').value.trim() || file.name.replace(/\.\w+$/, ''));
  } catch (e) { toast('⚠ ' + e.message); }
}

async function saveCustom(profile) {
  try { await idb('readwrite', (s) => s.put(profile)); }
  catch { toast('Profile ကို သိမ်းမရပါ — ဤတစ်ကြိမ်သာ သုံးနိုင်ပါမည်'); }
  custom.push(profile);
  selected = profile.id;
  renderVoices();
}

/* ───────────── Phonetic dictionary ───────────── */

function renderDict() {
  $('#dict-list').innerHTML = store.get('dict', []).map((d, i) => `
    <li class="flex justify-between rounded-lg bg-slate-800 px-3 py-2">
      <span>${esc(d.from)} → ${esc(d.to)}</span>
      <button data-rm="${i}" class="text-rose-300" aria-label="ဖျက်မည်">✕</button>
    </li>`).join('');
}

/* ───────────── Speech to text ───────────── */

async function decodeTo16k(blob) {
  const ctx = new AudioContext();
  try {
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    const off = new OfflineAudioContext(1, Math.ceil(buf.duration * 16000), 16000);
    const src = off.createBufferSource();
    src.buffer = buf;
    src.connect(off.destination);
    src.start();
    return (await off.startRendering()).getChannelData(0);
  } catch {
    throw new Error('အသံဖိုင်ကို ဖွင့်မရပါ');
  } finally { ctx.close(); }
}

function appendTranscript(text) {
  if (!text) return;
  const out = $('#transcript');
  out.value += (out.value ? '\n' : '') + text;
  out.scrollTop = out.scrollHeight;
}

let sttChain = Promise.resolve();
let pending = 0;
function transcribe(samples) {
  pending++;
  setBar('stt', 10, 'စာသားပြောင်းနေသည်…');
  sttChain = sttChain.then(async () => {
    try {
      const { text } = await call('stt', { samples },
        ({ done, total }) => setBar('stt', (100 * done) / total, `စာသားပြောင်းနေသည်… ${done}/${total}`));
      appendTranscript(text);
    } catch (e) { if (e.message !== 'cancelled') toast('⚠ ' + e.message); }
    finally { if (--pending === 0) hideBar('stt'); }
  });
}

/* Live capture: cut a segment at each pause so text appears while you speak. */
let rec = null;
const WORKLET = `registerProcessor('tap', class extends AudioWorkletProcessor {
  process(inputs) { if (inputs[0][0]) this.port.postMessage(inputs[0][0].slice()); return true; }
});`;

async function startRecording() {
  if (rec) return;
  $('#rec-start').disabled = true;
  let stream, ctx;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    ctx = new AudioContext({ sampleRate: 16000 });
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(ctx, 'tap');
    ctx.createMediaStreamSource(stream).connect(node);
    const state = { stream, ctx, node, parts: [], length: 0, silent: 0, voiced: 0 };
    node.port.onmessage = ({ data }) => {
      state.parts.push(data);
      state.length += data.length;
      const rms = Math.sqrt(data.reduce((s, x) => s + x * x, 0) / data.length);
      $('#level').style.width = Math.min(100, rms * 600) + '%';
      if (rms > 0.012) { state.voiced += data.length; state.silent = 0; }
      else state.silent += data.length;
      const paused = state.voiced > 8000 && state.silent > 11000;
      if (paused || state.length > 16000 * 15) flush(state);
    };
    rec = state;
    $('#pulse').classList.remove('hidden');
    $('#rec-stop').disabled = false;
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close();
    $('#rec-start').disabled = false;
    toast('⚠ Microphone ဖွင့်မရပါ: ' + e.message);
  }
}

function flush(state) {
  if (state.voiced > 3200) {
    const samples = new Float32Array(Math.max(state.length, 8000)); // pad very short words to 0.5 s
    let o = 0;
    for (const p of state.parts) { samples.set(p, o); o += p.length; }
    transcribe(samples);
  }
  Object.assign(state, { parts: [], length: 0, silent: 0, voiced: 0 });
}

function stopRecording() {
  if (!rec) return;
  rec.node.port.onmessage = null;
  flush(rec);
  rec.stream.getTracks().forEach((t) => t.stop());
  rec.ctx.close();
  rec = null;
  $('#level').style.width = '0';
  $('#pulse').classList.add('hidden');
  $('#rec-start').disabled = false;
  $('#rec-stop').disabled = true;
}

/* ───────────── Storage ───────────── */

function updateCores() {
  const n = window.crossOriginIsolated && $('#threads').checked ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  $('#cores').textContent = `(ယခု ${n} thread)`;
}

async function updateStorage() {
  const est = await navigator.storage?.estimate?.();
  if (est) {
    const kept = await navigator.storage.persisted?.();
    $('#storage-used').textContent = `အသုံးပြုထား: ${(est.usage / 1048576).toFixed(0)} MB${kept === undefined ? '' : kept ? ' · အမြဲသိမ်းမည် ✓' : ' · browser က ရှင်းထုတ်နိုင်သည်'}`;
  }
}

async function clearStorage() {
  if (!confirm('သိမ်းထားသော ONNX model များ အားလုံးကို ရှင်းမည်လား? နောက်တစ်ကြိမ် ပြန်ဒေါင်းရပါမည်။')) return;
  worker.terminate();
  jobs.forEach((j) => j.reject(new Error('cancelled')));
  jobs.clear();
  const keys = await caches.keys();
  await Promise.all(keys.filter((k) => /^zmv-models|transformers-cache|kokoro-voices/.test(k)).map((k) => caches.delete(k)));
  startWorker();
  await refreshHave();
  await updateStorage();
  toast('ရှင်းပြီးပါပြီ (ကိုယ်ပိုင်အသံ profile များ ကျန်ပါသည်)');
}

/* ───────────── Voice clone studio: record / upload → training dataset + pitch profile ─────────────
 * A browser cannot train a voice. This collects clean clips with transcripts, exports them as a
 * Piper-style dataset (wav/ + metadata.csv, 22.05 kHz mono) and can build a pitch-matched profile.
 */

const CLONE_RATE = 22050;
function cdb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('zmv-clips', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('c', { keyPath: 'id' });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('c', mode);
      const req = fn(tx.objectStore('c'));
      tx.oncomplete = () => { open.result.close(); resolve(req.result); };
      tx.onerror = () => { open.result.close(); reject(tx.error); };
    };
  });
}

let clips = []; // { id, at, n, blob (22.05 kHz mono WAV), seconds, text, line }
let clipUrls = [];
let clipSeq = 0;

const ownConfirmed = () => $('#clone-own').checked ||
  (toast('ကိုယ်ပိုင်အသံ ဖြစ်ကြောင်း အတည်ပြုရန် အကွက်ကို အမှန်ခြစ်ပါ'), false);
const scriptLines = () => $('#clone-script').value.split('\n').map((l) => l.trim()).filter(Boolean);
const nextLine = () => clips.reduce((m, c) => (c.line !== undefined ? Math.max(m, c.line + 1) : m), 0);

function pcmToWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

async function decodeToRate(blob, rate) {
  const ctx = new AudioContext();
  try {
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    const off = new OfflineAudioContext(1, Math.ceil(buf.duration * rate), rate);
    const src = off.createBufferSource();
    src.buffer = buf;
    src.connect(off.destination);
    src.start();
    return (await off.startRendering()).getChannelData(0);
  } catch {
    throw new Error('အသံဖိုင်ကို ဖွင့်မရပါ');
  } finally { ctx.close(); }
}

/** Cut long audio into clips of at most `maxSec`, at the middle of a pause where possible. */
function splitClips(x, rate, maxSec = 12) {
  if (x.length <= rate * maxSec) return x.length >= rate * 0.5 ? [x] : [];
  const frame = Math.round(rate * 0.02);
  const rms = [];
  for (let i = 0; i + frame <= x.length; i += frame) {
    let e = 0;
    for (let k = 0; k < frame; k++) e += x[i + k] ** 2;
    rms.push(Math.sqrt(e / frame));
  }
  const sorted = [...rms].sort((a, b) => a - b);
  const thr = Math.min(0.02, Math.max(0.004, sorted[Math.floor(sorted.length * 0.05)] * 3)); // just above the noise floor
  const cuts = [];
  let run = 0;
  for (let f = 0; f < rms.length; f++) {
    if (rms[f] < thr) run++;
    else { if (run >= 12) cuts.push(Math.round((f - run / 2) * frame)); run = 0; }
  }
  const out = [];
  let start = 0;
  while (x.length - start > rate * maxSec) {
    const lo = start + rate * 2, hi = start + rate * maxSec;
    let cut = hi;
    for (const c of cuts) if (c >= lo && c <= hi) cut = c;
    out.push(x.subarray(start, cut));
    start = cut;
  }
  out.push(x.subarray(start));
  return out.filter((c) => c.length >= rate * 0.5);
}

function updatePrompt() {
  const lines = scriptLines(), p = $('#clone-prompt'), i = nextLine();
  p.classList.toggle('hidden', !lines.length);
  p.textContent = i < lines.length
    ? `ယခုဖတ်ရန် (${i + 1}/${lines.length}): ${lines[i]}`
    : `ဖတ်စရာ စာကြောင်း ${lines.length} ကြောင်း ပြီးပါပြီ ✓`;
}

function renderClips() {
  clipUrls.forEach((u) => URL.revokeObjectURL(u));
  clipUrls = [];
  const total = clips.reduce((n, c) => n + c.seconds, 0);
  $('#clone-total').textContent = clips.length
    ? `အသံ ${clips.length} ခု · စုစုပေါင်း ${clock(total)} · စာသားပါပြီး ${clips.filter((c) => c.text.trim()).length} ခု`
    : 'အသံ မရှိသေးပါ';
  $('#clone-list').innerHTML = clips.map((c, i) => {
    const url = URL.createObjectURL(c.blob);
    clipUrls.push(url);
    return `<li class="rounded-lg bg-zinc-900 p-2">
      <div class="flex items-center gap-2">
        <span class="flex-none text-xs text-zinc-400">#${i + 1} · ${c.seconds.toFixed(1)}s</span>
        <audio controls preload="none" src="${url}" class="h-8 min-w-0 flex-1"></audio>
        <button data-clip-del="${esc(c.id)}" class="px-1 text-rose-300" aria-label="ဖျက်မည်">✕</button>
      </div>
      <input data-clip-text="${esc(c.id)}" value="${esc(c.text)}" class="mt-1.5 w-full rounded-lg bg-zinc-800 p-1.5 text-sm" placeholder="ဤအသံ၏ စာသား (ပြောတဲ့အတိုင်း မှန်မှန်ရေးပါ)" aria-label="စာသား">
    </li>`;
  }).join('');
  updatePrompt();
}

const saveClip = (c) => cdb('readwrite', (s) => s.put(c)).catch(() => toast('Clip ကို သိမ်းမရပါ — ဤတစ်ကြိမ်သာ သုံးနိုင်ပါမည်'));

async function addClips(blob, fromRec) {
  try {
    const pcm = await decodeToRate(blob, CLONE_RATE);
    const parts = splitClips(pcm, CLONE_RATE);
    if (!parts.length) return toast('အသံတိုလွန်းသည် (၀.၅ စက္ကန့်အောက်)');
    const lines = scriptLines();
    for (const seg of parts) {
      const line = fromRec && parts.length === 1 && nextLine() < lines.length ? nextLine() : undefined;
      const clip = {
        id: 'k' + Date.now() + Math.random().toString(36).slice(2, 6), at: Date.now(), n: clipSeq++,
        blob: pcmToWav(seg, CLONE_RATE), seconds: seg.length / CLONE_RATE,
        text: line !== undefined ? lines[line] : '', line,
      };
      clips.push(clip);
      await saveClip(clip);
    }
    renderClips();
  } catch (e) { toast('⚠ ' + e.message); }
}

/* Recording: raw microphone (no echo cancel / noise suppression) gives better training data. */
let cloneRec = null;
async function startCloneRec() {
  if (cloneRec || !ownConfirmed()) return;
  $('#clone-rec').disabled = true;
  let stream, ctx;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(ctx, 'tap');
    const mute = ctx.createGain();
    mute.gain.value = 0;
    ctx.createMediaStreamSource(stream).connect(node);
    node.connect(mute).connect(ctx.destination); // keeps the node running; nothing is played
    const state = { stream, ctx, node, parts: [], length: 0 };
    node.port.onmessage = ({ data }) => {
      state.parts.push(data);
      state.length += data.length;
      let e = 0;
      for (const x of data) e += x * x;
      $('#clone-level').style.width = Math.min(100, Math.sqrt(e / data.length) * 600) + '%';
      if (state.length > ctx.sampleRate * 60) stopCloneRec(); // one clip is at most a minute
    };
    cloneRec = state;
    $('#clone-rec').textContent = '🔴 ဖမ်းနေသည်…';
    $('#clone-stop').disabled = false;
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close();
    $('#clone-rec').disabled = false;
    toast('⚠ Microphone ဖွင့်မရပါ: ' + e.message);
  }
}

async function stopCloneRec() {
  const r = cloneRec;
  if (!r) return;
  cloneRec = null;
  r.node.port.onmessage = null;
  r.stream.getTracks().forEach((t) => t.stop());
  const rate = r.ctx.sampleRate;
  r.ctx.close();
  $('#clone-level').style.width = '0';
  $('#clone-rec').textContent = '🎤 ဖမ်းမည်';
  $('#clone-rec').disabled = false;
  $('#clone-stop').disabled = true;
  const pcm = new Float32Array(r.length);
  let o = 0;
  for (const p of r.parts) { pcm.set(p, o); o += p.length; }
  await addClips(pcmToWav(pcm, rate), true);
}

const transcribeClips = () => guarded(async () => {
  const todo = clips.filter((c) => !c.text.trim());
  if (!todo.length) return toast('စာသား မရှိသေးသော အသံ မရှိပါ');
  try {
    for (let i = 0; i < todo.length; i++) {
      const c = todo[i];
      const { text } = await call('stt', { samples: await decodeTo16k(c.blob) });
      c.text = text || '';
      await saveClip(c);
      setBar('tts', (100 * (i + 1)) / todo.length, `စာသား ထုတ်နေသည် ${i + 1}/${todo.length}`);
    }
    toast('စာသားများကို နားထောင်ပြီး မှားနေသည်များ ပြင်ပါ');
  } finally { renderClips(); }
});

async function cloneProfile() {
  if (!ownConfirmed()) return;
  if (!clips.length) return toast('အသံ အရင်ဖမ်း (သို့) တင်ပါ');
  try {
    const parts = [];
    let n = 0;
    for (const c of clips) {
      if (n > 16000 * 40) break;
      const s = await decodeTo16k(c.blob);
      parts.push(s);
      n += s.length;
    }
    const all = new Float32Array(n);
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    await profileFromSamples(all, $('#custom-name').value.trim() || 'ကျွန်ုပ်အသံ');
  } catch (e) { toast('⚠ ' + e.message); }
}

/* Minimal ZIP writer (stored, no compression) so the dataset downloads as one file. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeZip(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
    h.setUint16(12, 33, true); h.setUint32(14, crc, true); h.setUint32(18, size, true);
    h.setUint32(22, size, true); h.setUint16(26, name.length, true);
    parts.push(new Uint8Array(h.buffer), name, f.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint16(14, 33, true); c.setUint32(16, crc, true); c.setUint32(20, size, true);
    c.setUint32(24, size, true); c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), name);
    offset += 30 + name.length + size;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
  return [...parts, ...central, new Uint8Array(e.buffer)];
}

const DATASET_README = `Zaw Marn Voice - training dataset
wav/NNNN.wav   22050 Hz, mono, 16-bit
metadata.csv   id|text   (no header; id = wav file name without .wav)
This is the standard Piper/LJSpeech layout. Check every line of text against the audio before training.
`;

async function exportDataset() {
  if (!ownConfirmed()) return;
  const ready = clips.filter((c) => c.text.trim());
  if (!ready.length) return toast('စာသားပါသော အသံ မရှိပါ — စာသား ရိုက်ထည့်ပါ (သို့) ✨ အလိုအလျောက်ထုတ်ပါ');
  const enc = new TextEncoder();
  const files = [], rows = [];
  for (let i = 0; i < ready.length; i++) {
    const id = String(i + 1).padStart(4, '0');
    files.push({ name: `wav/${id}.wav`, data: new Uint8Array(await ready[i].blob.arrayBuffer()) });
    rows.push(`${id}|${ready[i].text.replace(/[\u200b\ufeff]/g, '').replace(/[|\r\n]+/g, ' ').normalize('NFC').trim()}`);
  }
  files.push({ name: 'metadata.csv', data: enc.encode(rows.join('\n') + '\n') });
  files.push({ name: 'README.txt', data: enc.encode(DATASET_README) });
  download(new Blob(makeZip(files), { type: 'application/zip' }), `zmv-voice-dataset-${Date.now()}.zip`);
  const skipped = clips.length - ready.length;
  toast(`Dataset ZIP ထုတ်ပြီး (${ready.length} ခု)${skipped ? ` · စာသားမပါလို့ ${skipped} ခု ကျော်ထားသည်` : ''}`);
}

function initClone() {
  $('#clone-script').value = store.get('cloneScript', '');
  $('#clone-script').oninput = () => { store.set('cloneScript', $('#clone-script').value); updatePrompt(); };
  $('#clone-rec').onclick = startCloneRec;
  $('#clone-stop').onclick = stopCloneRec;
  $('#clone-file').onchange = async (e) => {
    const list = [...e.target.files];
    e.target.value = '';
    if (!ownConfirmed()) return;
    for (const f of list) await addClips(f, false);
  };
  $('#clone-list').onclick = async (e) => {
    const id = e.target.closest('[data-clip-del]')?.dataset.clipDel;
    if (!id) return;
    clips = clips.filter((c) => c.id !== id);
    await cdb('readwrite', (s) => s.delete(id)).catch(() => {});
    renderClips();
  };
  $('#clone-list').onchange = async (e) => {
    const c = clips.find((k) => k.id === e.target.dataset.clipText);
    if (!c) return;
    c.text = e.target.value;
    await saveClip(c);
    renderClips();
  };
  $('#clone-transcribe').onclick = transcribeClips;
  $('#clone-profile').onclick = cloneProfile;
  $('#clone-zip').onclick = exportDataset;
  $('#clone-clear').onclick = async () => {
    if (!clips.length || !confirm('ဖမ်းထားသော/တင်ထားသော အသံအားလုံးကို ဖျက်မလား?')) return;
    clips = [];
    await cdb('readwrite', (s) => s.clear()).catch(() => {});
    renderClips();
  };
  renderClips();
  cdb('readonly', (s) => s.getAll()).then((rows) => {
    clips = (rows || []).sort((a, b) => a.at - b.at || a.n - b.n);
    clipSeq = clips.length;
    renderClips();
  }).catch(() => {});
}

/* ───────────── Wiring ───────────── */

function onTextChange() {
  $('#count').textContent = [...$('#text').value].length.toLocaleString();
  store.set('text', $('#text').value);
  renderStoryMap();
}

function insertAtCursor(s) {
  const t = $('#text');
  t.setRangeText(s, t.selectionStart, t.selectionEnd, 'end');
  t.focus();
  onTextChange();
}

async function init() {
  $('#threads').checked = store.get('threads', true);
  $('#english-mode').value = store.get('english', 'auto');
  $('#english-mode').onchange = (e) => store.set('english', e.target.value);
  $('#workers').value = store.get('workers', 'auto');
  $('#workers').onchange = (e) => store.set('workers', e.target.value);
  startWorker();
  if (!navigator.gpu) $('#backend option[value="webgpu"]').disabled = true;

  $('#tab-tts').onclick = () => setTab('tts');
  $('#tab-stt').onclick = () => setTab('stt');
  $('#text').value = store.get('text', '');
  $('#text').oninput = onTextChange;
  $('#clear').onclick = () => { $('#text').value = ''; onTextChange(); };
  $('#txt-file').onchange = async (e) => {
    const f = e.target.files[0];
    if (f) { $('#text').value = await f.text(); onTextChange(); }
    e.target.value = '';
  };
  const setSpeed = (v) => {
    const x = Math.min(2, Math.max(0.5, Math.round(Number(v) * 100) / 100 || 1));
    $('#speed').value = x.toFixed(2);
    $('#speed-val').textContent = x.toFixed(2) + 'x';
    store.set('speed', x);
  };
  $('#speed').oninput = (e) => setSpeed(e.target.value);
  document.querySelectorAll('[data-speed-set]').forEach((b) => { b.onclick = () => setSpeed(b.dataset.speedSet); });
  document.querySelectorAll('[data-speed-step]').forEach((b) => { b.onclick = () => setSpeed(Number($('#speed').value) + Number(b.dataset.speedStep)); });
  setSpeed(store.get('speed', 1));
  document.querySelectorAll('[data-pause]').forEach((b) => { b.onclick = () => insertAtCursor(`[ရပ် ${b.dataset.pause}s]`); });
  document.querySelectorAll('[data-style]').forEach((b) => { b.onclick = () => insertAtCursor(`[${b.dataset.style}] `); });
  $('#story').onchange = renderStoryMap;
  $('#story-map').onchange = (e) => {
    const map = store.get('map', {});
    map[e.target.dataset.speaker] = e.target.value;
    store.set('map', map);
  };

  $('#voices').onclick = async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const { select, delete: del, download: dlKey } = b.dataset;
    if (dlKey) return downloadVoice(dlKey);
    if (select) { selected = select; store.set('voice', select); renderVoices(); togglePreview(select); }
    if (del) {
      await idb('readwrite', (s) => s.delete(del)).catch(() => {});
      custom = custom.filter((v) => v.id !== del);
      if (selected === del) selected = 'khinnwe';
      renderVoices();
    }
  };
  $('#pack-files').onchange = async (e) => { await addPack(e.target.files); e.target.value = ''; };
  $('#ref-file').onchange = async (e) => { await addReference(e.target.files[0]); e.target.value = ''; };

  $('#generate').onclick = generate;
  $('#cancel').onclick = () => { stopLive(); cancelAll(); };
  $('#stop-live').onclick = stopLive;
  $('#threads').onchange = () => {
    store.set('threads', $('#threads').checked);
    updateCores();
    worker.terminate();
    jobs.forEach((j) => j.reject(new Error('cancelled')));
    jobs.clear();
    startWorker();
  };
  $('#save-wav').onclick = () => wavBlob && download(wavBlob, `zaw-marn-voice-${Date.now()}.wav`);
  $('#share').onclick = share;

  $('#dict-form').onsubmit = (e) => {
    e.preventDefault();
    const from = $('#dict-from').value.trim(), to = $('#dict-to').value.trim();
    if (!from) return;
    store.set('dict', [...store.get('dict', []).filter((d) => d.from !== from), { from, to }]);
    e.target.reset();
    renderDict();
  };
  $('#dict-list').onclick = (e) => {
    const i = e.target.dataset.rm;
    if (i === undefined) return;
    store.set('dict', store.get('dict', []).filter((_, n) => n !== Number(i)));
    renderDict();
  };

  $('#rec-start').onclick = startRecording;
  $('#rec-stop').onclick = stopRecording;
  $('#audio-file').onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try { transcribe(await decodeTo16k(f)); } catch (err) { toast('⚠ ' + err.message); }
  };
  $('#copy').onclick = () => navigator.clipboard.writeText($('#transcript').value).then(() => toast('ကူးပြီးပါပြီ'), () => toast('ကူးမရပါ'));
  $('#save-txt').onclick = () => download(new Blob([$('#transcript').value], { type: 'text/plain;charset=utf-8' }), 'transcript.txt');

  $('#clear-storage').onclick = clearStorage;
  $('#make-samples').onclick = makeSamples;

  onTextChange();
  renderDict();
  renderVoices();
  custom = await idb('readonly', (s) => s.getAll()).catch(() => []);
  renderVoices();
  navigator.storage?.persist?.();
  updateStorage();
  getSamples();
  refreshHave();
  restoreLast();
  initClone();
  setInterval(updateStorage, 15000);
  if ('serviceWorker' in navigator) {
    // sw.js adds the headers that allow multi-threading; they apply after one reload.
    const reloadOnce = () => {
      try {
        if (window.crossOriginIsolated || sessionStorage.getItem('zmv:coi')) return;
        sessionStorage.setItem('zmv:coi', '1');
        location.reload();
      } catch { /* storage blocked: stay single-threaded */ }
    };
    navigator.serviceWorker.addEventListener('controllerchange', reloadOnce);
    navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.controller && reloadOnce()).catch(() => {});
  }
  updateCores();
}

init();

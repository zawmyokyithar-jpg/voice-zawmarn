// Zaw Marn Voice - main.js  (UI thread only; all heavy work is in worker.js)
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ------------------------------------------------------------------ worker bridge
const worker = new Worker('worker.js', { type: 'module' });
let reqId = 0;
const pending = new Map();
const listeners = { progress: [], status: [], 'gen-progress': [] };

function call(type, data = {}, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = ++reqId;
    pending.set(id, { resolve, reject });
    worker.postMessage({ type, id, ...data }, transfer);
  });
}
worker.onmessage = (e) => {
  const m = e.data;
  if (listeners[m.type]) { listeners[m.type].forEach(fn => fn(m)); return; }
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  m.type === 'error' ? p.reject(new Error(m.message)) : p.resolve(m);
};
worker.onerror = (e) => {
  console.error('Worker error:', e);
  const msg = 'Worker စတင်မရပါ: ' + (e.message || 'မသိသော error') + ' — http(s)/localhost မှ ဖွင့်ထားရမည်၊ file:// မရပါ။';
  showErr(msg);
  for (const [, p] of pending) p.reject(new Error(msg));
  pending.clear(); busy = false; $('#btnGen').disabled = false; $('#btnGen').textContent = 'အသံထုတ်မည်';
};
function showErr(t) { const s = $('#modelStatus'); s.textContent = '⚠ ' + t; s.className = 'text-sm text-red-300 bg-red-500/10 border border-red-400/30 rounded-lg p-2 mt-2 break-words'; }
function clearErr() { $('#modelStatus').className = 'text-sm text-slate-300 mt-2 break-words'; }

const DEFAULT_MYA = 'https://huggingface.co/willwade/mms-tts-multilingual-models-onnx/resolve/main/mya';
const SAMPLE_TEXT = 'မြန်မာစကားပြောကို ဇော်မာန်က ဖန်တီးပေးထားပါတယ်';

// ------------------------------------------------------------------ settings (localStorage)
const store = {
  get(k, d) { try { const v = localStorage.getItem('zmv:' + k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('zmv:' + k, v); } catch {} },
};
function getConfig() {
  return {
    myaBase: $('#mMya').value.trim() || DEFAULT_MYA,
    kokoroModel: $('#mKokoro').value.trim() || 'onnx-community/Kokoro-82M-v1.0-ONNX',
    sttModel: $('#mStt').value.trim() || 'onnx-community/whisper-base',
    sttLang: 'burmese',
  };
}

// ------------------------------------------------------------------ tabs
$$('.tab').forEach(btn => btn.addEventListener('click', () => {
  const t = btn.dataset.tab;
  $$('.tab').forEach(b => b.classList.toggle('active', b === btn));
  $('#panelTts').classList.toggle('hidden-x', t !== 'tts');
  $('#panelStt').classList.toggle('hidden-x', t !== 'stt');
}));

// ------------------------------------------------------------------ voices
// pitch  = factor applied to the Burmese (MMS) output; kokoro/enPitch = English voice + pitch factor
const VOICES = [
  { id: 'kid1', cat: '🧒 ကလေး / Cartoon', label: 'ကလေး (ကောင်လေး)', pitch: 1.3, kokoro: 'af_nicole', enPitch: 1.2 },
  { id: 'cartoon', cat: '🧒 ကလေး / Cartoon', label: 'Cartoon (တိုးတိုးသေးသေး)', pitch: 1.5, kokoro: 'af_sky', enPitch: 1.35 },
  { id: 'f1', cat: '👩 အရွယ်ရောက် အမျိုးသမီး', label: 'အမျိုးသမီး ၁', pitch: 1.0, kokoro: 'af_heart', enPitch: 1 },
  { id: 'f2', cat: '👩 အရွယ်ရောက် အမျိုးသမီး', label: 'အမျိုးသမီး ၂', pitch: 1.1, kokoro: 'af_bella', enPitch: 1 },
  { id: 'm1', cat: '👨 အရွယ်ရောက် အမျိုးသား', label: 'အမျိုးသား ၁', pitch: 0.85, kokoro: 'am_michael', enPitch: 1 },
  { id: 'm2', cat: '👨 အရွယ်ရောက် အမျိုးသား', label: 'အမျိုးသား ၂ (ဘေ့စ်)', pitch: 0.75, kokoro: 'am_adam', enPitch: 1 },
];
const voiceById = (id) => VOICES.find(v => v.id === id) || VOICES[2];
let selectedVoice = store.get('voice', 'f1');

function renderVoices() {
  const box = $('#voices');
  box.innerHTML = '';
  const cats = [...new Set(VOICES.map(v => v.cat))];
  for (const cat of cats) {
    const wrap = document.createElement('div');
    wrap.innerHTML = `<div class="text-sm font-semibold text-violet-300 mb-1">${cat}</div><div class="grid grid-cols-1 sm:grid-cols-2 gap-2"></div>`;
    const grid = wrap.querySelector('.grid');
    for (const v of VOICES.filter(x => x.cat === cat)) {
      const el = document.createElement('div');
      el.className = 'voice' + (v.id === selectedVoice ? ' sel' : '');
      el.innerHTML = `<span class="text-sm">${v.label}</span><button class="btn !py-1 !px-2" title="Preview">▶</button>`;
      el.addEventListener('click', () => { selectedVoice = v.id; store.set('voice', v.id); renderVoices(); });
      el.querySelector('button').addEventListener('click', (ev) => { ev.stopPropagation(); preview(v, ev.currentTarget); });
      grid.appendChild(el);
    }
    box.appendChild(wrap);
  }
}

// ------------------------------------------------------------------ progress / status UI
let activeBar = $('#progBar'), activeStatus = $('#modelStatus');
listeners.progress.push((m) => {
  if (m.progress) activeBar.style.width = Math.min(100, m.progress).toFixed(0) + '%';
  activeStatus.textContent = `ဒေါင်းလုပ် ${m.stage}: ${m.file.split('/').pop()} ` + (m.progress ? m.progress.toFixed(0) + '%' : '') + (m.mb ? ` (${m.mb.toFixed(0)} MB)` : '');
});
listeners.status.push((m) => { activeStatus.textContent = m.text; });
listeners['gen-progress'].push((m) => {
  activeBar.style.width = Math.round(m.done / m.total * 100) + '%';
  activeStatus.textContent = `အသံထုတ်နေသည်… ${m.done}/${m.total}`;
});
function useUi(bar, status) { activeBar = $(bar); activeStatus = $(status); activeBar.style.width = '0%'; }

// ------------------------------------------------------------------ TTS: text box
const textEl = $('#text');
const updateCount = () => { $('#charCount').textContent = [...textEl.value].length.toLocaleString(); };
textEl.value = store.get('text', '');
textEl.addEventListener('input', () => { updateCount(); store.set('text', textEl.value); if ($('#storyToggle').checked) scheduleCharMap(); });
updateCount();

$('#btnClear').addEventListener('click', () => { textEl.value = ''; store.set('text', ''); updateCount(); renderCharMap(); textEl.focus(); });
$('#btnTxt').addEventListener('click', () => $('#txtFile').click());
$('#txtFile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  textEl.value = await f.text(); store.set('text', textEl.value); updateCount(); renderCharMap(); e.target.value = '';
});

const speed = $('#speed');
speed.value = store.get('speed', '1');
const showSpeed = () => { $('#speedVal').textContent = Number(speed.value).toFixed(1) + 'x'; store.set('speed', speed.value); };
speed.addEventListener('input', showSpeed); showSpeed();

$$('[data-pause]').forEach(b => b.addEventListener('click', () => {
  const tag = `[ရပ် ${b.dataset.pause}s]`;
  const s = textEl.selectionStart ?? textEl.value.length, e = textEl.selectionEnd ?? s;
  textEl.value = textEl.value.slice(0, s) + tag + textEl.value.slice(e);
  textEl.focus(); textEl.selectionStart = textEl.selectionEnd = s + tag.length;
  textEl.dispatchEvent(new Event('input'));
}));

// dictionary + model settings
$('#dict').value = store.get('dict', '');
$('#dict').addEventListener('input', () => store.set('dict', $('#dict').value));
$('#mMya').value = store.get('mMyaBase', DEFAULT_MYA);
$('#mKokoro').value = store.get('mKokoro', 'onnx-community/Kokoro-82M-v1.0-ONNX');
$('#mStt').value = store.get('mStt', 'onnx-community/whisper-base');
$('#btnSaveCfg').addEventListener('click', () => {
  store.set('mMyaBase', $('#mMya').value.trim()); store.set('mKokoro', $('#mKokoro').value.trim()); store.set('mStt', $('#mStt').value.trim());
  $('#modelStatus').textContent = 'Model settings သိမ်းပြီးပါပြီ။';
});

// ------------------------------------------------------------------ Story mode
const LINE_RE = /^\s*([^:：\n\[\]]{1,24})\s*[:：]\s*(.+)$/;
const storyMap = JSON.parse(store.get('storyMap', '{}'));
let charTimer;
const scheduleCharMap = () => { clearTimeout(charTimer); charTimer = setTimeout(renderCharMap, 300); };

$('#storyToggle').addEventListener('change', (e) => {
  $('#storyBox').classList.toggle('hidden-x', !e.target.checked);
  renderCharMap();
});
function renderCharMap() {
  const box = $('#charMap'); box.innerHTML = '';
  if (!$('#storyToggle').checked) return;
  const names = [];
  for (const line of textEl.value.split('\n')) { const m = line.match(LINE_RE); if (m && !names.includes(m[1].trim())) names.push(m[1].trim()); }
  if (!names.length) { box.innerHTML = '<p class="text-xs text-slate-400">ဇာတ်ကောင်အမည် မတွေ့သေးပါ (ဥပမာ - မောင်မောင်: မင်္ဂလာပါ)</p>'; return; }
  names.forEach((name, i) => {
    if (!storyMap[name]) storyMap[name] = VOICES[(i + 2) % VOICES.length].id;
    const row = document.createElement('div');
    row.className = 'flex items-center gap-2';
    const label = document.createElement('span'); label.className = 'text-sm flex-1 truncate'; label.textContent = name;
    const sel = document.createElement('select'); sel.className = 'field !w-auto !py-1';
    sel.innerHTML = VOICES.map(v => `<option value="${v.id}">${v.label}</option>`).join('');
    sel.value = storyMap[name];
    sel.addEventListener('change', () => { storyMap[name] = sel.value; store.set('storyMap', JSON.stringify(storyMap)); });
    row.append(label, sel); box.appendChild(row);
  });
  store.set('storyMap', JSON.stringify(storyMap));
}
renderCharMap();

function buildSegments() {
  const raw = textEl.value;
  if (!$('#storyToggle').checked) return [{ text: raw, voice: voiceById(selectedVoice) }];
  const segs = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(LINE_RE);
    segs.push(m ? { text: m[2], voice: voiceById(storyMap[m[1].trim()]) } : { text: line, voice: voiceById(selectedVoice) });
  }
  return segs;
}

// ------------------------------------------------------------------ TTS: generate / preview / output
let lastBlob = null;
function showOutput(blob) {
  lastBlob = blob;
  const p = $('#player');
  if (p.dataset.url) URL.revokeObjectURL(p.dataset.url);
  p.dataset.url = URL.createObjectURL(blob); p.src = p.dataset.url;
  $('#outCard').classList.remove('hidden-x');
  p.play().catch(() => {});
}

let busy = false;
$('#btnGen').addEventListener('click', async () => {
  if (busy) return;
  clearErr();
  if (!textEl.value.trim()) { showErr('စာအရင်ရိုက်ထည့်ပါ။'); return; }
  busy = true; $('#btnGen').disabled = true; $('#btnGen').textContent = '⏳ လုပ်နေသည်…';
  useUi('#progBar', '#modelStatus'); $('#modelStatus').textContent = 'စတင်နေသည်… (ပထမအကြိမ် မော်ဒယ်ဒေါင်းလုပ်ကြောင့် ကြာနိုင်သည်)';
  try {
    const r = await call('tts', { segments: buildSegments(), speed: Number(speed.value), dict: $('#dict').value, config: getConfig() });
    showOutput(new Blob([r.wav], { type: 'audio/wav' }));
    $('#progBar').style.width = '100%'; $('#modelStatus').textContent = 'ပြီးပါပြီ ✔';
  } catch (err) { showErr(err.message); $('#progBar').style.width = '0%'; }
  finally { busy = false; $('#btnGen').disabled = false; $('#btnGen').textContent = 'အသံထုတ်မည်'; refreshCacheInfo(); }
});

// ---- voice samples: "မြန်မာစကားပြောကို ဇော်မာန်က ဖန်တီးပေးထားပါတယ်" (generated once, then cached for offline replay)
const sampleKey = (v) => `/zmv-sample/${v.id}?m=${encodeURIComponent(getConfig().myaBase)}`;
async function getSample(v) {
  const cache = await caches.open('zmv-samples');
  const hit = await cache.match(sampleKey(v));
  if (hit) return hit.blob();
  const r = await call('tts', { segments: [{ text: SAMPLE_TEXT, voice: v }], speed: 1, dict: $('#dict').value, config: getConfig() });
  const blob = new Blob([r.wav], { type: 'audio/wav' });
  await cache.put(sampleKey(v), new Response(blob, { headers: { 'content-type': 'audio/wav' } }));
  return blob;
}
let previewAudio = null;
async function preview(v, btn) {
  if (busy) return;
  clearErr(); busy = true; btn.disabled = true; btn.textContent = '⏳';
  useUi('#progBar', '#modelStatus'); $('#modelStatus').textContent = 'နမူနာအသံ ပြင်ဆင်နေသည်…';
  try {
    const blob = await getSample(v);
    if (previewAudio) previewAudio.pause();
    previewAudio = new Audio(URL.createObjectURL(blob)); previewAudio.play();
    $('#modelStatus').textContent = 'ပြီးပါပြီ ✔';
  } catch (err) { showErr(err.message); }
  finally { busy = false; btn.disabled = false; btn.textContent = '▶'; refreshCacheInfo(); }
}

function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
$('#btnWav').addEventListener('click', () => lastBlob && download(lastBlob, `zaw-marn-voice-${Date.now()}.wav`));
$('#btnShare').addEventListener('click', async () => {
  if (!lastBlob) return;
  const file = new File([lastBlob], 'zaw-marn-voice.wav', { type: 'audio/wav' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file], title: 'Zaw Marn Voice' });
    else download(lastBlob, file.name);
  } catch (e) { if (e.name !== 'AbortError') download(lastBlob, file.name); }
});

// ------------------------------------------------------------------ STT
const transcript = $('#transcript');
const STT_SR = 16000;
let sttJobs = 0;

function setStt(text) { $('#sttStatus').textContent = text; }

async function sendStt(pcm16k) {
  sttJobs++;
  try {
    const r = await call('stt', { audio: pcm16k, config: getConfig() }, [pcm16k.buffer]);
    if (r.text) transcript.value += (transcript.value && !transcript.value.endsWith(' ') ? ' ' : '') + r.text;
  } catch (err) { setStt('⚠ ' + err.message); }
  finally { sttJobs--; if (!recording && sttJobs === 0) setStt('ပြီးပါပြီ ✔'); }
}

// mic recording (ScriptProcessor -> PCM chunks, flushed at pauses so words are not cut)
let recording = false, stream, ac, proc, srcNode, acc = [], accLen = 0;

function downsample(f32, from, to) {
  if (from === to) return new Float32Array(f32);
  const ratio = from / to, n = Math.floor(f32.length / ratio), out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const s = Math.floor(i * ratio), e = Math.min(f32.length, Math.floor((i + 1) * ratio));
    let sum = 0; for (let j = s; j < e; j++) sum += f32[j];
    out[i] = sum / Math.max(1, e - s);
  }
  return out;
}
function flushAcc(force) {
  if (!accLen) return;
  const merged = new Float32Array(accLen); let o = 0;
  for (const c of acc) { merged.set(c, o); o += c.length; }
  acc = []; accLen = 0;
  if (merged.length < ac.sampleRate * 0.5 && !force) return;
  sendStt(downsample(merged, ac.sampleRate, STT_SR));
}

$('#btnRec').addEventListener('click', async () => {
  if (recording) return;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (e) { setStt('⚠ မိုက်ခရိုဖုန်း ခွင့်ပြုချက် မရပါ'); return; }
  useUi('#sttBar', '#sttStatus');
  ac = new AudioContext();
  srcNode = ac.createMediaStreamSource(stream);
  proc = ac.createScriptProcessor(4096, 1, 1);
  proc.onaudioprocess = (e) => {
    if (!recording) return;
    const d = e.inputBuffer.getChannelData(0);
    acc.push(new Float32Array(d)); accLen += d.length;
    let rms = 0; for (let i = 0; i < d.length; i++) rms += d[i] * d[i]; rms = Math.sqrt(rms / d.length);
    const secs = accLen / ac.sampleRate;
    if ((secs >= 6 && rms < 0.012) || secs >= 20) flushAcc(false);
  };
  srcNode.connect(proc); proc.connect(ac.destination);
  recording = true;
  $('#micDot').classList.add('mic-live'); $('#btnRec').disabled = true; $('#btnStop').disabled = false;
  setStt('🔴 နားထောင်နေသည်… (စကားရပ်တိုင်း စာသားပြောင်းပေးပါမည်)');
});

$('#btnStop').addEventListener('click', () => {
  if (!recording) return;
  recording = false;
  flushAcc(true);
  proc.disconnect(); srcNode.disconnect(); stream.getTracks().forEach(t => t.stop()); ac.close();
  $('#micDot').classList.remove('mic-live'); $('#btnRec').disabled = false; $('#btnStop').disabled = true;
  setStt(sttJobs ? 'စာသားပြောင်းနေသည်…' : 'ပြီးပါပြီ ✔');
});

// audio file upload (mp3 / wav / m4a)
$('#btnAudio').addEventListener('click', () => $('#audioFile').click());
$('#audioFile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  useUi('#sttBar', '#sttStatus');
  try {
    setStt('အသံဖိုင် ဖတ်နေသည်…');
    const ab = await f.arrayBuffer();
    const tmp = new AudioContext();
    const buf = await tmp.decodeAudioData(ab); tmp.close();
    const off = new OfflineAudioContext(1, Math.ceil(buf.duration * STT_SR), STT_SR);
    const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
    const rendered = await off.startRendering();
    setStt('စာသားပြောင်းနေသည်… (ဖိုင်ရှည်လျှင် အချိန်ကြာနိုင်သည်)');
    await sendStt(new Float32Array(rendered.getChannelData(0)));
  } catch (err) { setStt('⚠ ဖိုင်ဖတ်မရပါ: ' + err.message); }
  e.target.value = '';
});

$('#btnCopy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(transcript.value); setStt('ကူးပြီးပါပြီ ✔'); }
  catch { transcript.select(); document.execCommand('copy'); setStt('ကူးပြီးပါပြီ ✔'); }
});
$('#btnTxtDl').addEventListener('click', () => {
  if (transcript.value) download(new Blob([transcript.value], { type: 'text/plain;charset=utf-8' }), `transcript-${Date.now()}.txt`);
});

// ------------------------------------------------------------------ storage / cache
async function refreshCacheInfo() {
  const el = $('#cacheInfo');
  try {
    let files = 0;
    if (window.caches) for (const k of await caches.keys()) files += (await (await caches.open(k)).keys()).length;
    const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
    const mb = est ? (est.usage / 1048576).toFixed(0) : '?';
    el.textContent = `သိမ်းထားသော ဖိုင် ${files} ခု · အသုံးပြုနေသော နေရာ ≈ ${mb} MB (ဒီ website စုစုပေါင်း)`;
  } catch { el.textContent = 'သိမ်းဆည်းမှု အချက်အလက် ဖတ်မရပါ'; }
}
$('#btnClearCache').addEventListener('click', async () => {
  if (!confirm('ဒေါင်းလုပ်လုပ်ထားသော မော်ဒယ်အားလုံး ဖျက်မလား? နောက်တစ်ခါသုံးလျှင် ပြန်ဒေါင်းရပါမည်။')) return;
  try {
    await call('reset');
    if (window.caches) for (const k of await caches.keys()) if (!k.startsWith('zmv-shell')) await caches.delete(k);
    store.set('offlineReady', '');
    updateBadge();
    if (indexedDB.databases) for (const db of await indexedDB.databases()) if (db.name && /transformers|onnx|kokoro/i.test(db.name)) indexedDB.deleteDatabase(db.name);
    $('#cacheInfo').textContent = 'ရှင်းပြီးပါပြီ ✔';
  } catch (e) { $('#cacheInfo').textContent = '⚠ ' + e.message; }
  setTimeout(refreshCacheInfo, 1500);
});

if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
renderVoices();
refreshCacheInfo();


// ------------------------------------------------------------------ offline preparation
function updateBadge() {
  const b = $('#offlineBadge');
  const ready = store.get('offlineReady', '') === '1';
  b.textContent = ready ? '● 100% Client-Side · Offline Ready ✔' : '● 100% Client-Side · Offline: မပြင်ဆင်ရသေး';
  b.className = 'text-xs px-3 py-1 rounded-full border ' + (ready ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-300' : 'border-amber-400/40 bg-amber-400/10 text-amber-300');
}
$('#btnPrepare').addEventListener('click', async () => {
  if (busy) return;
  if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) {
    $('#prepStatus').textContent = '⚠ စာမျက်နှာကို တစ်ကြိမ် Refresh လုပ်ပြီးမှ ပြန်နှိပ်ပါ (offline စနစ် စတင်ရန်လိုသည်)။'; return;
  }
  busy = true; $('#btnPrepare').disabled = true;
  useUi('#prepBar', '#prepStatus');
  try {
    const what = { mya: $('#pMya').checked, kokoro: $('#pKokoro').checked, stt: $('#pStt').checked };
    await call('prepare', { what, config: getConfig() });
    if (what.mya) {
      let i = 0;
      for (const v of VOICES) {
        $('#prepStatus').textContent = `voice နမူနာ ဖန်တီးနေသည် ${++i}/${VOICES.length}…`;
        $('#prepBar').style.width = Math.round(i / VOICES.length * 100) + '%';
        await getSample(v);
      }
    }
    $('#prepBar').style.width = '100%';
    $('#prepStatus').textContent = 'ပြီးပါပြီ ✔ အင်တာနက်ပိတ်ပြီး စမ်းကြည့်နိုင်ပါပြီ။';
    store.set('offlineReady', '1'); updateBadge();
  } catch (err) { $('#prepStatus').textContent = '⚠ ' + err.message; }
  finally { busy = false; $('#btnPrepare').disabled = false; refreshCacheInfo(); }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW:', e));
updateBadge();

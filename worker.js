// Zaw Marn Voice - worker.js (module worker)
// Heavy work only: model loading, text normalization, synthesis, WAV encoding, STT.

const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.0/+esm';
const KOKORO_URL = 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/+esm';
const OUT_SR = 24000;

let T = null;                       // transformers.js module
let mya = null, kokoro = null, stt = null;
let loaded = { mya: '', kokoro: '', stt: '' };

const post = (type, data = {}, transfer = []) => self.postMessage({ type, ...data }, transfer);
const progressCb = (stage) => (p) => {
  if (p.status === 'progress' && p.file) post('progress', { stage, file: p.file, progress: p.progress || 0 });
};

async function lib() {
  if (!T) {
    T = await import(TRANSFORMERS_URL);
    T.env.allowLocalModels = false;
    T.env.useBrowserCache = true;               // Cache API ("transformers-cache") => offline after first download
    try { T.env.backends.onnx.wasm.numThreads = 1; } catch (_) {} // no SharedArrayBuffer on many phones
  }
  return T;
}

// ---------------------------------------------------------------- engines
async function ensureMya(cfg) {
  if (!cfg.myaModel) throw new Error('Burmese TTS model ID မထည့်ရသေးပါ။ "🔧 အသံထွက် ပြင်မည်" → Model settings တွင် ONNX repo ID ထည့်ပါ။');
  if (mya && loaded.mya === cfg.myaModel) return;
  post('status', { text: 'Burmese TTS မော်ဒယ် ဖွင့်နေသည်…' });
  const { pipeline } = await lib();
  try {
    mya = await pipeline('text-to-speech', cfg.myaModel, { dtype: 'fp32', device: 'wasm', progress_callback: progressCb('Burmese TTS') });
  } catch (e) {
    mya = null;
    throw new Error('Burmese TTS မော်ဒယ် ဖွင့်မရပါ (' + cfg.myaModel + '): ' + (e.message || e) +
      ' — repo ထဲတွင် onnx/ ဖိုင်ရှိရမည် (facebook/mms-tts-mya တိုက်ရိုက်မရပါ၊ ONNX သို့ ပြောင်းထားရမည်)။');
  }
  loaded.mya = cfg.myaModel;
}

async function ensureKokoro(cfg) {
  if (kokoro && loaded.kokoro === cfg.kokoroModel) return;
  post('status', { text: 'Kokoro (English) မော်ဒယ် ဖွင့်နေသည်…' });
  const { KokoroTTS } = await import(KOKORO_URL);
  kokoro = await KokoroTTS.from_pretrained(cfg.kokoroModel, { dtype: 'q8', device: 'wasm', progress_callback: progressCb('Kokoro') });
  loaded.kokoro = cfg.kokoroModel;
}

async function ensureStt(cfg) {
  if (stt && loaded.stt === cfg.sttModel) return;
  post('status', { text: 'Whisper (STT) မော်ဒယ် ဖွင့်နေသည်…' });
  const { pipeline } = await lib();
  stt = await pipeline('automatic-speech-recognition', cfg.sttModel, { device: 'wasm', dtype: 'q8', progress_callback: progressCb('Whisper') });
  loaded.stt = cfg.sttModel;
}

// ---------------------------------------------------------------- text normalization (Myanmar)
const MM = /[\u1000-\u109F]/;
const SPEAKABLE = /[\p{L}\p{N}\p{M}]/u;
const D = ['သုည', 'တစ်', 'နှစ်', 'သုံး', 'လေး', 'ငါး', 'ခြောက်', 'ခုနစ်', 'ရှစ်', 'ကိုး'];

function numWords(s) {
  if (s.length > 7 || (s.length > 1 && s[0] === '0')) return [...s].map(d => D[+d]).join('');
  let n = +s;
  if (n === 0) return D[0];
  const units = [[1e6, 'သန်း'], [1e5, 'သိန်း'], [1e4, 'သောင်း'], [1e3, 'ထောင်'], [100, 'ရာ'], [10, 'ဆယ်']];
  let out = '';
  for (const [v, w] of units) {
    const q = Math.floor(n / v);
    if (q > 0) {
      n %= v;
      let word = D[q] + w;
      if (n > 0) word = word.replace(/ဆယ်$/, 'ဆယ့်').replace(/ရာ$/, 'ရာ့').replace(/ထောင်$/, 'ထောင့်');
      out += word;
    }
  }
  if (n > 0) out += D[n];
  return out;
}

function applyDict(text, dictText) {
  if (!dictText) return text;
  for (const line of dictText.split('\n')) {
    const i = line.indexOf('=');
    if (i < 1) continue;
    const from = line.slice(0, i).trim(), to = line.slice(i + 1).trim();
    if (from) text = text.split(from).join(to);
  }
  return text;
}

function normalizeMy(text) {
  text = text.normalize('NFC').replace(/[\u200B\uFEFF]/g, '');
  text = text.replace(/[၀-၉]/g, c => String('၀၁၂၃၄၅၆၇၈၉'.indexOf(c)));
  text = text.replace(/\d+/g, m => numWords(m));
  text = text.replace(/၊/g, ', ').replace(/။/g, '. ');
  return text.replace(/\s+/g, ' ').trim();
}

// Splits into [{pause:sec}|{text}] pieces (pause tags + sentences, long sentences chunked)
function tokenize(text, dictText) {
  text = applyDict(text, dictText);
  const parts = text.split(/(\[\s*ရပ်\s*\d+(?:\.\d+)?\s*s\s*\])/);
  const out = [];
  for (const p of parts) {
    const m = p.match(/^\[\s*ရပ်\s*(\d+(?:\.\d+)?)\s*s\s*\]$/);
    if (m) { out.push({ pause: Math.min(10, parseFloat(m[1])) }); continue; }
    const sentences = p.split(/(?<=[။\.!?؟])\s*|\n+/);
    for (let s of sentences) {
      s = s.trim();
      if (!SPEAKABLE.test(s)) continue;
      while (s.length > 220) {                      // keep VITS/Kokoro inputs short
        let cut = Math.max(s.lastIndexOf('၊', 200), s.lastIndexOf(',', 200), s.lastIndexOf(' ', 200));
        if (cut < 60) cut = 200;
        out.push({ text: s.slice(0, cut + 1) });
        s = s.slice(cut + 1).trim();
      }
      if (s) out.push({ text: s });
    }
  }
  return out;
}

// ---------------------------------------------------------------- DSP helpers
function resample(x, from, to) {
  if (from === to) return x;
  const n = Math.max(1, Math.floor(x.length * to / from));
  const y = new Float32Array(n), r = from / to;
  for (let i = 0; i < n; i++) {
    const p = i * r, i0 = Math.floor(p), i1 = Math.min(i0 + 1, x.length - 1), f = p - i0;
    y[i] = x[i0] * (1 - f) + x[i1] * f;
  }
  return y;
}

// Simple overlap-add time stretch (rate > 1 = faster). Basic quality; may add slight artifacts.
function stretch(x, rate, sr) {
  const win = Math.floor(sr * 0.04), hopS = win >> 1, hopA = Math.max(1, Math.round(hopS * rate));
  const n = Math.floor((x.length - win) / hopA) + 1;
  if (n < 2) return x;
  const out = new Float32Array(hopS * (n - 1) + win), norm = new Float32Array(out.length);
  const hann = new Float32Array(win);
  for (let j = 0; j < win; j++) hann[j] = 0.5 - 0.5 * Math.cos(2 * Math.PI * j / (win - 1));
  for (let i = 0; i < n; i++) {
    const a = i * hopA, s = i * hopS;
    for (let j = 0; j < win; j++) { out[s + j] += x[a + j] * hann[j]; norm[s + j] += hann[j]; }
  }
  for (let i = 0; i < out.length; i++) if (norm[i] > 1e-6) out[i] /= norm[i];
  return out;
}

function concat(chunks) {
  let len = 0; for (const c of chunks) len += c.length;
  const out = new Float32Array(len); let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function encodeWav(f32, sr) {
  const buf = new ArrayBuffer(44 + f32.length * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + f32.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, f32.length * 2, true);
  let o = 44;
  for (let i = 0; i < f32.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }
  return buf;
}

// ---------------------------------------------------------------- synthesis
async function synthPiece(text, voice, speed) {
  const clamp = (x) => Math.max(0.5, Math.min(2, x));
  if (MM.test(text)) {
    const r = await mya(normalizeMy(text));
    const f = voice.pitch || 1;
    let a = resample(r.audio, r.sampling_rate * f, OUT_SR);   // pitch (and tempo) x f
    const rate = speed / f;                                   // compensate tempo => net tempo = speed
    if (Math.abs(rate - 1) > 0.03) a = stretch(a, rate, OUT_SR);
    return a;
  }
  const f = voice.enPitch || 1;
  const r = await kokoro.generate(text, { voice: voice.kokoro || 'af_heart', speed: clamp(speed / f) });
  let a = r.audio;
  const sr = r.sampling_rate || OUT_SR;
  if (f !== 1) a = resample(a, sr * f, OUT_SR); else a = resample(a, sr, OUT_SR);
  return a;
}

async function synth(segments, speed, dict, cfg, id) {
  const all = segments.map(s => s.text).join('\n');
  const stripped = all.replace(/\[\s*ရပ်\s*[\d.]+\s*s\s*\]/g, '');
  if (MM.test(stripped)) await ensureMya(cfg);
  if (/[A-Za-z]/.test(stripped.replace(/[\u1000-\u109F]/g, ''))) await ensureKokoro(cfg);

  const jobs = [];
  for (const seg of segments) {
    for (const p of tokenize(seg.text, dict)) jobs.push({ ...p, voice: seg.voice });
    jobs.push({ pause: 0.25 });
  }
  const speakable = jobs.filter(j => j.text).length;
  if (!speakable) throw new Error('ဖတ်ရန် စာမရှိပါ။');

  const chunks = []; let done = 0;
  for (const j of jobs) {
    if (j.pause) { chunks.push(new Float32Array(Math.floor(j.pause * OUT_SR))); continue; }
    chunks.push(await synthPiece(j.text, j.voice, speed));
    post('gen-progress', { id, done: ++done, total: speakable });
  }
  const pcm = concat(chunks);
  return encodeWav(pcm, OUT_SR);
}

// ---------------------------------------------------------------- message loop (sequential)
async function handle(msg) {
  switch (msg.type) {
    case 'tts': {
      post('status', { text: 'အသံထုတ်နေသည်…' });
      const wav = await synth(msg.segments, msg.speed, msg.dict, msg.config, msg.id);
      post('tts-result', { id: msg.id, wav }, [wav]);
      post('status', { text: 'ပြီးပါပြီ ✔' });
      break;
    }
    case 'stt': {
      await ensureStt(msg.config);
      post('status', { text: 'စာသားပြောင်းနေသည်…' });
      const out = await stt(msg.audio, {
        language: msg.config.sttLang || 'burmese', task: 'transcribe',
        chunk_length_s: 30, stride_length_s: 5, return_timestamps: false,
      });
      post('stt-result', { id: msg.id, text: (out.text || '').trim() });
      break;
    }
    case 'reset':
      mya = kokoro = stt = null; loaded = { mya: '', kokoro: '', stt: '' };
      post('reset-done', { id: msg.id });
      break;
  }
}

let chain = Promise.resolve();
self.onmessage = (e) => {
  const msg = e.data;
  chain = chain.then(() => handle(msg)).catch(err => post('error', { id: msg.id, message: String(err && err.message || err) }));
};

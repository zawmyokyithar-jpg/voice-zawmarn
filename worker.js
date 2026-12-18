/* Zaw Marn Voice — inference worker (ES module).
 * TTS: Nara Mini v1 (Burmese) via the SagaPyaw frontend + ONNX Runtime Web; Kokoro-82M (English) via kokoro-js.
 * STT: ONNX export of freococo/myanmar_asr.
 */

const ORT_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const ORT_URL = ORT_BASE + 'ort.webgpu.bundle.min.mjs';
const KOKORO_URL = 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/+esm';
// Burmese G2P + Nara inference (Apache-2.0). A local copy in ./vendor/ wins over the CDN.
const SAGA_URLS = [
  './vendor/sagapyaw.mjs',
  'https://cdn.jsdelivr.net/gh/kowinhtike/SagaPyaw@main/dist/sagapyaw.mjs',
];
const NARA_BASE = 'https://huggingface.co/YeeNyunn/nara-mini-v1/resolve/main/onnx/';
const ASR_BASE = 'https://huggingface.co/thura2/freococo-myanmar-asr-onnx/resolve/main/';
const MODEL_CACHE = 'zmv-models-v1';
const RATE = 24000;

let ort, saga, nara = null, kokoro = null, asr = null;
let cancelled = false;
// Rendered sentences are kept so that regenerating after an edit only renders what changed.
const pcmCache = new Map();
let pcmCached = 0;
const PCM_LIMIT = RATE * 60 * 8; // 8 minutes, about 46 MB

function remember(key, pcm) {
  pcmCache.set(key, pcm);
  pcmCached += pcm.length;
  for (const [k, v] of pcmCache) {
    if (pcmCached <= PCM_LIMIT) break;
    pcmCache.delete(k);
    pcmCached -= v.length;
  }
}
let queue = Promise.resolve();

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

self.onmessage = ({ data }) => {
  if (data.type === 'cancel') { cancelled = true; return; }
  // Jobs run one at a time: ONNX sessions are not re-entrant.
  queue = queue.then(async () => {
    try {
      const handler = { tts: runTTS, plan: runPlan, stt: runSTT, analyze: runAnalyze, prefetch: runPrefetch, release: releaseAll }[data.type];
      const result = await handler(data);
      post({ type: 'done', id: data.id, ...(result || {}) }, result?.wav ? [result.wav] : []);
    } catch (err) {
      console.error(err);
      post({ type: 'error', id: data.id, message: String(err?.message || err) });
    }
  });
};

/* ───────────── Loading ───────────── */

async function loadORT() {
  if (ort) return ort;
  ort = await import(ORT_URL);
  ort.env.wasm.wasmPaths = ORT_BASE;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  if (self.name === 'single-thread') ort.env.wasm.numThreads = 1;
  return ort;
}

async function loadSaga() {
  if (saga) return saga;
  let last;
  for (const url of SAGA_URLS) {
    try { return (saga = await import(url)); } catch (e) { last = e; }
  }
  throw new Error('Burmese frontend (sagapyaw.mjs) ကို ဖွင့်မရပါ: ' + last?.message);
}

async function cachedBytes(url, label) {
  const cache = await caches.open(MODEL_CACHE);
  const hit = await cache.match(url);
  if (hit) return new Uint8Array(await hit.arrayBuffer());

  const res = await fetch(url);
  if (!res.ok) throw new Error(`${label}: download failed (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const parts = [];
  let got = 0, lastPost = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (cancelled) { await reader.cancel(); throw new Error('cancelled'); }
    parts.push(value);
    got += value.length;
    if (Date.now() - lastPost > 150) {
      lastPost = Date.now();
      post({ type: 'download', label, loaded: got, total });
    }
  }
  post({ type: 'download', label, loaded: got, total: got });
  const blob = new Blob(parts);
  parts.length = 0;
  try {
    await cache.put(url, new Response(blob, { headers: { 'content-length': String(blob.size) } }));
  } catch (e) {
    post({ type: 'warn', message: 'Storage ပြည့်နေသဖြင့် model ကို သိမ်းမထားနိုင်ပါ' });
  }
  return new Uint8Array(await blob.arrayBuffer());
}

async function createSession(bytes, backend) {
  await loadORT();
  if (backend === 'webgpu' && navigator.gpu) {
    try {
      return await ort.InferenceSession.create(bytes, { executionProviders: ['webgpu'] });
    } catch (e) {
      post({ type: 'warn', message: 'WebGPU မရသဖြင့် WASM သို့ ပြောင်းပါသည်' });
    }
  }
  return ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
}

/** Only one Nara voice stays in memory (each is ~181 MB). */
async function loadNara(spec, backend) {
  const key = `${spec.key}|${backend}`;
  if (nara?.key === key) return nara.synth;
  if (nara) { await nara.synth.dispose?.(); nara = null; }
  await loadSaga();
  await loadORT();

  const get = async (file) => spec.files
    ? new Uint8Array(await spec.files[file].arrayBuffer())
    : cachedBytes(`${NARA_BASE}${spec.base}/${file}`, `${spec.base} / ${file}`);

  // A custom style profile replaces only voice.json and reuses the base voice's graphs.
  const metaBytes = spec.meta ? new Uint8Array(await spec.meta.arrayBuffer()) : await get('voice.json');
  const meta = JSON.parse(new TextDecoder().decode(metaBytes));
  const encBytes = await get('encoder.onnx');
  const encoder = await createSession(encBytes, backend);
  const decBytes = await get('decoder.onnx');
  const decoder = await createSession(decBytes, backend);
  const synth = await saga.SagaSynthesizer.fromSessions(ort, encoder, decoder, meta);
  nara = { key, synth };
  return synth;
}

async function loadKokoro(backend) {
  const useGPU = backend === 'webgpu' && !!navigator.gpu;
  const key = useGPU ? 'webgpu' : 'wasm';
  if (kokoro?.key === key) return kokoro.tts;
  const { KokoroTTS } = await import(KOKORO_URL);
  const make = (device, dtype) => KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
    device, dtype,
    progress_callback: (p) => {
      if (p.status === 'progress') post({ type: 'download', label: `Kokoro / ${p.file}`, loaded: p.loaded, total: p.total });
    },
  });
  let tts;
  try { tts = await make(key, useGPU ? 'fp32' : 'q8'); }
  catch (e) { if (!useGPU) throw e; tts = await make('wasm', 'q8'); }
  kokoro = { key, tts };
  return tts;
}

async function releaseAll() {
  await nara?.synth.dispose?.();
  await asr?.session.release?.();
  nara = kokoro = asr = null;
}

/* ───────────── English words inside Burmese text ─────────────
 * Nara cannot pronounce Latin letters. Common loanwords are respelled in Burmese below (add your own
 * under "အသံထွက် ပြင်မည်"; your entries win). Other English runs go to the Kokoro English voice.
 */
const LOAN = {
  subscribe: 'ဆပ်စ်ကရိုက်ဘ်', like: 'လိုက်ခ်', share: 'ရှဲယာ', comment: 'ကွန်မန့်', channel: 'ချန်နယ်',
  video: 'ဗီဒီယို', youtube: 'ယူကျူ့ဘ်', facebook: 'ဖေ့စ်ဘွတ်ခ်', google: 'ဂူးဂဲလ်', tiktok: 'တစ်တော့ခ်',
  instagram: 'အင်စတာဂရမ်', telegram: 'တယ်လီဂရမ်', viber: 'ဗိုင်ဘာ', messenger: 'မက်ဆင်ဂျာ',
  website: 'ဝက်ဘ်ဆိုက်', internet: 'အင်တာနက်', online: 'အွန်လိုင်း', offline: 'အော့ဖ်လိုင်း',
  app: 'အက်ပ်', download: 'ဒေါင်းလုဒ်', upload: 'အပ်လုဒ်', email: 'အီးမေးလ်', wifi: 'ဝိုင်ဖိုင်', 'wi-fi': 'ဝိုင်ဖိုင်',
  ok: 'အိုကေ', okay: 'အိုကေ', hello: 'ဟယ်လို', hi: 'ဟိုင်း', bye: 'ဘိုင်', sorry: 'ဆောရီး', please: 'ပလီးစ်',
  'thank you': 'သင့်ခ်ယူး', thanks: 'သင့်ခ်စ်', mobile: 'မိုဘိုင်း', computer: 'ကွန်ပျူတာ', laptop: 'လက်ပ်တော့ပ်',
  software: 'ဆော့ဖ်ဝဲ', game: 'ဂိမ်း', news: 'နယူးစ်', live: 'လိုက်ဗ်', link: 'လင့်ခ်', click: 'ကလစ်',
  notification: 'နိုတီဖီကေးရှင်း', bell: 'ဘဲလ်', follow: 'ဖော်လိုး', post: 'ပို့စ်', page: 'ပေ့ချ်', group: 'ဂရုပ်',
  account: 'အကောင့်', password: 'ပတ်စ်ဝပ်', login: 'လော့ဂ်အင်', zoom: 'ဇူးမ်', meeting: 'မီတင်',
  project: 'ပရောဂျက်', team: 'တီးမ်', chatgpt: 'ချက်ဂျီပီတီ', claude: 'ကလော့ဒ်',
};
const LETTERS = {
  A: 'အေ', B: 'ဘီ', C: 'စီ', D: 'ဒီ', E: 'အီး', F: 'အက်ဖ်', G: 'ဂျီ', H: 'အိတ်ချ်', I: 'အိုင်', J: 'ဂျေ',
  K: 'ကေ', L: 'အယ်လ်', M: 'အမ်', N: 'အန်', O: 'အို', P: 'ပီ', Q: 'ကျူး', R: 'အာ', S: 'အက်စ်', T: 'တီ',
  U: 'ယူ', V: 'ဗွီ', W: 'ဒဗလျူ', X: 'အက်စ်', Y: 'ဝိုင်', Z: 'ဇက်',
};
const LOAN_RE = new RegExp('\\b(' + Object.keys(LOAN).sort((a, b) => b.length - a.length)
  .map((k) => k.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')).join('|') + ')\\b', 'gi');

/** mode: 'auto' | 'burmese' respell known words and spell acronyms; 'english' leaves everything to the English voice. */
function respellEnglish(text, mode) {
  if (mode === 'english') return text;
  return text
    .replace(LOAN_RE, (m) => LOAN[m.toLowerCase()])
    .replace(/\b[A-Z]{2,6}\b/g, (m) => [...m].map((c) => LETTERS[c]).join(''));
}

/** Split a sentence into Burmese runs and runs of English words. */
function splitEnglish(sentence) {
  const re = /[A-Za-z][A-Za-z0-9'’.\-]*(?:[ \t]+[A-Za-z][A-Za-z0-9'’.\-]*)*/g;
  const runs = [];
  let last = 0, m;
  while ((m = re.exec(sentence))) {
    if (m.index > last) runs.push({ text: sentence.slice(last, m.index) });
    runs.push({ text: m[0], english: true });
    last = re.lastIndex;
  }
  if (last < sentence.length) runs.push({ text: sentence.slice(last) });
  return runs.filter((r) => /[\p{L}\p{N}]/u.test(r.text)).map((r) => ({ ...r, text: r.text.trim() }));
}

/** The English voice that sits next to a Burmese one: same gender family, same pitch/tempo shaping. */
function inlineEnglishVoice(v) {
  const male = v.group === 'm' || ['ko-banyar', 'htet-myat'].includes(v.base);
  return { engine: 'kokoro', kokoroVoice: male ? 'am_michael' : 'af_heart', semitones: v.semitones || 0, tempo: v.tempo || 1 };
}

/* ───────────── Voice styles: [ကြောက်လန့်] စာသား ─────────────
 * Nara has no emotion control. A style only changes pitch, speed, loudness and (for fear) a slight tremble.
 * A tag applies to the rest of its line, until [ပုံမှန်] or the next tag. "[ကြောက်လန့် 1.5]" makes it stronger.
 */
const STYLES = {
  ကြောက်လန့်: { semitones: 2.5, tempo: 1.12, peak: 0.85, tremolo: [7, 0.22], alias: ['ကြောက်လန့်တကြား', 'ကြောက်', 'တုန်လှုပ်'] },
  ဒေါသ: { semitones: 1, tempo: 1.1, peak: 1, alias: ['ဒေါသထွက်', 'ဒေါသကြီး', 'ဆူ'] },
  ဝမ်းနည်း: { semitones: -2, tempo: 0.85, peak: 0.6, alias: ['ဝမ်းနည်းကြေကွဲ', 'ဝမ်းနည်းစွာ', 'ငို'] },
  ပျော်: { semitones: 1.5, tempo: 1.08, peak: 0.92, alias: ['ပျော်ရွှင်', 'ဝမ်းသာ'] },
  အံ့ဩ: { semitones: 3, tempo: 1.03, peak: 0.95, alias: ['အံ့သြ', 'အံ့ဩတကြီး'] },
  တိုးတိုး: { semitones: -0.5, tempo: 0.92, peak: 0.4, alias: ['တိုးတိုးလေး', 'ကိုယ်တိုင်ပြော'] },
  အော်: { semitones: 2, tempo: 1.05, peak: 1, alias: ['အော်ဟစ်', 'ဟစ်'] },
  နှေး: { semitones: 0, tempo: 0.8, peak: 0.85, alias: ['ဖြည်းဖြည်း'] },
  မြန်: { semitones: 0, tempo: 1.25, peak: 0.85, alias: ['အမြန်', 'မြန်မြန်'] },
};
/* Tags are compared after canonicalising: keyboards and the chips can produce sequences that look the same
 * but differ in code points (asat/dot-below order, medial/ေ order, digit ၀ typed for the letter ဝ, zero-width marks). */
const canonTag = (s) => s.normalize('NFC').replace(/[\s​-‍﻿]/g, '')
  .replace(/ေ([ျ-ှ]+)/g, '$1ေ')
  .replace(/၀/g, 'ဝ');
const STYLE_NAMES = {};
for (const [name, st] of Object.entries(STYLES)) { STYLE_NAMES[canonTag(name)] = name; for (const a of st.alias) STYLE_NAMES[canonTag(a)] = name; }
STYLE_NAMES[canonTag('ပုံမှန်')] = null;
// Any [name] or [name amount]; whether "name" is a style is decided in parseStyles, so [ရပ် 1s] is left alone.
const STYLE_RE_SRC = '\\[\\s*([^\\[\\]\\n]*?)\\s*([0-9၀-၉]+(?:\\.[0-9၀-၉]+)?)?\\s*\\]';

function styleFor(name, amount) {
  const base = STYLE_NAMES[name] && STYLES[STYLE_NAMES[name]];
  if (!base) return null; // [ပုံမှန်]
  const k = Math.min(2, Math.max(0.3, amount ? Number(amount.replace(/[၀-၉]/g, (c) => c.charCodeAt(0) - 0x1040)) : 1)) || 1;
  return {
    semitones: base.semitones * k,
    tempo: 1 + (base.tempo - 1) * k,
    peak: Math.min(1, Math.max(0.2, 0.85 + (base.peak - 0.85) * k)),
    tremolo: base.tremolo ? [base.tremolo[0], Math.min(0.6, base.tremolo[1] * k)] : null,
  };
}

/** Split text into [{ text, style }]. A style lasts until the end of its line. */
function parseStyles(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const re = new RegExp(STYLE_RE_SRC, 'g');
    let style = null, last = 0, m;
    const push = (t) => { if (t.trim()) out.push({ text: t, style }); };
    while ((m = re.exec(line))) {
      const key = canonTag(m[1]);
      if (!Object.hasOwn(STYLE_NAMES, key)) continue; // not a style tag (for example [ရပ် 1s]): keep it in the text
      push(line.slice(last, m.index));
      style = styleFor(key, m[2]);
      last = re.lastIndex;
    }
    push(line.slice(last));
  }
  return out;
}

/** Amplitude tremble (hz, depth 0..1), applied in place. */
function tremolo(x, hz, depth) {
  for (let i = 0; i < x.length; i++) x[i] *= 1 - depth / 2 + (depth / 2) * Math.sin((2 * Math.PI * hz * i) / RATE);
  return x;
}

/* ───────────── Text preprocessing ───────────── */

function applyDictionary(text, dict) {
  // Longest match first so a short entry cannot break a longer one.
  return [...(dict || [])]
    .filter((d) => d.from)
    .sort((a, b) => b.from.length - a.from.length)
    .reduce((t, d) => t.split(d.from).join(d.to), text);
}

/** "[ရပ် 1s]" (also Burmese digits) becomes a silence segment. */
function parsePauses(text) {
  const latin = (s) => s.replace(/[၀-၉]/g, (c) => String(c.charCodeAt(0) - 0x1040));
  const out = [];
  const re = /\[\s*ရပ်\s*([0-9၀-၉]+(?:\.[0-9၀-၉]+)?)\s*s?\s*\]/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ pause: Math.min(10, Number(latin(m[1]))) });
    last = re.lastIndex;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

function splitSentences(text, limit = 180) {
  const clean = text.replace(/[​﻿]/g, '').normalize('NFC');
  const sentences = clean.match(/[^။!?\n]+[။!?]*/g) || [];
  const out = [];
  for (let s of sentences) {
    s = s.trim();
    if (!/[\p{L}\p{N}]/u.test(s)) continue;
    while (s.length > limit) {
      let cut = Math.max(s.lastIndexOf('၊', limit), s.lastIndexOf(' ', limit));
      if (cut < limit / 3) {
        // No punctuation or space: cut before a syllable-initial consonant.
        cut = limit;
        while (cut > 1 && !/^[က-အ](?![်္])/.test(s.slice(cut))) cut--;
        if (cut <= 1) cut = limit;
      } else cut += 1;
      out.push(s.slice(0, cut).trim());
      s = s.slice(cut).trim();
    }
    if (s) out.push(s);
  }
  return out;
}

/* ───────────── DSP ───────────── */

/** WSOLA time-stretch: changes duration by `factor` without changing pitch. */
function stretch(x, factor) {
  if (Math.abs(factor - 1) < 0.002 || x.length < 2048) return x;
  const N = 960, hop = N / 2, search = 240;
  const outLen = Math.round(x.length * factor);
  const out = new Float32Array(outLen + N);
  const norm = new Float32Array(outLen + N);
  const win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  let prev = 0;
  for (let o = 0; o < outLen; o += hop) {
    const ideal = Math.min(Math.round(o / factor), Math.max(0, x.length - N));
    let best = ideal;
    if (o > 0) {
      const target = prev + hop; // what would naturally follow the previous frame
      let bestScore = -Infinity;
      for (let p = Math.max(0, ideal - search); p <= Math.min(x.length - N, ideal + search); p += 2) {
        let c = 0, e = 1e-9;
        for (let i = 0; i < hop; i += 4) {
          const a = x[p + i];
          c += a * (x[target + i] || 0);
          e += a * a;
        }
        const score = c / Math.sqrt(e);
        if (score > bestScore) { bestScore = score; best = p; }
      }
    }
    for (let i = 0; i < N; i++) {
      out[o + i] += (x[best + i] || 0) * win[i];
      norm[o + i] += win[i];
    }
    prev = best;
  }
  for (let i = 0; i < outLen; i++) if (norm[i] > 1e-6) out[i] /= norm[i];
  return out.slice(0, outLen);
}

/** Remove the near-silent lead-in and tail around a sentence (keeps 60 ms) so sentences join smoothly. */
function trimSilence(x, rate = RATE) {
  let peak = 0;
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  const thr = Math.max(0.005, peak * 0.02);
  let a = 0, b = x.length;
  while (a < b && Math.abs(x[a]) < thr) a++;
  while (b > a && Math.abs(x[b - 1]) < thr) b--;
  if (b <= a) return x;
  const pad = Math.round(rate * 0.06);
  return x.subarray(Math.max(0, a - pad), Math.min(x.length, b + pad));
}

function resample(x, ratio) {
  if (Math.abs(ratio - 1) < 1e-3) return x;
  const out = new Float32Array(Math.floor(x.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const p = i * ratio, j = Math.floor(p), f = p - j;
    out[i] = x[j] * (1 - f) + (x[j + 1] ?? x[j]) * f;
  }
  return out;
}

function shapeVoice(pcm, semitones = 0, speed = 1) {
  const p = Math.pow(2, semitones / 12);
  return resample(stretch(pcm, p / speed), p);
}

function concat(parts) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function normalizePeak(x, target = 0.92) {
  let peak = 0;
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  if (peak < 1e-4) return x;
  const g = Math.min(target / peak, 8);
  for (let i = 0; i < x.length; i++) x[i] *= g;
  return x;
}

function encodeWav(samples, rate) {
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
  return buf;
}

/** Median fundamental frequency (Hz) of a reference clip, by autocorrelation. */
function medianPitch(x, rate) {
  const N = Math.round(rate * 0.04), minLag = Math.floor(rate / 450), maxLag = Math.ceil(rate / 70);
  const found = [];
  for (let s = 0; s + N + maxLag < x.length && s < rate * 30; s += N) {
    let e = 0;
    for (let i = 0; i < N; i++) e += x[s + i] ** 2;
    if (Math.sqrt(e / N) < 0.02) continue;
    const corr = [];
    let max = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let c = 0, a = 0, b = 0;
      for (let i = 0; i < N; i++) {
        c += x[s + i] * x[s + i + lag];
        a += x[s + i] ** 2;
        b += x[s + i + lag] ** 2;
      }
      corr[lag] = c / Math.sqrt(a * b + 1e-12);
      max = Math.max(max, corr[lag]);
    }
    if (max < 0.6) continue;
    // Take the first strong peak to avoid picking an octave below.
    let lag = minLag;
    while (lag <= maxLag && corr[lag] < 0.9 * max) lag++;
    while (lag < maxLag && corr[lag + 1] > corr[lag]) lag++;
    found.push(rate / lag);
  }
  found.sort((a, b) => a - b);
  return found.length ? found[found.length >> 1] : 0;
}

/* ───────────── TTS job ───────────── */

/** Text → units: sentences, pauses, which voice reads each and in which style. Nothing is rendered here. */
function buildUnits(segments, dictionary, english) {
  const units = [];
  for (const seg of segments) {
    for (const chunk of parseStyles(seg.text)) for (const part of parsePauses(chunk.text)) {
      if (part.pause !== undefined) { units.push({ pause: part.pause }); continue; }
      for (const s of splitSentences(respellEnglish(applyDictionary(part.text, dictionary), english))) {
        if (seg.voice.engine !== 'nara' || english === 'burmese') { units.push({ text: s, voice: seg.voice, style: chunk.style }); continue; }
        // English words in a Burmese sentence are read by the English voice and joined without a pause.
        splitEnglish(s).forEach((r, i) => units.push({
          text: r.text, noGap: i > 0, style: chunk.style,
          voice: r.english ? inlineEnglishVoice(seg.voice) : seg.voice,
          host: r.english ? seg.voice.key : undefined,
        }));
      }
    }
  }
  return units;
}

/* Normally one call renders a whole text. With `units` + `raw` it renders only those units (a batch made by the
 * page from runPlan) and posts every finished unit as { type: 'unit' }; the page joins them from several workers. */
async function runTTS({ id, segments, dictionary, speed, backend, stream, english = 'auto', units: given, raw }) {
  cancelled = false;
  const units = given || buildUnits(segments, dictionary, english);
  const speakable = units.filter((u) => u.text);
  if (!speakable.length) throw new Error('ဖတ်ရန် စာသား မရှိပါ');
  if (stream) { // a short first piece means sound starts sooner
    const first = speakable[0];
    const [head, ...rest] = splitSentences(first.text, 80);
    if (rest.length) {
      const extra = { text: rest.join(' '), voice: first.voice, noGap: true, style: first.style };
      first.text = head;
      units.splice(units.indexOf(first) + 1, 0, extra);
      speakable.splice(1, 0, extra);
    }
  }
  const totalChars = speakable.reduce((n, u) => n + u.text.length, 0);
  let doneChars = 0;
  const gap = new Float32Array(Math.round((RATE * 0.2) / speed));
  const gapAfter = (i) => (units[i + 1]?.text && !units[i + 1].noGap ? [gap] : []);
  const silence = (s) => new Float32Array(Math.round(RATE * s));
  let sent = 0;
  // Hand over finished audio in reading order, even though rendering is grouped by model.
  const flushStream = () => {
    for (; stream && sent < units.length; sent++) {
      const u = units[sent];
      if (u.text && !u.pcm) return;
      const pcm = u.pause !== undefined ? silence(u.pause)
        : concat([u.pcm, ...gapAfter(sent)]);
      post({ type: 'chunk', id, pcm }, [pcm.buffer]);
    }
  };

  // Render grouped by model so a story does not reload a model on every speaker change.
  const modelKey = (v) => (v.engine === 'kokoro' ? 'kokoro' : v.key);
  const group = (u) => u.host || modelKey(u.voice); // inline English stays in reading order beside its Burmese voice
  const order = [...speakable].sort((a, b) => group(a).localeCompare(group(b)));
  let noKokoro = false, warnedKokoro = false;
  let n = 0;
  for (const u of order) {
    await new Promise((r) => setTimeout(r)); // let a cancel message arrive
    if (cancelled) throw new Error('cancelled');
    const v = u.voice;
    const key = [v.engine === 'kokoro' ? v.kokoroVoice : v.key, backend, u.text].join('|');
    let pcm = pcmCache.get(key);
    if (!pcm) {
      if (v.engine === 'kokoro') {
        if (u.host && !kokoro && !warnedKokoro) {
          warnedKokoro = true;
          post({ type: 'warn', message: 'English စာလုံးများကို English အသံ (Kokoro) ဖြင့် ဖတ်ပါမည် — ပထမအကြိမ် ~90 MB ဒေါင်းပါမယ်' });
        }
        try {
          if (noKokoro) throw new Error('unavailable');
          const tts = await loadKokoro(backend);
          pcm = (await tts.generate(u.text, { voice: v.kokoroVoice })).audio;
        } catch (e) {
          if (!u.host) throw e;
          if (!noKokoro) post({ type: 'warn', message: 'English အသံ (Kokoro) မရနိုင်ပါ — English စာလုံးများကို ကျော်ထားသည်: ' + String(e?.message || e) });
          noKokoro = true;
          pcm = new Float32Array(0);
        }
      } else {
        if (/[A-Za-z]{2,}/.test(u.text)) {
          post({ type: 'warn', message: 'Nara အသံသည် အင်္ဂလိပ်စာလုံးကို ကျော်သွားနိုင်ပါသည်။ "အသံထွက် ပြင်မည်" တွင် မြန်မာလို အစားထိုးပါ' });
        }
        const synth = await loadNara(v, backend);
        post({ type: 'progress', id, done: n, total: speakable.length, chars: doneChars, totalChars });
        pcm = await synth.synthesize(u.text);
      }
      pcm = Float32Array.from(pcm);
      if (pcm.length) remember(key, pcm);
    }
    // Each unit gets its own peak level: equal for plain speech (a Burmese and an English voice stay balanced),
    // different for styles such as [တိုးတိုး] or [အော်].
    const st = u.style || { semitones: 0, tempo: 1, peak: 0.85, tremolo: null };
    const shaped = Float32Array.from(shapeVoice(trimSilence(pcm), (v.semitones || 0) + st.semitones, speed * (v.tempo || 1) * st.tempo));
    if (st.tremolo) tremolo(shaped, st.tremolo[0], st.tremolo[1]);
    u.pcm = normalizePeak(shaped, st.peak);
    if (raw) post({ type: 'unit', id, i: u.idx, pcm: u.pcm }, [u.pcm.buffer]);
    flushStream();
    doneChars += u.text.length;
    post({ type: 'progress', id, done: ++n, total: speakable.length, chars: doneChars, totalChars });
  }
  flushStream(); // trailing pauses
  if (raw) return {}; // the page joins the units itself

  const out = [];
  units.forEach((u, i) => {
    if (u.pause !== undefined) out.push(silence(u.pause));
    else {
      out.push(u.pcm, ...gapAfter(i));
    }
  });
  const samples = normalizePeak(concat(out));
  const peaks = new Float32Array(400);
  for (let i = 0; i < samples.length; i++) {
    const b = Math.floor((i * peaks.length) / samples.length);
    peaks[b] = Math.max(peaks[b], Math.abs(samples[i]));
  }
  return { wav: encodeWav(samples, RATE), peaks, seconds: samples.length / RATE };
}

async function runPlan({ segments, dictionary, english = 'auto' }) {
  return { units: buildUnits(segments, dictionary, english) };
}

async function runAnalyze({ samples, rate }) {
  return { pitch: medianPitch(samples, rate) };
}

/** Download a voice's model files into the cache without loading them into memory. */
async function runPrefetch({ model, backend }) {
  cancelled = false;
  if (model === 'kokoro') {
    const tts = await loadKokoro(backend);
    // Voice files are fetched on first use, so fetch them now to make the voices work offline.
    for (const voice of ['af_heart', 'am_michael']) await tts.generate('Hi', { voice });
    return {};
  }
  const cache = await caches.open(MODEL_CACHE);
  for (const f of ['voice.json', 'encoder.onnx', 'decoder.onnx']) {
    const url = `${NARA_BASE}${model}/${f}`;
    if (!(await cache.match(url))) await cachedBytes(url, `${model} / ${f}`);
  }
  return {};
}

/* ───────────── STT job ───────────── */

function parseVocab(json) {
  const v = json.vocab ?? json.tokens ?? json;
  if (Array.isArray(v)) return v;
  const table = [];
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === 'number') table[val] = k;
    else table[Number(k)] = val;
  }
  return table;
}

function ctcDecode(ids, vocab) {
  const out = [];
  let prev = -1;
  for (const id of ids) {
    if (id !== prev && id !== 0) {
      const tok = vocab[id];
      if (tok !== undefined && !/^<.*>$|^\[.*\]$/.test(tok)) out.push(tok);
    }
    prev = id;
  }
  return out.join('').replace(/[|▁]/g, ' ').trim();
}

/** Accepts per-frame ids, or [1, T, V] scores (argmax taken here). */
function toIds(tensor) {
  const { data, dims, type } = tensor;
  if (!type.startsWith('float')) return Array.from(data, Number);
  const V = dims[dims.length - 1];
  const ids = [];
  for (let t = 0; t * V < data.length; t++) {
    let best = 0;
    for (let k = 1; k < V; k++) if (data[t * V + k] > data[t * V + best]) best = k;
    ids.push(best);
  }
  return ids;
}

/** Split long audio near the quietest point between 12 s and 20 s. */
function chunkAudio(x, rate = 16000) {
  const chunks = [];
  let start = 0;
  while (x.length - start > rate * 20) {
    let best = start + rate * 12, bestE = Infinity;
    for (let p = start + rate * 12; p < start + rate * 20; p += rate / 10) {
      let e = 0;
      for (let i = 0; i < rate / 10; i++) e += x[p + i] ** 2;
      if (e < bestE) { bestE = e; best = p + rate / 20; }
    }
    chunks.push(x.subarray(start, best));
    start = best;
  }
  chunks.push(x.subarray(start));
  return chunks;
}

async function runSTT({ id, samples, backend }) {
  cancelled = false;
  if (!asr) {
    const vocabBytes = await cachedBytes(ASR_BASE + 'vocab.json', 'ASR / vocab.json');
    const model = await cachedBytes(ASR_BASE + 'freococo.onnx', 'ASR / freococo.onnx');
    asr = {
      vocab: parseVocab(JSON.parse(new TextDecoder().decode(vocabBytes))),
      session: await createSession(model, backend),
    };
  }
  const chunks = chunkAudio(samples);
  const texts = [];
  for (let i = 0; i < chunks.length; i++) {
    await new Promise((r) => setTimeout(r));
    if (cancelled) throw new Error('cancelled');
    const c = chunks[i];
    if (c.length >= 8000) { // the model returns nothing under 0.5 s
      const input = new ort.Tensor('float32', Float32Array.from(c), [1, c.length]);
      const out = await asr.session.run({ [asr.session.inputNames[0]]: input });
      texts.push(ctcDecode(toIds(out[asr.session.outputNames[0]]), asr.vocab));
    }
    post({ type: 'progress', id, done: i + 1, total: chunks.length });
  }
  return { text: texts.filter(Boolean).join(' ') };
}

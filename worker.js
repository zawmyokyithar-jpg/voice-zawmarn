// worker.js — MMS-TTS Burmese (VITS) inference, off the main thread.
// Pipeline: text -> character token IDs (from the repo's vocab.json) -> ONNX model -> Float32 PCM.
import { VitsModel, Tensor } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/+esm';

let model = null, vocab = null, rate = 16000;
let cfg = { add_blank: true, normalize: true, is_uroman: false };
const files = new Map();
const post = (type, extra = {}) => self.postMessage({ type, ...extra });

function onProgress(p) {
  if (p.status !== 'progress' || !p.total) return;
  files.set(p.file, { loaded: p.loaded, total: p.total });
  let l = 0, t = 0; for (const f of files.values()) { l += f.loaded; t += f.total; }
  post('progress', { percent: (l / t) * 100, loaded: l, total: t });
}

async function getJson(url, what) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${what} not found (HTTP ${r.status}). Check the repo name and that the repo is public.`);
  return r.json();
}

async function load({ modelId, dtype }) {
  files.clear(); model = null;
  post('status', { message: 'Reading tokenizer…' });
  const base = `https://huggingface.co/${modelId}/resolve/main/`;
  vocab = await getJson(base + 'vocab.json', 'vocab.json');
  try { cfg = { ...cfg, ...(await getJson(base + 'tokenizer_config.json', 'tokenizer_config.json')) }; } catch {}
  if (cfg.is_uroman) throw new Error('This model needs uroman romanization, which this app does not implement.');
  post('status', { message: 'Downloading model…' });
  model = await VitsModel.from_pretrained(modelId, { dtype, device: 'wasm', progress_callback: onProgress });
  rate = model.config?.sampling_rate || 16000;
  post('ready');
}

// Same rules as HF's VitsTokenizer: lowercase, drop unknown characters, interleave pad (blank) IDs.
function tokenize(text) {
  if (cfg.normalize !== false) text = text.toLowerCase();
  const ids = [];
  for (const ch of text) if (ch in vocab) ids.push(vocab[ch]);
  if (!ids.length || cfg.add_blank === false) return ids;
  const pad = vocab['<pad>'] ?? 0, out = [pad];
  for (const id of ids) out.push(id, pad);
  return out;
}

function chunk(text, max = 160) {
  const parts = text.replace(/[ \t]+/g, ' ').split(/(?<=[။!?\n])/).map(s => s.trim()).filter(Boolean);
  const out = []; let cur = '';
  for (const p of parts) { if (cur && (cur + p).length > max) { out.push(cur); cur = ''; } cur += (cur ? ' ' : '') + p; }
  if (cur) out.push(cur);
  return out;
}

async function generate({ text }) {
  if (!model) throw new Error('Model is not loaded yet.');
  const pieces = chunk(text), parts = [], gap = new Float32Array(Math.round(rate * 0.2));
  let total = 0;
  for (let i = 0; i < pieces.length; i++) {
    post('status', { message: `Generating (${i + 1}/${pieces.length})…` });
    const ids = tokenize(pieces[i]);
    if (!ids.length) continue;
    const input_ids = new Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]);
    const attention_mask = new Tensor('int64', new BigInt64Array(ids.length).fill(1n), [1, ids.length]);
    const { waveform } = await model({ input_ids, attention_mask });
    const wav = Float32Array.from(waveform.data);
    parts.push(wav, gap); total += wav.length + gap.length;
  }
  if (!total) throw new Error('No characters in the text are known to this model.');
  const samples = new Float32Array(total); let off = 0;
  for (const p of parts) { samples.set(p, off); off += p.length; }
  self.postMessage({ type: 'audio', samples, sampleRate: rate }, [samples.buffer]);
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'load') await load(data);
    else if (data.type === 'generate') await generate(data);
  } catch (e) {
    post('error', { message: e?.message || String(e), phase: data.type });
  }
};

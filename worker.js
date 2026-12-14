// worker.js — runs model download + inference off the main thread.
// kokoro-js bundles @huggingface/transformers + onnxruntime-web, and internally does:
//   text -> phonemes (espeak-ng WASM) -> token IDs -> ONNX InferenceSession (Kokoro-82M)
import { KokoroTTS } from 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/+esm';

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
let tts = null;
const files = new Map(); // file -> {loaded, total}, to build one overall progress value

const post = (type, extra = {}) => self.postMessage({ type, ...extra });

function onProgress(p) {
  if (p.status !== 'progress' || !p.total) return;
  files.set(p.file, { loaded: p.loaded, total: p.total });
  let loaded = 0, total = 0;
  for (const f of files.values()) { loaded += f.loaded; total += f.total; }
  post('progress', { loaded, total, percent: (loaded / total) * 100 });
}

async function pickDevice() {
  // Probe WebGPU first; if no adapter, never touch the WebGPU backend at all.
  if (!self.navigator?.gpu) return 'wasm';
  try { return (await navigator.gpu.requestAdapter()) ? 'webgpu' : 'wasm'; } catch { return 'wasm'; }
}

async function load(forceWasm) {
  const device = forceWasm ? 'wasm' : await pickDevice();
  const dtype = device === 'webgpu' ? 'fp32' : 'q8';
  try {
    files.clear();
    post('status', { message: `Downloading model (${device})…` });
    tts = await KokoroTTS.from_pretrained(MODEL_ID, { device, dtype, progress_callback: onProgress });
    post('device', { device: device === 'webgpu' ? 'WebGPU' : 'WebAssembly' });
    post('ready');
  } catch (err) {
    tts = null;
    console.warn(`Backend ${device} failed:`, err);
    // A failed WebGPU init can poison this worker, so ask the page for a fresh one running WASM.
    if (device === 'webgpu') { post('retry-wasm'); return; }
    post('error', { message: `Could not load the model: ${err?.message || err}` });
  }
}

// Kokoro handles ~500 tokens per pass, so split long text into sentence chunks and join the audio.
function chunk(text, max = 300) {
  const sentences = text.replace(/\s+/g, ' ').match(/[^.!?。]+[.!?。]*/g) || [text];
  const out = []; let cur = '';
  for (const s of sentences) {
    if ((cur + s).length > max && cur) { out.push(cur.trim()); cur = ''; }
    cur += s + ' ';
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

async function generate({ text, voice, speed }) {
  if (!tts) throw new Error('Model is not loaded yet.');
  const parts = [];
  let rate = 24000, total = 0;
  const pieces = chunk(text);
  for (let i = 0; i < pieces.length; i++) {
    post('status', { message: `Generating speech (${i + 1}/${pieces.length})…` });
    const audio = await tts.generate(pieces[i], { voice, speed });  // phonemize + tokenize + ONNX run
    parts.push(audio.audio); rate = audio.sampling_rate; total += audio.audio.length;
  }
  const samples = new Float32Array(total);
  let off = 0;
  for (const p of parts) { samples.set(p, off); off += p.length; }
  self.postMessage({ type: 'audio', samples, sampleRate: rate }, [samples.buffer]);
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'load') await load(data.forceWasm);
    else if (data.type === 'generate') await generate(data);
  } catch (err) {
    post('error', { message: `Generation failed: ${err?.message || err}` });
  }
};

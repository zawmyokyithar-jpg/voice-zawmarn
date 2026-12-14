// main.js — UI thread. Talks to worker.js; never runs inference itself.
const $ = (id) => document.getElementById(id);
const els = {
  status: $('status'), device: $('device'), bar: $('bar'), detail: $('detail'), error: $('error'),
  text: $('text'), voice: $('voice'), speed: $('speed'), speedVal: $('speedVal'),
  generate: $('generate'), output: $('output'), player: $('player'), meta: $('meta'), download: $('download'),
};

let worker = null, ready = false, busy = false, currentUrl = null, t0 = 0;

function showError(msg) { els.error.textContent = msg; els.error.classList.remove('hidden'); }
function clearError() { els.error.classList.add('hidden'); }
function setProgress(pct) { els.bar.style.width = `${Math.max(0, Math.min(100, pct))}%`; }
function updateButton() { els.generate.disabled = !ready || busy; }

/** Float32Array PCM (-1..1) -> 16-bit mono WAV Blob, written with DataView. */
function floatToWavBlob(samples, sampleRate) {
  const bytesPerSample = 2, dataSize = samples.length * bytesPerSample;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + dataSize, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);                       // PCM
  v.setUint16(22, 1, true);                       // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * bytesPerSample, true);
  v.setUint16(32, bytesPerSample, true);
  v.setUint16(34, 16, true);                      // bits per sample
  str(36, 'data'); v.setUint32(40, dataSize, true);
  for (let i = 0, o = 44; i < samples.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

function onMessage({ data: m }) {
  switch (m.type) {
    case 'status':
      els.status.textContent = m.message; break;
    case 'device':
      els.device.textContent = `Backend: ${m.device}`; break;
    case 'progress':
      setProgress(m.percent);
      els.detail.textContent = `${(m.loaded / 1e6).toFixed(1)} / ${(m.total / 1e6).toFixed(1)} MB`;
      break;
    case 'retry-wasm':
      worker.terminate(); setProgress(0); els.detail.textContent = '';
      els.status.textContent = 'WebGPU unavailable, switching to WebAssembly…';
      startWorker(true); break;
    case 'ready':
      ready = true; setProgress(100);
      els.status.textContent = 'Model ready';
      els.detail.textContent = 'Cached in your browser after the first download.';
      updateButton(); break;
    case 'audio': {
      const blob = floatToWavBlob(m.samples, m.sampleRate);
      if (currentUrl) URL.revokeObjectURL(currentUrl);
      currentUrl = URL.createObjectURL(blob);
      els.player.src = currentUrl;
      els.download.href = currentUrl;
      els.meta.textContent = `${(m.samples.length / m.sampleRate).toFixed(1)} s of audio · generated in ${((performance.now() - t0) / 1000).toFixed(1)} s`;
      els.output.classList.remove('hidden');
      els.player.play().catch(() => {});          // autoplay may be blocked; controls still work
      busy = false; els.generate.textContent = 'Generate voice'; els.status.textContent = 'Model ready';
      updateButton(); break;
    }
    case 'error':
      showError(m.message);
      busy = false; els.generate.textContent = 'Generate voice';
      els.status.textContent = ready ? 'Model ready' : 'Model failed to load';
      updateButton(); break;
  }
}

function startWorker(forceWasm = false) {
  try {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  } catch (e) {
    showError('Could not start the worker. Serve this folder over http (for example "npx serve" or "python -m http.server") instead of opening the file directly.');
    els.status.textContent = 'Unavailable'; return;
  }
  worker.onmessage = onMessage;
  worker.onerror = (e) => {
    showError(`Worker error: ${e.message || 'failed to load worker.js. Serve this folder over http and check your connection.'}`);
    els.status.textContent = 'Model failed to load';
  };
  worker.postMessage({ type: 'load', forceWasm });
}

els.speed.addEventListener('input', () => { els.speedVal.textContent = `${Number(els.speed.value).toFixed(1)}×`; });

els.generate.addEventListener('click', () => {
  const text = els.text.value.trim();
  if (!text) { showError('Enter some text first.'); return; }
  clearError();
  busy = true; t0 = performance.now();
  els.generate.textContent = 'Generating…'; els.status.textContent = 'Generating speech…';
  updateButton();
  worker.postMessage({ type: 'generate', text, voice: els.voice.value, speed: Number(els.speed.value) });
});

startWorker();

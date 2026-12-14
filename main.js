const $ = (id) => document.getElementById(id);
const el = Object.fromEntries(['error','devicePanel','modelPanel','voice','voiceNote','modelId','dtype','load','bar','status','text','speed','speedVal','speak','output','player','meta','download'].map(i => [i, $(i)]));
let engine = 'device', worker = null, modelReady = false, busy = false, url = null, t0 = 0;

const showError = (m) => { el.error.textContent = m; el.error.classList.remove('hidden'); };
const clearError = () => el.error.classList.add('hidden');

function refreshButtons() {
  el.speak.disabled = busy || (engine === 'model' ? !modelReady : !el.voice.options.length || el.voice.value === '');
  el.load.disabled = busy || (worker && !modelReady && el.load.dataset.loading === '1');
}

/* ---------- Engine 1: the phone's own voices (Web Speech API) ---------- */
function loadVoices() {
  const mine = speechSynthesis.getVoices().filter(v => /^(my|mya|bur)/i.test(v.lang));
  el.voice.innerHTML = mine.map(v => `<option value="${v.voiceURI}">${v.name} (${v.lang})</option>`).join('');
  el.voiceNote.textContent = mine.length
    ? 'ဒီ engine က WAV ဖိုင် မထုတ်ပေးနိုင်ပါ (အသံကို တိုက်ရိုက်ပဲ ဖွင့်ပေးပါတယ်)။'
    : 'မြန်မာ voice မတွေ့ပါ။ Android: Settings → Google Text-to-speech → Install voice data → Myanmar ကို ထည့်ပါ။ ပြီးရင် page ကို refresh လုပ်ပါ၊ ဒါမှမဟုတ် MMS model ကို သုံးပါ။';
  refreshButtons();
}
if ('speechSynthesis' in window) { speechSynthesis.onvoiceschanged = loadVoices; loadVoices(); }
else el.voiceNote.textContent = 'ဒီ browser မှာ speech synthesis မရှိပါ။ MMS model ကို သုံးပါ။';

function speakOnDevice() {
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(el.text.value.trim());
  const v = speechSynthesis.getVoices().find(x => x.voiceURI === el.voice.value);
  if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'my-MM';
  u.rate = Number(el.speed.value);
  u.onend = () => { busy = false; el.speak.textContent = 'အသံထုတ်မယ်'; refreshButtons(); };
  u.onerror = (e) => { busy = false; el.speak.textContent = 'အသံထုတ်မယ်'; showError(`Voice error: ${e.error}`); refreshButtons(); };
  speechSynthesis.speak(u);
}

/* ---------- Engine 2: MMS-TTS model in a worker ---------- */
function floatToWavBlob(samples, sr) {
  const n = samples.length, v = new DataView(new ArrayBuffer(44 + n * 2));
  const s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0, o = 44; i < n; i++, o += 2) { const x = Math.max(-1, Math.min(1, samples[i])); v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
  return new Blob([v.buffer], { type: 'audio/wav' });
}

function startWorker() {
  if (worker) return;
  try { worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }); }
  catch { showError('Worker မစနိုင်ပါ။ http/https နဲ့ ဖွင့်ပါ။'); return; }
  worker.onerror = (e) => { showError(`Worker error: ${e.message || 'worker.js ကို မဖွင့်နိုင်ပါ'}`); el.load.dataset.loading = '0'; refreshButtons(); };
  worker.onmessage = ({ data: m }) => {
    if (m.type === 'status') el.status.textContent = m.message;
    else if (m.type === 'progress') { el.bar.style.width = `${m.percent}%`; el.status.textContent = `${(m.loaded / 1e6).toFixed(1)} / ${(m.total / 1e6).toFixed(1)} MB`; }
    else if (m.type === 'ready') { modelReady = true; el.load.dataset.loading = '0'; el.bar.style.width = '100%'; el.status.textContent = 'Model အဆင်သင့်ပါ'; refreshButtons(); }
    else if (m.type === 'audio') {
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(floatToWavBlob(m.samples, m.sampleRate));
      el.player.src = url; el.download.href = url;
      el.player.playbackRate = Number(el.speed.value);
      el.meta.textContent = `${(m.samples.length / m.sampleRate).toFixed(1)} စက္ကန့် · ${((performance.now() - t0) / 1000).toFixed(1)} စက္ကန့်နဲ့ ထုတ်ပြီး`;
      el.output.classList.remove('hidden'); el.player.play().catch(() => {});
      busy = false; el.speak.textContent = 'အသံထုတ်မယ်'; el.status.textContent = 'Model အဆင်သင့်ပါ'; refreshButtons();
    } else if (m.type === 'error') {
      showError(m.message); busy = false; el.load.dataset.loading = '0';
      el.speak.textContent = 'အသံထုတ်မယ်'; refreshButtons();
    }
  };
}

el.load.onclick = () => {
  const id = el.modelId.value.trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(id)) return showError('Repo နာမည်ကို "username/repo-name" ပုံစံနဲ့ ထည့်ပါ။');
  clearError(); localStorage.setItem('mya-model-id', id);
  modelReady = false; el.load.dataset.loading = '1'; startWorker(); refreshButtons();
  worker?.postMessage({ type: 'load', modelId: id, dtype: el.dtype.value });
};

el.speak.onclick = () => {
  const text = el.text.value.trim();
  if (!text) return showError('စာသား အရင်ရိုက်ပါ။');
  clearError(); busy = true; t0 = performance.now(); el.speak.textContent = 'ထုတ်နေပါတယ်…'; refreshButtons();
  if (engine === 'device') speakOnDevice(); else worker.postMessage({ type: 'generate', text });
};

document.querySelectorAll('input[name=engine]').forEach(r => r.onchange = () => {
  engine = r.value; clearError();
  el.devicePanel.classList.toggle('hidden', engine !== 'device');
  el.modelPanel.classList.toggle('hidden', engine !== 'model');
  speechSynthesis?.cancel(); refreshButtons();
});
el.speed.oninput = () => { el.speedVal.textContent = `${Number(el.speed.value).toFixed(1)}×`; el.player.playbackRate = Number(el.speed.value); };
try { el.modelId.value = localStorage.getItem('mya-model-id') || ''; } catch {}
refreshButtons();

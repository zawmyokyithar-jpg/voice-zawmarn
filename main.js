const $ = (id) => document.getElementById(id);
const VOICES = [
  { id: 'shoon', name: 'Shoon', desc: 'မိန်းမသံ' }, { id: 'thazin', name: 'Thazin', desc: 'မိန်းမသံ' },
  { id: 'ko-banyar', name: 'Ko Banyar', desc: 'ယောက်ျားသံ' }, { id: 'htet-myat', name: 'Htet Myat', desc: 'ယောက်ျားသံ' },
];
const IDS = VOICES.map(v => v.id), DEFAULT_CAST = ['shoon', 'ko-banyar', 'thazin', 'htet-myat'];
const el = Object.fromEntries(['error', 'voices', 'bar', 'status', 'singlePanel', 'storyPanel', 'text', 'script', 'cast', 'gap', 'gapVal', 'nums', 'go', 'output', 'player', 'meta', 'download'].map(i => [i, $(i)]));
let mode = 'single', picked = 'shoon', cached = [], busy = false, url = null, t0 = 0, cast = {};
try { cast = JSON.parse(localStorage.getItem('nara-cast') || '{}'); picked = localStorage.getItem('nara-voice') || picked; } catch {}

const showError = (m) => { el.error.textContent = m; el.error.classList.remove('hidden'); };
const clearError = () => el.error.classList.add('hidden');
const setBusy = (b) => { busy = b; el.go.disabled = b; el.go.textContent = b ? 'ထုတ်နေပါတယ်…' : 'အသံထုတ်မယ်'; document.querySelectorAll('[data-dl]').forEach(x => x.disabled = b); };

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
worker.onerror = (e) => { showError(`Worker မစနိုင်ပါ: ${e.message || 'worker.js ကို မဖွင့်နိုင်ပါ (http/https နဲ့ ဖွင့်ပါ)'}`); setBusy(false); };
worker.onmessage = ({ data: m }) => {
  if (m.type === 'cached') { cached = m.ids; renderVoices(); }
  else if (m.type === 'status') el.status.textContent = m.message;
  else if (m.type === 'download') { el.bar.style.width = m.total ? `${(m.loaded / m.total) * 100}%` : '50%'; el.status.textContent = `Download ${(m.loaded / 1e6).toFixed(0)}${m.total ? ' / ' + (m.total / 1e6).toFixed(0) : ''} MB`; }
  else if (m.type === 'progress') el.bar.style.width = `${(m.done / m.total) * 100}%`;
  else if (m.type === 'idle') { setBusy(false); el.status.textContent = 'Offline သုံးဖို့ အဆင်သင့်ပါ။'; el.bar.style.width = '100%'; }
  else if (m.type === 'audio') {
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(m.blob); el.player.src = url; el.download.href = url;
    el.meta.textContent = `${m.seconds.toFixed(1)} စက္ကန့် · ${((performance.now() - t0) / 1000).toFixed(1)} စက္ကန့်နဲ့ ထုတ်ပြီး`;
    el.output.classList.remove('hidden'); el.status.textContent = 'ပြီးပါပြီ။'; el.player.play().catch(() => {});
    worker.postMessage({ type: 'init', ids: IDS }); setBusy(false);
  } else if (m.type === 'error') { showError(m.message); el.status.textContent = ''; setBusy(false); }
};
worker.postMessage({ type: 'init', ids: IDS });
navigator.storage?.persist?.();

function renderVoices() {
  el.voices.innerHTML = VOICES.map(v => `
    <div class="flex items-center gap-2 rounded-md border border-stone-300 p-2 ${mode === 'single' && picked === v.id ? 'border-slate-800 bg-stone-50' : ''}">
      <label class="flex flex-1 items-center gap-2 ${mode === 'single' ? 'cursor-pointer' : ''}">
        <input type="radio" name="voice" value="${v.id}" ${picked === v.id ? 'checked' : ''} ${mode === 'single' ? '' : 'disabled'}>
        <span><b>${v.name}</b> <span class="text-xs text-slate-500">${v.desc}</span></span>
      </label>
      ${cached.includes(v.id) ? '<span class="text-xs text-emerald-700">Offline ✓</span>' : `<button data-dl="${v.id}" class="rounded-md border border-slate-700 px-2 py-1 text-xs">Download</button>`}
    </div>`).join('');
  el.voices.querySelectorAll('input[name=voice]').forEach(r => r.onchange = () => { picked = r.value; try { localStorage.setItem('nara-voice', picked); } catch {} renderVoices(); });
  el.voices.querySelectorAll('[data-dl]').forEach(b => b.onclick = () => { clearError(); setBusy(true); el.bar.style.width = '0%'; worker.postMessage({ type: 'download', id: b.dataset.dl, ids: IDS }); });
  el.voices.querySelectorAll('[data-dl]').forEach(b => b.disabled = busy);
}

/* ---- story script: "name: text" per line, lines without a name use the first character's voice ---- */
function parseScript() {
  return el.script.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
    const m = l.match(/^([^:：]{1,40}?)\s*[:：]\s*(.+)$/); return m ? { name: m[1].trim(), text: m[2].trim() } : { name: null, text: l };
  });
}
function renderCast() {
  const names = [...new Set(parseScript().map(l => l.name).filter(Boolean))];
  names.forEach((n, i) => { if (!IDS.includes(cast[n])) cast[n] = DEFAULT_CAST[i % 4]; });
  el.cast.innerHTML = names.length ? names.map(n => `
    <div class="flex items-center gap-2"><span class="min-w-0 flex-1 truncate">${n.replace(/[<>&"]/g, '')}</span>
    <select data-n="${encodeURIComponent(n)}" class="rounded-md border border-stone-300 bg-white p-2">${VOICES.map(v => `<option value="${v.id}" ${cast[n] === v.id ? 'selected' : ''}>${v.name} · ${v.desc}</option>`).join('')}</select></div>`).join('')
    : '<p class="text-xs text-slate-500">"နာမည်: စာသား" ပုံစံနဲ့ ရေးရင် ဇာတ်ကောင်တွေ ဒီမှာ ပေါ်လာပါမယ်။</p>';
  el.cast.querySelectorAll('select').forEach(s => s.onchange = () => { cast[decodeURIComponent(s.dataset.n)] = s.value; try { localStorage.setItem('nara-cast', JSON.stringify(cast)); } catch {} });
}
el.script.oninput = renderCast;
el.gap.oninput = () => { el.gapVal.textContent = `${el.gap.value}s`; };
document.querySelectorAll('input[name=mode]').forEach(r => r.onchange = () => {
  mode = r.value; clearError();
  el.singlePanel.classList.toggle('hidden', mode !== 'single'); el.storyPanel.classList.toggle('hidden', mode !== 'story');
  if (mode === 'story') renderCast(); renderVoices();
});

el.go.onclick = () => {
  clearError(); let lines;
  if (mode === 'single') { const t = el.text.value.trim(); if (!t) return showError('စာသား အရင်ရိုက်ပါ။'); lines = [{ voice: picked, text: t }]; }
  else {
    const first = parseScript().find(l => l.name)?.name;
    lines = parseScript().map(l => ({ voice: cast[l.name ?? first] || DEFAULT_CAST[0], text: l.text }));
    if (!lines.length) return showError('ဇာတ်ညွှန်း အရင်ရိုက်ပါ။');
  }
  const need = [...new Set(lines.map(l => l.voice))].filter(v => !cached.includes(v));
  if (need.length && !confirm(`အသံ ${need.length} ခု (~${need.length * 180} MB) ပထမဆုံးအကြိမ် download လုပ်ရပါမယ်။ Wi-Fi နဲ့ ဆက်လုပ်မလား။`)) return;
  setBusy(true); t0 = performance.now(); el.bar.style.width = '0%';
  worker.postMessage({ type: 'synth', lines, normalizeNumbers: el.nums.checked, gap: Number(el.gap.value) });
};
renderVoices(); renderCast();

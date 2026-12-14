const $ = (id) => document.getElementById(id);
const API = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const MODEL = 'gemini-3.8-flash-tts';   // Burmese is supported by this model (not by Flash-Lite)
const RATE = 24000;

const VOICES = {
  male:   [['Charon','Charon · ပြတ်သားရှင်းလင်း'],['Orus','Orus · ခိုင်မာ'],['Achird','Achird · ဖော်ရွေ'],['Schedar','Schedar · တည်ငြိမ်'],['Puck','Puck · တက်ကြွ'],['Fenrir','Fenrir · စိတ်လှုပ်ရှား']],
  female: [['Kore','Kore · ခိုင်မာ'],['Sulafat','Sulafat · နွေးထွေး'],['Vindemiatrix','Vindemiatrix · နူးညံ့'],['Zephyr','Zephyr · လင်းလက်'],['Aoede','Aoede · ပေါ့ပါး'],['Achernar','Achernar · အေးချမ်း']],
  child:  [['Leda','Leda · ငယ်ရွယ်သံ (မိန်းကလေး)'],['Sadachbia','Sadachbia · လန်းဆန်း (ယောက်ျားလေး)']],
};
const NOTES = { child: 'ဒါတွေက "ငယ်ရွယ်တဲ့ပုံစံ" အသံတွေပါ၊ တကယ့်ကလေးသံ မဟုတ်ပါ။ ပိုတူချင်ရင် AI Studio Voice design နဲ့ ကလေးအသံ ဖန်တီးပြီး Advanced မှာ voice ID ထည့်ပါ။' };
const BASE = 'Pronounce every Burmese syllable clearly and precisely, with careful articulation and natural tone marks';
const STYLES = [
  ['ရှင်းရှင်းလင်းလင်း ဖတ်ပေး', 'at a clear, measured pace'],
  ['သတင်းဖတ်သံ', 'like a professional news anchor, steady and authoritative'],
  ['ဖော်ဖော်ရွေရွေ ပြောဆို', 'warm, friendly and conversational'],
  ['ဇာတ်လမ်းပြော', 'like a storyteller reading to listeners, expressive with natural pauses'],
  ['နူးညံ့ အေးချမ်း', 'soft, calm and gentle'],
  ['တက်ကြွ ပျော်ရွှင်', 'cheerful, upbeat and energetic'],
  ['ဆရာ သင်ကြားသံ', 'like a patient teacher explaining slowly and clearly'],
];

const el = Object.fromEntries(['key','saveKey','forgetKey','error','voice','groupNote','style','customVoice','customStyle','text','speed','speedVal','speak','status','output','player','meta','download'].map(i => [i, $(i)]));
let url = null, busy = false;

const showError = (m) => { el.error.textContent = m; el.error.classList.remove('hidden'); };
const clearError = () => el.error.classList.add('hidden');

function fillVoices(group) {
  el.voice.innerHTML = VOICES[group].map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  el.groupNote.textContent = NOTES[group] || '';
}
el.style.innerHTML = STYLES.map(([l], i) => `<option value="${i}">${l}</option>`).join('');
fillVoices('male');
document.querySelectorAll('input[name=group]').forEach(r => r.onchange = () => fillVoices(r.value));

try { el.key.value = localStorage.getItem('gemini-key') || ''; } catch {}
el.saveKey.onclick = () => { try { localStorage.setItem('gemini-key', el.key.value.trim()); el.status.textContent = 'Key သိမ်းပြီးပါပြီ။'; } catch { showError('Key မသိမ်းနိုင်ပါ။'); } };
el.forgetKey.onclick = () => { try { localStorage.removeItem('gemini-key'); } catch {} el.key.value = ''; el.status.textContent = 'Key ဖျက်ပြီးပါပြီ။'; };
el.speed.oninput = () => { el.speedVal.textContent = `${Number(el.speed.value).toFixed(2).replace(/0$/, '')}×`; el.player.playbackRate = Number(el.speed.value); };

const b64ToBytes = (b64) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Split on Burmese/Latin sentence ends, keeping chunks under ~350 characters. */
function chunk(text, max = 350) {
  const parts = text.split(/(?<=[။!?\n])/).map(s => s.trim()).filter(Boolean);
  const out = []; let cur = '';
  for (const p of parts) { if (cur && (cur + p).length > max) { out.push(cur); cur = ''; } cur += (cur ? ' ' : '') + p; }
  if (cur) out.push(cur);
  return out;
}

async function synth(text, voice, style, key) {
  const body = {
    model: MODEL,
    input: [{ type: 'user_input', content: [{ type: 'text', text, annotations: [{ type: 'speech_metadata', style }] }] }],
    response_format: { type: 'audio', mime_type: 'audio/l16', sample_rate: RATE },   // raw 16-bit PCM
    generation_config: { speech_config: [{ voice }] },
  };
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await fetch(API, { method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch { throw new Error('Google ကို ချိတ်ဆက်မရပါ။ အင်တာနက်ကို စစ်ပါ (ဒါမှမဟုတ် browser က request ကို ပိတ်ထားနိုင်ပါတယ်)။'); }
    if (r.ok) {
      const j = await r.json();
      const a = (j.steps || []).filter(s => s.type === 'model_output').flatMap(s => s.content || []).filter(c => c.type === 'audio').pop();
      if (!a?.data) throw new Error('Google က အသံ ပြန်မပေးပါ။ စာသားကို တိုတိုလေး ပြောင်းစမ်းပါ။');
      return b64ToBytes(a.data);
    }
    let msg = ''; try { msg = (await r.json()).error?.message || ''; } catch {}
    if ([429, 500, 503].includes(r.status) && attempt < 2) { await sleep(2500 * (attempt + 1)); continue; }
    const hint = { 400: 'Key သို့မဟုတ် request မမှန်ပါ', 401: 'Key မမှန်ပါ', 403: 'Key ကို ဒီ model မသုံးခွင့်မရှိပါ', 404: 'Model နာမည် မတွေ့ပါ', 429: 'Quota ပြည့်နေပါတယ်၊ ခဏစောင့်ပါ' }[r.status] || 'Server error';
    throw new Error(`${hint} (HTTP ${r.status}). ${msg}`);
  }
}

/** Join raw 16-bit mono PCM pieces into a WAV Blob using DataView. */
function pcmToWav(pieces, sr) {
  const size = pieces.reduce((n, p) => n + (p.length & ~1), 0);
  const buf = new ArrayBuffer(44 + size), v = new DataView(buf), u8 = new Uint8Array(buf);
  const s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + size, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, size, true);
  let o = 44; for (const p of pieces) { const n = p.length & ~1; u8.set(p.subarray(0, n), o); o += n; }
  return { blob: new Blob([buf], { type: 'audio/wav' }), seconds: size / 2 / sr };
}

el.speak.onclick = async () => {
  const key = el.key.value.trim(), text = el.text.value.trim();
  if (!key) return showError('Gemini API key ကို အရင်ထည့်ပါ။');
  if (!text) return showError('စာသား အရင်ရိုက်ပါ။');
  clearError(); busy = true; el.speak.disabled = true; el.speak.textContent = 'ထုတ်နေပါတယ်…';
  const t0 = performance.now();
  const custom = el.customVoice.value.trim();
  const voice = custom.startsWith('voice_') ? custom : el.voice.value;
  const style = [BASE, STYLES[Number(el.style.value)][1], el.customStyle.value.trim()].filter(Boolean).join('; ');
  try {
    const pieces = chunk(text), pcm = [], gap = new Uint8Array(Math.round(RATE * 0.25) * 2);
    for (let i = 0; i < pieces.length; i++) {
      el.status.textContent = `ထုတ်နေပါတယ် (${i + 1}/${pieces.length})…`;
      pcm.push(await synth(pieces[i], voice, style, key));
      if (i < pieces.length - 1) pcm.push(gap);
    }
    const { blob, seconds } = pcmToWav(pcm, RATE);
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(blob);
    el.player.src = url; el.download.href = url; el.player.playbackRate = Number(el.speed.value);
    el.meta.textContent = `${seconds.toFixed(1)} စက္ကန့် · ${((performance.now() - t0) / 1000).toFixed(1)} စက္ကန့်နဲ့ ထုတ်ပြီး`;
    el.output.classList.remove('hidden'); el.status.textContent = 'ပြီးပါပြီ။';
    el.player.play().catch(() => {});
  } catch (e) { showError(e.message || String(e)); el.status.textContent = ''; }
  busy = false; el.speak.disabled = false; el.speak.textContent = 'အသံထုတ်မယ်';
};

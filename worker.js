// worker.js: Nara Mini v1 (Kokoro-based Burmese TTS). Frontend (normalize -> G2P -> symbol IDs), ONNX inference,
// audio stitching and WAV encoding all run here. Ported from the model's reference Python frontend (Apache-2.0).
const HF = 'https://huggingface.co/YeeNyunn/nara-mini-v1/resolve/main';
const ORT_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const CACHE = 'nara-mini-v1', SR = 24000;
const post = (type, d = {}) => self.postMessage({ type, ...d });
let ort, cur = null, FE = null;

/* ---------- download + Cache API ---------- */
const prog = {};
async function fetchCached(url, label) {
  const c = await caches.open(CACHE);
  let r = await c.match(url);
  if (r) return r.arrayBuffer();
  r = await fetch(url);
  if (!r.ok) throw new Error(`${label}: HTTP ${r.status}`);
  const total = +r.headers.get('content-length') || 0, rd = r.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    parts.push(value); got += value.length; prog[label] = [got, total];
    const v = Object.values(prog); post('download', { loaded: v.reduce((a, x) => a + x[0], 0), total: v.reduce((a, x) => a + x[1], 0) });
  }
  const blob = new Blob(parts);
  try { await c.put(url, new Response(blob)); } catch { /* storage quota: still usable this session */ }
  return blob.arrayBuffer();
}
const text = async (u, l) => new TextDecoder().decode(await fetchCached(u, l));
const voiceUrl = (id, f) => `${HF}/onnx/${id}/${f}`;

async function cachedVoices(ids) {
  const c = await caches.open(CACHE), out = [];
  for (const id of ids) if ((await Promise.all(['encoder.onnx', 'decoder.onnx', 'voice.json'].map(f => c.match(voiceUrl(id, f))))).every(Boolean)) out.push(id);
  return out;
}

/* ---------- number verbalizer (my_numbers.py) ---------- */
const DIG = ['သုည', 'တစ်', 'နှစ်', 'သုံး', 'လေး', 'ငါး', 'ခြောက်', 'ခုနစ်', 'ရှစ်', 'ကိုး'];
const PLACES = { 1: 'ဆယ်', 2: 'ရာ', 3: 'ထောင်', 4: 'သောင်း' }, CREAKY = { 'ဆယ်': 'ဆယ့်', 'ရာ': 'ရာ့', 'ထောင်': 'ထောင့်' };
const toAscii = (s) => s.replace(/[\u1040-\u1049]/g, c => c.charCodeAt(0) - 0x1040);
const D = '[0-9\\u1040-\\u1049]';
const NUM = new RegExp(`(?<int>${D}{1,3}(?:,${D}{3})+|${D}+)(?:\\.(?<frac>${D}+))?(?<k>[kK](?![A-Za-z]))?(?<pct>\\s?%)?(?<cur>\\s?(?:Ks|KS|ks|MMK|mmk|Kyats?|kyats?)\\b)?`, 'g');
function belowLakh(n) {
  const s = String(n), parts = [];
  [...s].forEach((ch, i) => { if (+ch) parts.push([+ch, s.length - 1 - i]); });
  return parts.map(([d, p], j) => {
    if (p === 0) return DIG[d];
    let u = PLACES[p]; if (j < parts.length - 1) u = CREAKY[u] || u;
    return (d === 1 && p === 1 && j === 0 ? '' : DIG[d]) + u;
  }).join('');
}
const numWords = (n) => n === 0 ? DIG[0] : n < 100000 ? belowLakh(n) : numWords(Math.floor(n / 100000)) + 'သိန်း' + (n % 100000 ? belowLakh(n % 100000) : '');
const digitByDigit = (s) => [...s].map(c => DIG[+c]).join(' ');
function verbalize(t) {
  if (!new RegExp(D).test(t)) return t;
  t = t.replace(/(?:[\u1040-\u1049]|\u101D(?![\u102B-\u103E]))+/g, m => /[\u1040-\u1049]/.test(m) ? m.replace(/\u101D/g, '\u1040') : m);
  t = t.replace(NUM, (...a) => {
    const g = a[a.length - 1], raw = toAscii(g.int).replace(/,/g, '');
    let out;
    if ((raw.length > 1 && raw[0] === '0' && !g.frac) || raw.length > 10) out = digitByDigit(raw);
    else { let n = Number(raw); if (g.k) n *= 1000; out = numWords(n); if (g.frac) out += ' ဒသမ ' + digitByDigit(toAscii(g.frac)); }
    if (g.pct) out += ' ရာခိုင်နှုန်း';
    if (g.cur) out += ' ကျပ်';
    return ` ${out} `;
  });
  return t.replace(/[ \t]{2,}/g, ' ').replace(/ (?=[!?.,။၊])/g, '').trim();
}

/* ---------- Latin name replacement (nara_names.py) ---------- */
const NAME_MAP = { ma: 'ma→', daw: 'dɔ→', ko: 'ko→', u: 'ʔu↗', tin: 'tiɴ→', shwe: 'ʃwe→', aung: 'ʔaʊɴ→', kyaw: 'ʧɔ→', zaw: 'zɔ→', hla: 'ʰla→', htet: 'tʰɛʔ', naing: 'naɪɴ→', thu: 'θu→', moe: 'mo↗', myat: 'mjaʔ', min: 'miɴ→', nyunt: 'ɲʊɴ↓', khin: 'kʰiɴ→', mya: 'mja↗', hnin: 'ʰniɴ→', su: 'su→', phyo: 'pʰjo↗', htun: 'tʰʊɴ→', tun: 'tʊɴ→', oo: 'ʔu↗', zin: 'ziɴ→', thet: 'θɛʔ', nay: 'ne→', lin: 'liɴ→', kaung: 'kaʊɴ→', shein: 'ʃeɪɴ→', hein: 'heɪɴ→', myo: 'mjo↗', thant: 'θaɴ↓', san: 'saɴ↗', win: 'wɪɴ→', may: 'me→', soe: 'so↗', ye: 'jɛ↗', wai: 'we→', thida: 'θi→ də ɡa→' };
const AMBIG = new Set(['win', 'may', 'san', 'u', 'so', 'soe', 'ye', 'tin', 'ma']);
function replaceNames(t) {
  const w = [...t.matchAll(/\b[A-Z][a-z]+\b|\bU\b/g)], keep = new Set();
  w.forEach((m, i) => {
    const k = m[0].toLowerCase(); if (!(k in NAME_MAP)) return;
    if (AMBIG.has(k)) {
      const p = i > 0 && w[i - 1][0].toLowerCase() in NAME_MAP && t.slice(w[i - 1].index + w[i - 1][0].length, m.index).trim() === '';
      const n = i + 1 < w.length && w[i + 1][0].toLowerCase() in NAME_MAP && t.slice(m.index + m[0].length, w[i + 1].index).trim() === '';
      if (!(p || n)) return;
    }
    keep.add(i);
  });
  let out = '', last = 0;
  w.forEach((m, i) => { if (keep.has(i)) { out += t.slice(last, m.index) + NAME_MAP[m[0].toLowerCase()]; last = m.index + m[0].length; } });
  return out + t.slice(last);
}

/* ---------- Burmese G2P (g2p_my.py + char_map.py + nara_frontend.py) ---------- */
const C = '\\u1000-\\u1021', IND = '\\u1023-\\u1027\\u1029\\u102A', E001 = '\ue001';
const INDEP_TO_A = [['ဣ', 'အိ'], ['ဤ', 'အီ'], ['ဥ', 'အု'], ['ဦ', 'အူ'], ['ဧ', 'အေ'], ['ဩ', 'အော'], ['ဪ', 'အော်']];
function normalize(t) {
  t = t.replace(/[\u200b\ufeff]/g, '').replace(/\u1037\u103A/g, '\u103A\u1037').replace(/သြော်/g, 'ဪ').replace(/သြ/g, 'ဩ');
  for (const [a, b] of INDEP_TO_A) t = t.split(a).join(b);
  t = t.split('င်္').join('င်').replace(new RegExp(`([${C}])\\u1039`, 'g'), '$1်');
  return t.replace(/ဿ/g, 'သ်သ').replace(/၎င်း/g, 'လည်းကောင်း').replace(/၌/g, 'နှိုက်').replace(/၍/g, 'ရွေ့').replace(/၏/g, 'အိ');
}
const reStart = new RegExp(`^[${C}${IND}]`), reLatin = /[A-Za-z][A-Za-z']*/y, MARKS = 'ါာိီုူေဲံ့း်ျြွှ' + E001;
function splitSyl(t) {
  const out = []; let cur = '', i = 0;
  while (i < t.length) {
    const ch = t[i];
    if (reStart.test(ch)) { const fin = t[i + 1] === '်'; if (cur && !fin) { out.push(cur); cur = ch; } else cur += ch; i++; }
    else if (MARKS.includes(ch)) { cur += ch; i++; }
    else {
      if (cur) { out.push(cur); cur = ''; }
      reLatin.lastIndex = i; const m = reLatin.exec(t);
      if (m) { out.push(m[0]); i += m[0].length; continue; }
      out.push(ch); i++;
    }
  }
  if (cur) out.push(cur);
  return out;
}
const ONSET = { 'က': 'k', 'ခ': 'kʰ', 'ဂ': 'g', 'ဃ': 'g', 'င': 'ŋ', 'စ': 's', 'ဆ': 'sʰ', 'ဇ': 'z', 'ဈ': 'z', 'ည': 'ɲ', 'ဉ': 'ɲ', 'ဋ': 't', 'ဌ': 'tʰ', 'ဍ': 'd', 'ဎ': 'd', 'ဏ': 'n', 'တ': 't', 'ထ': 'tʰ', 'ဒ': 'd', 'ဓ': 'd', 'န': 'n', 'ပ': 'p', 'ဖ': 'pʰ', 'ဗ': 'b', 'ဘ': 'b', 'မ': 'm', 'ယ': 'j', 'ရ': 'j', 'လ': 'l', 'ဝ': 'w', 'သ': 'θ', 'ဟ': 'h', 'ဠ': 'l', 'အ': 'ʔ' };
const VEL = { k: 'tɕ', 'kʰ': 'tɕʰ', g: 'dʑ' }, ASP = { m: 'm̥', n: 'n̥', 'ɲ': 'ɲ̥', 'ŋ': 'ŋ̊', l: 'l̥', j: 'ʃ', w: 'w̥' };
const INDEP_SYL = { 'ဣ': ['ʔ', 'i', 'ˀ'], 'ဤ': ['ʔ', 'i', '˧'], 'ဥ': ['ʔ', 'u', 'ˀ'], 'ဦ': ['ʔ', 'u', '˧'], 'ဧ': ['ʔ', 'e', '˧'], 'ဩ': ['ʔ', 'ɔ', '˥'], 'ဪ': ['ʔ', 'ɔ', '˧'] };
const V = { '': ['a', 'ˀ'], 'ာ': ['a', '˧'], 'ိ': ['i', 'ˀ'], 'ီ': ['i', '˧'], 'ု': ['u', 'ˀ'], 'ူ': ['u', '˧'], 'ေ': ['e', '˧'], 'ဲ': ['ɛ', '˥'], 'ော': ['ɔ', '˥'], 'ို': ['o', '˧'] };
const FC = [['F_K', 'ကဂ'], ['F_S', 'စဇ'], ['F_T', 'တဒပဗဋဍသ'], ['F_N', 'နမဏ'], ['F_NG', 'င'], ['F_NY', 'ဉ']];
const finalClass = (c) => (FC.find(([, s]) => s.includes(c)) || [])[0];
const RC = { '|F_K': 'ɛʔ', '|F_S': 'ɪʔ', '|F_T': 'aʔ', 'ိ|F_T': 'eɪʔ', 'ု|F_T': 'oʊʔ', 'ွ|F_T': 'ʊʔ', 'ို|F_K': 'aɪʔ', 'ော|F_K': 'aʊʔ', 'ွ|F_S': 'ɪʔ', 'ိ|F_S': 'ɪʔ', 'ု|F_S': 'ʊʔ', '|F_NG': 'ɪɴ', '|F_NY': 'ɪɴ', '|F_N': 'aɴ', 'ာ|F_T': 'aʔ', 'ာ|F_N': 'aɴ', 'ေ|F_T': 'ɪʔ', 'ု|F_K': 'oʊʔ', 'ာ|F_NY': 'ɪɴ', 'ိ|F_K': 'eɪʔ', 'ိ|F_NG': 'eɪɴ', 'ို|F_N': 'aɪɴ', 'ိ|F_N': 'eɪɴ', 'ု|F_N': 'oʊɴ', 'ွ|F_N': 'ʊɴ', 'ို|F_NG': 'aɪɴ', 'ော|F_NG': 'aʊɴ' };
const PUNCT = { '၊': ',', '။': '.', ',': ',', '.': '.', '?': '?', '!': '!', ' ': ' ' };
const SYL = new RegExp(`^([${C}])([\\u103B-\\u103E]*)([\\u102B-\\u1032]*)(?:([${C}])\\u103A)?(\\u1036?)(\\u1037?)(\\u1038?)(\\u1037?)$`);
const ORD = 'ေိီုူာဲ';
class SylErr extends Error {}
function parseSyl(s) {
  if (INDEP_SYL[s]) return INDEP_SYL[s].join('-');
  const m = SYL.exec(s); if (!m || !(m[1] in ONSET)) throw new SylErr(s);
  const [, base, meds, vr, fin, anus, d1, visarga, d2] = m, dot = d1 || d2;
  let onset = ONSET[base], medial = '';
  if (meds.includes('ှ')) onset = ASP[onset] ?? onset;
  if (meds.includes('ျ') || meds.includes('ြ')) { if (VEL[onset]) onset = VEL[onset]; else if (onset === 'ŋ') onset = 'ɲ'; else if (onset !== 'ʃ' && onset !== 'j') medial = 'j'; }
  let hasW = meds.includes('ွ');
  const vkey = [...vr.replace(/\u102B/g, '\u102C')].sort((a, b) => ORD.indexOf(a) - ORD.indexOf(b)).join('');
  let rhyme, tone;
  if (fin || anus) {
    const fc = anus ? 'F_N' : finalClass(fin);
    if (fin === 'ယ') [rhyme, tone] = vkey === 'ို' ? ['o', '˧'] : ['ɛ', '˧'];
    else if (fin === 'လ' || fin === 'ဟ') { if (!V[vkey]) throw new SylErr(s); rhyme = V[vkey][0]; tone = '˧'; }
    else if (fin === 'ည') [rhyme, tone] = vkey === 'ေ' ? ['ɛ', '˧'] : ['e', '˧'];
    else if (fc) {
      const wkey = hasW && `ွ|${fc}` in RC && !vkey ? 'ွ' : vkey;
      if (wkey === 'ွ') hasW = false;
      rhyme = RC[`${wkey}|${fc}`]; if (!rhyme) throw new SylErr(s);
      if (base === 'ဝ' && !vkey) rhyme = { 'aʔ': 'ʊʔ', 'aɴ': 'ʊɴ' }[rhyme] || rhyme;
      tone = rhyme.endsWith('ʔ') ? null : '˧';
    } else throw new SylErr(s);
  } else { if (!V[vkey]) throw new SylErr(s); [rhyme, tone] = V[vkey]; }
  if (tone != null) { if (visarga) tone = '˥'; else if (dot) tone = 'ˀ'; }
  const parts = [onset];
  if (hasW) medial = medial ? medial + 'w' : 'w';
  if (medial) parts.push(medial);
  parts.push(rhyme); if (tone) parts.push(tone);
  return parts.join('-');
}
const VOICE_MAP = { k: 'g', 'kʰ': 'g', s: 'z', 'sʰ': 'z', t: 'd', 'tʰ': 'd', p: 'b', 'pʰ': 'b', 'tɕ': 'dʑ', 'tɕʰ': 'dʑ', 'θ': 'ð' };
const CLASSIFIERS = new Set(['ယောက်', 'ခု', 'ခါ', 'နေ့', 'ချက်', 'ချောင်း', 'လုံး', 'ဖက်', 'ကောင်', 'ရက်', 'မျိုး', 'ပတ်', 'ခေါက်', 'စု', 'ပါး', 'စီး', 'ဆူ', 'ရွက်', 'စောင်', 'လက်', 'ပင်', 'အုပ်', 'ထည်', 'ခွန်း', 'လှမ်း', 'ဝိုင်း', 'သျှူး', 'ချောင်', 'နာရီ', 'မိနစ်', 'လ', 'နှစ်', 'ကြိမ်', 'ဦး', 'ပုဒ်', 'ခန်း', 'တန်း']);
function titReduces(ch, i) {
  if (CLASSIFIERS.has(ch[i + 1])) return true;
  if (i > 0) {
    const a = ch[i - 1], b = ch[i];
    if (ch[i + 1] === a && ch[i + 2] === b) return false;
    if (i >= 3 && ch[i - 3] === a && ch[i - 2] === b) return false;
    if (ch[i - 1] === ch[i + 1]) return false;
  }
  return true;
}
function applyMined(ch, parses, mv, ms) {
  const out = [...parses];
  ch.forEach((syl, i) => {
    if (out[i] == null) return;
    const parts = out[i].split('-');
    if (syl === 'တစ်' && i + 1 < ch.length && titReduces(ch, i)) { out[i] = 't-ə'; return; }
    if (i > 0 && mv.has(ch[i - 1] + '\t' + syl) && parts[0] in VOICE_MAP) { parts[0] = VOICE_MAP[parts[0]]; out[i] = parts.join('-'); }
    if (i + 1 < ch.length && ms.has(ch[i + 1] + '\t' + syl)) out[i] = parts[0] + '-ə';
  });
  return out;
}
const isEn = (t) => !t.includes('-') && /[A-Za-zæðθŋʒɐ-ʯᵻˈˌː]/u.test(t);
function g2p(t) {
  const { lex, keys, mv, ms } = FE, out = [], MID = new Set('ါာိီုူေဲံ့း်ျြွှ');
  t = normalize(t).replace(/ော်|ေါ်/g, E001);
  const chunks = []; let i = 0;
  while (i < t.length) {
    const hit = keys.find(k => t.startsWith(k, i) && !(i + k.length < t.length && MID.has(t[i + k.length])));
    if (hit) { chunks.push(['P', lex[hit]]); i += hit.length; } else { chunks.push(['R', t[i]]); i++; }
  }
  const flush = (buf) => {
    let run = [];
    const close = () => {
      if (!run.length) return;
      const parses = run.map(s => {
        try {
          if (s === E001) return 'ʔ-ɔ-˧';
          if (s.includes(E001)) return parseSyl(s.replace(E001, 'ော')).replace(/ɔ-˥$/, 'ɔ-˧');
          return parseSyl(s);
        } catch (e) { if (e instanceof SylErr) return null; throw e; }
      });
      for (const p of applyMined(run, parses, mv, ms)) if (p != null) out.push(p);
      run = [];
    };
    for (const syl of splitSyl(buf)) {
      if (reStart.test(syl) || syl.includes(E001)) run.push(syl);
      else { close(); if (syl in PUNCT) out.push(PUNCT[syl]); else out.push(syl.trim() ? syl : ' '); }
    }
    close();
  };
  let buf = '';
  for (const [k, v] of chunks) { if (k === 'R') buf += v; else { if (buf) { flush(buf); buf = ''; } out.push(v); } }
  if (buf) flush(buf);
  const P = ['.', '?', '!', ','], merged = [];
  out.forEach((tok, idx) => {
    const last = merged[merged.length - 1];
    if (tok === ' ') {
      const nxt = out.slice(idx + 1).find(x => x !== ' ');
      if (merged.length && !P.includes(last) && !isEn(last) && (nxt === undefined || !isEn(nxt))) merged.push(',');
    } else if (P.includes(tok)) {
      if (merged.length && last === ',') merged[merged.length - 1] = tok;
      else if (merged.length && ['.', '?', '!'].includes(last)) { if (tok !== last) merged.push(tok); }
      else merged.push(tok);
    } else merged.push(tok);
  });
  while (merged.length && merged[merged.length - 1] === ',') merged.pop();
  while (merged.length && P.includes(merged[0])) merged.shift();
  return merged.join(' ');
}
const CHAR = { k: 'k', g: 'ɡ', 'ŋ': 'ŋ', s: 's', z: 'z', 'ɲ': 'ɲ', t: 't', d: 'd', n: 'n', p: 'p', b: 'b', m: 'm', j: 'j', r: 'r', l: 'l', w: 'w', 'θ': 'θ', 'ð': 'ð', h: 'h', 'ʔ': 'ʔ', 'ʃ': 'ʃ', f: 'f', 'kʰ': 'kʰ', 'sʰ': 'sʰ', 'tʰ': 'tʰ', 'pʰ': 'pʰ', 'tɕ': 'ʧ', 'tɕʰ': 'ʧʰ', 'dʑ': 'ʤ', 'm̥': 'ʰm', 'n̥': 'ʰn', 'ɲ̥': 'ʰɲ', 'ŋ̊': 'ʰŋ', 'l̥': 'ʰl', 'w̥': 'w', a: 'a', i: 'i', u: 'u', e: 'e', 'ɛ': 'ɛ', 'ɔ': 'ɔ', o: 'o', 'ə': 'ə', 'ɴ': 'ɴ', 'eɪ': 'A', 'oʊ': 'O', 'aɪ': 'I', 'aʊ': 'W', '˧': '→', '˥': '↗', 'ˀ': '↓' };
const RS = { 'ɪɴ': ['i', 'ɴ'], 'aɴ': ['a', 'ɴ'], 'eɪɴ': ['A', 'ɴ'], 'oʊɴ': ['O', 'ɴ'], 'ʊɴ': ['u', 'ɴ'], 'aɪɴ': ['I', 'ɴ'], 'aʊɴ': ['W', 'ɴ'], 'ɪʔ': ['i', 'ʔ'], 'ʊʔ': ['u', 'ʔ'], 'aʔ': ['a', 'ʔ'], 'ɛʔ': ['ɛ', 'ʔ'], 'eɪʔ': ['A', 'ʔ'], 'oʊʔ': ['O', 'ʔ'], 'aɪʔ': ['I', 'ʔ'], 'aʊʔ': ['W', 'ʔ'], a: ['a'], i: ['i'], u: ['u'], e: ['e'], 'ɛ': ['ɛ'], 'ɔ': ['ɔ'], o: ['o'], 'ə': ['ə'] };
function sylToChars(syl) {
  const p = syl.split('-'), tone = ['˧', '˥', 'ˀ'].includes(p[p.length - 1]) ? p[p.length - 1] : null, core = tone ? p.slice(0, -1) : p;
  const need = (k) => { if (!(k in CHAR)) throw new KeyError(k); return CHAR[k]; };
  const out = [need(core[0]), ...core.slice(1, -1).map(need), ...(RS[core[core.length - 1]] || (() => { throw new KeyError('r'); })()).map(c => CHAR[c] ?? c)];
  if (tone) out.push(CHAR[tone]);
  return out.join('');
}
class KeyError extends Error {}
function phonemize(t) {
  const out = [];
  for (const tok of g2p(t).split(/\s+/).filter(Boolean)) {
    try {
      if (['.', '?', '!', ','].includes(tok)) out.push(tok);
      else if (tok.includes('-') || tok in RS) out.push(tok.includes('-') ? sylToChars(tok) : tok);
      else if (isEn(tok)) out.push(tok);
      else if (/^\p{L}/u.test(tok)) out.push(sylToChars(tok));
    } catch (e) { if (!(e instanceof KeyError)) throw e; }
  }
  return out.join(' ');
}
function splitSpeech(t, limit = 200) {
  const units = [];
  for (const sent of t.split(/(?<=[။!?…\n])\s*/)) for (let cl of sent.split(/(?<=၊)\s*/)) {
    while (cl.length > limit) { let cut = cl.lastIndexOf(' ', limit); if (cut <= 0) cut = limit; units.push(cl.slice(0, cut)); cl = cl.slice(cut).trim(); }
    if (cl.trim()) units.push(cl.trim());
  }
  const pieces = []; let cur = '';
  for (const u of units) { if (cur && cur.length + 1 + u.length > limit) { pieces.push(cur); cur = u; } else cur = `${cur} ${u}`.trim(); }
  if (cur) pieces.push(cur);
  return pieces;
}

/* ---------- ONNX voices ---------- */
async function loadOrt() {
  if (ort) return;
  ort = await import(ORT_BASE + 'ort.wasm.min.mjs');
  ort.env.wasm.wasmPaths = ORT_BASE; ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = false;
}
async function loadFrontend() {
  if (FE) return;
  const lex = {}, mv = new Set(), ms = new Set();
  for (const line of (await text(`${HF}/frontend/lexicon_exceptions.tsv`, 'lexicon')).split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const [k, v] = line.split('\t'); lex[normalize(k).replace(/ော်|ေါ်/g, E001)] = v;
  }
  for (const line of (await text(`${HF}/frontend/mined_rules.tsv`, 'rules')).split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const [kind, ctx, syl] = line.split('\t'); (kind === 'voicing' ? mv : ms).add(ctx + '\t' + syl);
  }
  FE = { lex, keys: Object.keys(lex).sort((a, b) => b.length - a.length), mv, ms };
}
async function release() { if (cur) { await cur.enc.release(); await cur.dec.release(); cur = null; } }
async function getVoice(id) {
  if (cur?.id === id) return cur;
  await release(); await loadOrt(); await loadFrontend();
  for (const k in prog) delete prog[k];
  post('status', { message: `အသံ model ဖွင့်နေပါတယ် (${id})…` });
  const meta = JSON.parse(await text(voiceUrl(id, 'voice.json'), 'voice.json'));
  const opt = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const enc = await ort.InferenceSession.create(new Uint8Array(await fetchCached(voiceUrl(id, 'encoder.onnx'), 'encoder')), opt);
  const dec = await ort.InferenceSession.create(new Uint8Array(await fetchCached(voiceUrl(id, 'decoder.onnx'), 'decoder')), opt);
  return (cur = { id, meta, enc, dec });
}
const repeatAxis2 = (data, C, N, d, T) => { const o = new Float32Array(C * T); let p = 0; for (let c = 0; c < C; c++) for (let n = 0; n < N; n++) { const v = data[c * N + n]; for (let r = 0; r < d[n]; r++) o[p++] = v; } return o; };

async function speakPiece(v, piece) {
  const chars = phonemize(prepareNames(piece)), vocab = v.meta.vocab, tokens = [];
  for (const ch of chars) if (ch in vocab) tokens.push(vocab[ch]);
  if (!tokens.length) throw new Error(`ဖတ်လို့ရတဲ့ အသံထွက် မထွက်ပါ: "${piece.slice(0, 30)}"`);
  if (tokens.length > 508) throw new Error('စာကြောင်း အရမ်းရှည်နေပါတယ်၊ ခွဲရေးပါ။');
  const idx = v.meta.centers.reduce((b, c, i, a) => Math.abs(c - tokens.length) < Math.abs(a[b] - tokens.length) ? i : b, 0);
  const st = v.meta.styles[idx], dims = [1]; let a = st; while (Array.isArray(a)) { dims.push(a.length); a = a[0]; }
  const sty = () => new ort.Tensor('float32', Float32Array.from(st.flat(Infinity)), dims);
  const tk = [0, ...tokens, 0];
  const r = await v.enc.run({ tokens: new ort.Tensor('int64', BigInt64Array.from(tk.map(BigInt)), [1, tk.length]), style: sty() });
  const d = Array.from(r.durations.data, Number), T = d.reduce((x, y) => x + y, 0);
  if (Math.min(...d) < 1 || T < 1 || T > 20000) throw new Error('Duration မမှန်ပါ');
  const [, Cp, N] = r.prosody.dims, [, Ct] = r.text.dims;
  const o = await v.dec.run({ prosody: new ort.Tensor('float32', repeatAxis2(r.prosody.data, Cp, N, d, T), [1, Cp, T]), text: new ort.Tensor('float32', repeatAxis2(r.text.data, Ct, N, d, T), [1, Ct, T]), style: sty() });
  const s = Float32Array.from(o[v.dec.outputNames[0]].data);
  if (s.length < 2400 || !s.every(Number.isFinite)) throw new Error('Model က အသံမမှန် ထုတ်ပေးပါတယ်');
  return s;
}
const prepareNames = replaceNames;
const concat = (parts) => { const o = new Float32Array(parts.reduce((n, p) => n + p.length, 0)); let p = 0; for (const x of parts) { o.set(x, p); p += x.length; } return o; };
function wavBlob(f, sr) {
  const n = f.length, b = new ArrayBuffer(44 + n * 2), v = new DataView(b), w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0, o = 44; i < n; i++, o += 2) { const x = Math.max(-1, Math.min(1, f[i])); v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
  return new Blob([b], { type: 'audio/wav' });
}

async function synthJob({ lines, normalizeNumbers, gap }) {
  const results = new Array(lines.length); let done = 0;
  for (const id of [...new Set(lines.map(l => l.voice))]) {      // one voice in memory at a time
    const v = await getVoice(id);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].voice !== id) continue;
      post('status', { message: `အသံထုတ်နေပါတယ် (${done + 1}/${lines.length})…` });
      const t = normalizeNumbers ? verbalize(lines[i].text) : lines[i].text, parts = [];
      for (const piece of splitSpeech(t)) { if (parts.length) parts.push(new Float32Array(4800)); parts.push(await speakPiece(v, piece)); }
      results[i] = concat(parts); post('progress', { done: ++done, total: lines.length });
    }
  }
  const silence = new Float32Array(Math.round(SR * gap)), seq = [];
  results.forEach((r, i) => { if (i) seq.push(silence); seq.push(r); });
  const all = concat(seq);
  post('audio', { blob: wavBlob(all, SR), seconds: all.length / SR });
}

self.onmessage = async ({ data: m }) => {
  try {
    if (m.type === 'init') post('cached', { ids: await cachedVoices(m.ids) });
    else if (m.type === 'download') { await getVoice(m.id); post('cached', { ids: await cachedVoices(m.ids) }); post('idle'); }
    else if (m.type === 'synth') await synthJob(m);
  } catch (e) { post('error', { message: e?.message || String(e) }); }
};

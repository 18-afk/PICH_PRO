/* PICH PRO · editor de afinación (interfaz, edición y reproducción) */
import { encodeWav, encodeMidi, detectKey, idbPut, idbGet, download } from './io.js?v=2';

const NAMES = ['Do', 'Do♯', 'Re', 'Re♯', 'Mi', 'Fa', 'Fa♯', 'Sol', 'Sol♯', 'La', 'La♯', 'Si'];
const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] };
const BLACK = new Set([1, 3, 6, 8, 10]);
const KW = 54, RH = 24;

const $ = (id) => document.getElementById(id);
const cv = $('roll'), ctx = cv.getContext('2d');
const ov = $('over'), octx = ov.getContext('2d');
const main = $('main');
let DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));

const S = {
  ready: false, name: '', sr: 44100, buf: null, out: null,
  hop: 0, nFrames: 0, f0: null, rms: null, midi: null, amp: null, peakRms: 1,
  notes: [], sel: new Set(), nextId: 1,
  tool: 'pitch', snap: true, root: 0, mode: 'major', algo: 'mel', blob: null,
  view: { t0: 0, pps: 120, top: 80, spp: 20 },
  undo: [], redo: [], bypass: false, loop: false,
  play: { on: false, src: null, g: null, ctxT: 0, pos: 0, lo: 0, hi: 0 },
  box: null, dirty: true, renderId: 0, renderWait: null, rendering: false
};

const noteName = (m) => { const r = Math.round(m); return NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1); };
const fmtTime = (t, dec = true) => {
  t = Math.max(0, t);
  const m = Math.floor(t / 60), s = t - m * 60;
  return m + ':' + (dec ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0'));
};
const fr2t = (i) => i * S.hop / S.sr;
const t2fr = (t) => Math.round(t * S.sr / S.hop);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
function median(a) { a = a.filter((x) => !isNaN(x)).sort((p, q) => p - q); const n = a.length; return n ? (n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2) : NaN; }

// ---------- avisos ----------
let toastT;
function toast(msg, err) {
  const el = $('toast'); el.textContent = msg; el.hidden = false; el.classList.toggle('err', !!err);
  clearTimeout(toastT); toastT = setTimeout(() => (el.hidden = true), err ? 6000 : 2600);
}
function busy(on, txt, p) {
  $('busy').hidden = !on;
  if (txt) $('busyTxt').textContent = txt;
  $('busyBar').style.width = Math.round((p || 0) * 100) + '%';
}

// ---------- audio ----------
let AC = null;
function ac() {
  if (!AC) {
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
    AC = new (window.AudioContext || window.webkitAudioContext)();
  }
  return AC;
}
function decode(arr) {
  const c = ac();
  return new Promise((res, rej) => {
    const p = c.decodeAudioData(arr, res, rej);
    if (p && p.then) p.then(res, rej);
  });
}

// ---------- worker ----------
const worker = new Worker('js/worker.js?v=2');
const pending = new Map();
let reqId = 0;
worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'progress') { busy(true, null, m.p); return; }
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  if (m.type === 'error') p.rej(new Error(m.message)); else p.res(m);
};
function call(msg, transfer) {
  return new Promise((res, rej) => {
    const id = ++reqId;
    pending.set(id, { res, rej });
    worker.postMessage({ ...msg, id }, transfer || []);
  });
}

// ---------- carga y análisis ----------
async function loadBlob(blob, name, restore, reanalyze) {
  if (restore && restore.algo) setAlgo(restore.algo, true);
  stop();
  busy(true, 'Abriendo audio…', 0.02);
  try {
    const arr = await blob.arrayBuffer();
    const buf = await decode(arr);
    if (buf.duration > 12 * 60) throw new Error('El audio dura más de 12 minutos. Recórtalo primero.');
    S.buf = buf; S.blob = blob; S.out = null; sentCurves = null; S.name = name.replace(/\.[^.]+$/, '') || 'audio'; S.sr = buf.sampleRate;
    busy(true, S.algo === 'perc' ? 'Detectando golpes…' : 'Detectando notas…', 0.05);
    const channels = [];
    for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) channels.push(buf.getChannelData(c).slice());
    const r = await call({ type: 'analyze', channels, sr: S.sr, algo: S.algo });
    S.hop = r.hop; S.nFrames = r.nFrames; S.f0 = r.f0; S.rms = r.rms;
    S.midi = new Float32Array(S.nFrames);
    for (let i = 0; i < S.nFrames; i++) S.midi[i] = S.f0[i] > 0 ? 69 + 12 * Math.log2(S.f0[i] / 440) : NaN;
    // envolvente para el grosor de los blobs
    let pk = 1e-9;
    for (let i = 0; i < S.nFrames; i++) pk = Math.max(pk, S.rms[i]);
    S.peakRms = pk;
    S.amp = new Float32Array(S.nFrames);
    for (let i = 0; i < S.nFrames; i++) {
      let a = 0, k = 0;
      for (let j = Math.max(0, i - 2); j <= Math.min(S.nFrames - 1, i + 2); j++) { a += S.rms[j]; k++; }
      S.amp[i] = Math.sqrt(a / k / pk);
    }
    S.notes = r.notes.map((n) => mkNote(n));
    S.nextId = S.notes.reduce((m, n) => Math.max(m, n.id), 0) + 1;
    S.sel.clear(); S.undo = []; S.redo = [];
    if (restore && restore.notes && restore.nFrames === S.nFrames) {
      applySnap(restore.notes);
      if (restore.root != null) { S.root = restore.root; S.mode = restore.mode; syncScaleUI(); }
    } else if (S.algo !== 'perc') {
      const k = detectKey(S.notes.map((n) => ({ pitch: n.center, dur: n.e - n.s })));
      if (k) { S.root = k.root; S.mode = k.mode; syncScaleUI(); }
    }
    S.ready = true;
    $('empty').hidden = true;
    $('tDur').textContent = '/ ' + fmtTime(buf.duration, false);
    S.play.pos = 0;
    fitView();
    buildOverview();
    busy(true, 'Preparando…', 0.97);
    await requestRender(true);
    busy(false);
    updateInsp(); updateButtons();
    if (!S.notes.length) toast('No encontré notas claras. Prueba con una voz sola, sin música de fondo.', true);
    else toast(S.algo === 'perc' ? `${S.notes.length} golpes detectados` : `${S.notes.length} notas · tonalidad: ${NAMES[S.root]} ${S.mode === 'major' ? 'mayor' : S.mode === 'minor' ? 'menor' : ''}`);
    if (!restore && !reanalyze) idbPut('audio', { blob, name }).catch(() => {});
    saveSoon();
  } catch (err) {
    console.error(err);
    busy(false);
    toast('No pude abrir el audio: ' + (err.message || err), true);
  }
}

// ---------- notas ----------
const curves = new Map();
const DEF = { shift: 0, mod: 1, drift: 0, gain: 0, vRate: 1, vDelay: 0, vAdd: 0, vAddRate: 5.5, formant: 0, trans: 70 };
const FIELDS = ['id', 's', 'e', 'center', 'level', ...Object.keys(DEF)];
function mkNote(n) {
  const o = { id: n.id, s: n.s, e: n.e, center: n.center, level: n.level ?? 0.5 };
  for (const k in DEF) o[k] = n[k] ?? DEF[k];
  return o;
}
function noteCurve(n) {
  const key = n.s + ':' + n.e + ':' + n.center.toFixed(4);
  let c = curves.get(key);
  if (c) return c;
  const len = n.e - n.s, dev = new Float32Array(len), slow = new Float32Array(len), fast = new Float32Array(len);
  for (let i = 0; i < len; i++) dev[i] = S.midi[n.s + i] - n.center;
  const R = Math.max(2, Math.round(0.07 * S.sr / S.hop));
  for (let i = 0; i < len; i++) {
    let a = 0, k = 0;
    for (let j = Math.max(0, i - R); j <= Math.min(len - 1, i + R); j++) if (!isNaN(dev[j])) { a += dev[j]; k++; }
    slow[i] = k ? a / k : 0;
    fast[i] = isNaN(dev[i]) ? 0 : dev[i] - slow[i];
  }
  c = { dev, slow, fast };
  if (curves.size > 4000) curves.clear();
  curves.set(key, c);
  return c;
}
function recenter(n) {
  const len = n.e - n.s, trim = Math.floor(len * 0.15), w = [];
  for (let i = n.s + trim; i < n.e - trim; i++) w.push(S.midi[i]);
  let c = median(w);
  if (isNaN(c)) c = median(Array.from(S.midi.subarray(n.s, n.e)));
  return isNaN(c) ? n.center : c;
}
// desviación editada (semitonos respecto al centro nuevo) en el índice k de la nota
function noteDev(n, c, k) {
  const d = c.dev[k];
  if (isNaN(d)) return NaN;
  const len = n.e - n.s, fd = S.hop / S.sr, t = k * fd, dur = len * fd;
  let fast = c.fast[k];
  if (n.vRate !== 1) {
    const L = len - 1;
    let kk = L > 0 ? (k * n.vRate) % (2 * L) : 0;
    if (kk > L) kk = 2 * L - kk;
    const i0 = Math.floor(kk), f = kk - i0;
    fast = c.fast[i0] * (1 - f) + c.fast[Math.min(L, i0 + 1)] * f;
  }
  const ramp = n.vDelay > 0 ? Math.pow(Math.min(1, t / n.vDelay), 2) : 1;
  // la corrección de deriva no toca la entrada ni la salida de la nota (suena natural)
  const dm = clamp(Math.min(t / 0.06, (dur - t) / 0.045), 0, 1);
  let add = 0;
  if (n.vAdd) add = (n.vAdd / 100) * Math.sin(2 * Math.PI * n.vAddRate * t) * ramp * clamp((dur - t) / 0.08, 0, 1) * clamp(t / 0.12, 0, 1);
  return fast * n.mod * ramp + c.slow[k] * (1 - n.drift * dm) + add;
}
// tono editado en el cuadro i (o NaN)
function editedAt(n, i, c) {
  const v = noteDev(n, c, i - n.s);
  return isNaN(v) ? NaN : n.center + n.shift + v;
}
const target = (n) => n.center + n.shift;

function snapshot() { return S.notes.map((n) => { const o = {}; for (const k of FIELDS) o[k] = n[k]; return o; }); }
function applySnap(sn) {
  S.notes = sn.map(mkNote);
  const ids = new Set(S.notes.map((n) => n.id));
  for (const id of [...S.sel]) if (!ids.has(id)) S.sel.delete(id);
  S.nextId = Math.max(S.nextId, ...S.notes.map((n) => n.id + 1), 1);
}
function pushUndo() { S.undo.push(snapshot()); if (S.undo.length > 150) S.undo.shift(); S.redo = []; updateButtons(); }
function commit() { S.dirty = true; requestRender(); updateInsp(); saveSoon(); updateButtons(); }
function undo() { if (!S.undo.length) return; S.redo.push(snapshot()); applySnap(S.undo.pop()); commit(); }
function redo() { if (!S.redo.length) return; S.undo.push(snapshot()); applySnap(S.redo.pop()); commit(); }
const selNotes = () => S.notes.filter((n) => S.sel.has(n.id));

function nearestScale(m) {
  const sc = SCALES[S.mode];
  let best = Math.round(m), bd = Infinity;
  for (let k = Math.round(m) - 2; k <= Math.round(m) + 2; k++) {
    const pc = (((k - S.root) % 12) + 12) % 12;
    if (!sc.includes(pc)) continue;
    const d = Math.abs(k - m);
    if (d < bd) { bd = d; best = k; }
  }
  return best;
}

function splitNote(n, t) {
  const f = t2fr(t);
  if (f - n.s < 3 || n.e - f < 3) return;
  pushUndo();
  const abs = target(n), edited = Math.abs(n.shift) > 1e-6;
  const a = mkNote({ ...n, e: f }), b = mkNote({ ...n, id: S.nextId++, s: f });
  for (const x of [a, b]) { x.center = recenter(x); x.shift = edited ? abs - x.center : 0; }
  const i = S.notes.indexOf(n);
  S.notes.splice(i, 1, a, b);
  S.sel = new Set([a.id, b.id]);
  commit();
}
function mergeSel() {
  const ns = selNotes().sort((p, q) => p.s - q.s);
  if (ns.length < 2) { toast('Selecciona dos o más notas para unirlas'); return; }
  pushUndo();
  const first = ns[0], abs = target(first), edited = Math.abs(first.shift) > 1e-6;
  const m = mkNote({ ...first, s: ns[0].s, e: Math.max(...ns.map((n) => n.e)), level: Math.max(...ns.map((n) => n.level)) });
  m.center = recenter(m); m.shift = edited ? abs - m.center : 0;
  S.notes = S.notes.filter((n) => !S.sel.has(n.id));
  S.notes.push(m); S.notes.sort((p, q) => p.s - q.s);
  S.sel = new Set([m.id]);
  commit();
}
function centerSel(list) {
  pushUndo();
  for (const n of list) n.shift = Math.round(target(n)) - n.center;
  commit();
}
function stepSel(d) {
  const ns = selNotes(); if (!ns.length) return;
  pushUndo();
  for (const n of ns) n.shift += d;
  commit();
}

// ---------- curvas de render ----------
function buildCurves() {
  const N = S.nFrames, notes = S.notes, perc = S.algo === 'perc';
  const base = new Float32Array(N), detail = new Float32Array(N), gdb = new Float32Array(N), form = new Float32Array(N);
  const owner = new Int32Array(N).fill(-1);
  notes.forEach((n, idx) => {
    const c = perc ? null : noteCurve(n), len = n.e - n.s, taper = 3;
    for (let i = n.s; i < n.e; i++) {
      owner[i] = idx; gdb[i] = n.gain;
      if (perc) continue;
      const k = i - n.s, d = c.dev[k];
      if (!isNaN(d)) {
        const w = Math.min(1, (k + 1) / taper, (len - k) / taper);
        detail[i] = (noteDev(n, c, k) - d) * w;
      }
    }
  });
  // valores por nota extendidos a los huecos (nota más cercana)
  const fillFrom = (get) => {
    const out = new Float32Array(N);
    let last = -1;
    const nextOwner = new Int32Array(N).fill(-1);
    for (let i = N - 1, nx = -1; i >= 0; i--) { if (owner[i] >= 0) nx = i; nextOwner[i] = nx; }
    for (let i = 0; i < N; i++) {
      if (owner[i] >= 0) { out[i] = get(notes[owner[i]]); last = i; continue; }
      const nx = nextOwner[i];
      const dl = last >= 0 ? i - last : Infinity, dn = nx >= 0 ? nx - i : Infinity;
      if (dl === Infinity && dn === Infinity) continue;
      out[i] = dl <= dn ? get(notes[owner[last]]) : get(notes[owner[nx]]);
    }
    // transiciones suaves entre notas vecinas (coseno), duración por nota
    const fd = S.hop / S.sr, maxGap = Math.round(0.12 / fd);
    for (let k = 0; k + 1 < notes.length; k++) {
      const A = notes[k], B = notes[k + 1];
      if (B.s - A.e > maxGap) continue;
      const va = get(A), vb = get(B);
      if (Math.abs(va - vb) < 1e-6) continue;
      const mid = (A.e + B.s) / 2;
      let half = Math.max(1, (B.trans / 1000) / fd / 2);
      half = Math.min(half, (A.e - A.s) * 0.45 + (mid - A.e), (B.e - B.s) * 0.45 + (B.s - mid));
      const i0 = Math.max(0, Math.floor(mid - half)), i1 = Math.min(N - 1, Math.ceil(mid + half));
      for (let i = i0; i <= i1; i++) {
        const w = 0.5 - 0.5 * Math.cos(Math.PI * clamp((i - (mid - half)) / (2 * half), 0, 1));
        out[i] = va * (1 - w) + vb * w;
      }
    }
    return out;
  };
  const smooth = (src, R) => {
    const pre = new Float64Array(N + 1), o = new Float32Array(N);
    for (let i = 0; i < N; i++) pre[i + 1] = pre[i] + src[i];
    for (let i = 0; i < N; i++) { const a = Math.max(0, i - R), b = Math.min(N, i + R + 1); o[i] = (pre[b] - pre[a]) / (b - a); }
    return o;
  };
  const R = Math.max(1, Math.round(0.006 * S.sr / S.hop));
  const bs = smooth(fillFrom((n) => n.shift), R);
  const fs = smooth(fillFrom((n) => n.formant + (perc ? n.shift : 0)), R);
  for (let i = 0; i < N; i++) gdb[i] = owner[i] >= 0 ? gdb[i] : 0;
  const gs = smooth(gdb, R + 3);
  const shift = new Float32Array(N), gain = new Float32Array(N);
  for (let i = 0; i < N; i++) { shift[i] = perc ? 0 : bs[i] + detail[i]; gain[i] = Math.pow(10, gs[i] / 20); form[i] = fs[i]; }
  return { shift, gain, formant: form };
}

let renderTimer = null, sentCurves = null;
function changedRange(c) {
  if (!sentCurves || !S.out) return null;
  let a = -1, b = -1;
  const p = sentCurves, N = c.shift.length;
  for (let i = 0; i < N; i++) {
    if (Math.abs(c.shift[i] - p.shift[i]) > 1e-5 || Math.abs(c.gain[i] - p.gain[i]) > 1e-5 || Math.abs(c.formant[i] - p.formant[i]) > 1e-5) { if (a < 0) a = i; b = i + 1; }
  }
  return a < 0 ? false : [a, b];
}
function requestRender(now) {
  clearTimeout(renderTimer);
  return new Promise((res) => {
    const go = async () => {
      const cur = buildCurves();
      const rng = changedRange(cur);
      if (rng === false) return res();
      sentCurves = { shift: cur.shift.slice(), gain: cur.gain.slice(), formant: cur.formant.slice() };
      let hasF = false; for (let i = 0; i < cur.formant.length; i++) if (cur.formant[i] !== 0) { hasF = true; break; }
      const id = ++S.renderId;
      S.rendering = true; updateButtons();
      try {
        const r = await call({ type: 'render', shift: cur.shift, gain: cur.gain, formant: hasF ? cur.formant : null, a: rng ? rng[0] : null, b: rng ? rng[1] : null }, [cur.shift.buffer, cur.gain.buffer]);
        if (r.full || !S.out) {
          const b = ac().createBuffer(r.channels.length, r.channels[0].length, S.sr);
          r.channels.forEach((c, i) => b.copyToChannel ? b.copyToChannel(c, i) : b.getChannelData(i).set(c));
          S.out = b;
        } else {
          r.channels.forEach((c, i) => S.out.getChannelData(i).set(c, r.sa));
        }
        if (id === S.renderId) { S.rendering = false; updateButtons(); }
        if (S.play.on && !S.bypass) restartAt(curPos());
      } catch (e) { S.rendering = false; toast('Error al procesar: ' + e.message, true); }
      res();
    };
    if (now) go(); else renderTimer = setTimeout(go, 40);
  });
}
async function renderReady() {
  clearTimeout(renderTimer);
  await requestRender(true);
  while (S.rendering) await new Promise((r) => setTimeout(r, 50));
}

// ---------- reproducción ----------
function loopRange() {
  if (!S.loop) return null;
  const ns = selNotes();
  if (!ns.length) {
    const a = Math.max(0, S.view.t0), b = Math.min(S.buf.duration, S.view.t0 + (cv.clientWidth - KW) / S.view.pps);
    return [a, b];
  }
  return [fr2t(Math.min(...ns.map((n) => n.s))) - 0.15, fr2t(Math.max(...ns.map((n) => n.e))) + 0.15];
}
function curPos() {
  const P = S.play;
  if (!P.on) return P.pos;
  let p = P.pos + (ac().currentTime - P.ctxT);
  if (P.hi > P.lo && p >= P.hi) p = P.lo + ((p - P.lo) % (P.hi - P.lo));
  return p;
}
function startSource(pos) {
  const c = ac();
  const buf = S.bypass || !S.out ? S.buf : S.out;
  const src = c.createBufferSource(), g = c.createGain();
  src.buffer = buf; src.connect(g); g.connect(c.destination);
  const lr = loopRange();
  let lo = 0, hi = 0;
  if (lr) {
    lo = clamp(lr[0], 0, buf.duration); hi = clamp(lr[1], 0, buf.duration);
    if (hi - lo > 0.1) { src.loop = true; src.loopStart = lo; src.loopEnd = hi; if (pos < lo || pos >= hi) pos = lo; } else { lo = hi = 0; }
  }
  g.gain.setValueAtTime(0, c.currentTime);
  g.gain.linearRampToValueAtTime(1, c.currentTime + 0.02);
  src.start(0, clamp(pos, 0, buf.duration - 0.001));
  src.onended = () => { if (S.play.src === src) { S.play.on = false; S.play.pos = 0; S.play.src = null; updatePlayIcon(); S.dirty = true; } };
  Object.assign(S.play, { on: true, src, g, ctxT: c.currentTime, pos, lo, hi });
}
function fadeOut() {
  const P = S.play;
  if (!P.src) return;
  const c = ac(), src = P.src, g = P.g;
  src.onended = null;
  try { g.gain.cancelScheduledValues(c.currentTime); g.gain.setValueAtTime(g.gain.value, c.currentTime); g.gain.linearRampToValueAtTime(0, c.currentTime + 0.025); src.stop(c.currentTime + 0.03); } catch (e) {}
  P.src = null;
}
function restartAt(pos) { fadeOut(); startSource(pos); }
async function play() {
  if (!S.ready) return;
  const c = ac();
  if (c.state !== 'running') await c.resume();
  let pos = S.play.pos;
  if (pos >= S.buf.duration - 0.05) pos = 0;
  startSource(pos);
  updatePlayIcon(); loop();
}
function stop() {
  if (!S.play.on) return;
  S.play.pos = curPos();
  fadeOut(); S.play.on = false; updatePlayIcon(); S.dirty = true;
}
function toggle() { S.play.on ? stop() : play(); }
function seek(t) {
  if (!S.ready) return;
  t = clamp(t, 0, S.buf.duration);
  if (S.play.on) restartAt(t); else S.play.pos = t;
  S.dirty = true;
}
function updatePlayIcon() {
  $('playIco').innerHTML = S.play.on ? '<path class="fill" d="M7 5h4v14H7zM13 5h4v14h-4z"/>' : '<path d="M7 5v14l12-7z" class="fill"/>';
}

// ---------- vista ----------
function resize() {
  DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const r = main.getBoundingClientRect();
  cv.width = Math.round(r.width * DPR); cv.height = Math.round(r.height * DPR);
  const o = ov.getBoundingClientRect();
  ov.width = Math.round(o.width * DPR); ov.height = Math.round(o.height * DPR);
  buildOverview(); S.dirty = true;
}
function fitView() {
  const W = cv.clientWidth - KW, H = cv.clientHeight - RH;
  const v = S.view;
  v.t0 = 0; v.pps = clamp(W / Math.max(1, S.buf.duration), 4, 2000);
  let lo = 120, hi = 0;
  for (const n of S.notes) { lo = Math.min(lo, target(n)); hi = Math.max(hi, target(n)); }
  if (lo > hi) { lo = 55; hi = 72; }
  const span = Math.max(12, hi - lo + 5);
  v.spp = clamp(H / span, 6, 60);
  v.top = (hi + lo) / 2 + (H / v.spp) / 2;
  S.dirty = true;
}
function zoomX(f, cx) {
  const v = S.view;
  if (cx == null) cx = KW + (cv.clientWidth - KW) / 2;
  const t = v.t0 + (cx - KW) / v.pps;
  v.pps = clamp(v.pps * f, 2, 4000);
  v.t0 = t - (cx - KW) / v.pps;
  clampView(); S.dirty = true;
}
function zoomY(f, cy) {
  const v = S.view;
  if (cy == null) cy = RH + (cv.clientHeight - RH) / 2;
  const m = v.top - (cy - RH) / v.spp;
  v.spp = clamp(v.spp * f, 4, 90);
  v.top = m + (cy - RH) / v.spp;
  clampView(); S.dirty = true;
}
function clampView() {
  const v = S.view;
  if (!S.buf) return;
  const vis = (cv.clientWidth - KW) / v.pps;
  v.t0 = clamp(v.t0, -vis * 0.1, Math.max(0, S.buf.duration - vis * 0.5));
  v.top = clamp(v.top, 30, 115);
}
const X = (t) => KW + (t - S.view.t0) * S.view.pps;
const T = (x) => S.view.t0 + (x - KW) / S.view.pps;
const Y = (m) => RH + (S.view.top - m) * S.view.spp;
const M = (y) => S.view.top - (y - RH) / S.view.spp;

// ---------- dibujo ----------
function draw() {
  const W = cv.clientWidth, H = cv.clientHeight, v = S.view;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.fillStyle = '#0d1117'; ctx.fillRect(0, 0, W, H);
  if (!S.ready) return;
  const sc = SCALES[S.mode];
  const mLo = Math.floor(M(H)) - 1, mHi = Math.ceil(v.top) + 1;
  // filas
  for (let m = mLo; m <= mHi; m++) {
    const pc = ((m % 12) + 12) % 12, y0 = Y(m + 0.5);
    const inScale = S.mode !== 'chromatic' && sc.includes(((pc - S.root) + 12) % 12);
    ctx.fillStyle = pc === S.root && S.mode !== 'chromatic' ? '#1b2433' : inScale ? '#151d2a' : BLACK.has(pc) ? '#0c1016' : '#10151d';
    ctx.fillRect(KW, y0, W - KW, v.spp);
    if (pc === 0) { ctx.fillStyle = '#26324a'; ctx.fillRect(KW, Y(m - 0.5) - 1, W - KW, 1); }
  }
  // rejilla de tiempo
  const steps = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120];
  const st = steps.find((s) => s * v.pps >= 80) || 120;
  ctx.fillStyle = 'rgba(255,255,255,.045)';
  for (let t = Math.floor(T(KW) / st) * st; t < T(W); t += st) { const x = Math.round(X(t)); if (x >= KW) ctx.fillRect(x, RH, 1, H - RH); }
  // región de repetición
  const lr = S.loop && loopRange();
  if (lr) { ctx.fillStyle = 'rgba(62,198,255,.06)'; ctx.fillRect(X(lr[0]), RH, X(lr[1]) - X(lr[0]), H - RH); }

  // notas
  const tA = T(KW) - 0.1, tB = T(W) + 0.1;
  const frDur = S.hop / S.sr;
  const step = Math.max(1, Math.floor(1.5 / (v.pps * frDur)));
  for (const n of S.notes) {
    const ts = fr2t(n.s), te = fr2t(n.e);
    if (te < tA || ts > tB) continue;
    const sel = S.sel.has(n.id), c = noteCurve(n), tg = target(n);
    const yc = Y(tg), len = n.e - n.s;
    // fantasma en la posición original
    if (Math.abs(n.shift) > 0.04) {
      ctx.strokeStyle = 'rgba(255,255,255,.22)'; ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
      const yo = Y(n.center), hh = Math.max(3, v.spp * 0.3);
      roundRect(X(ts), yo - hh, X(te) - X(ts), hh * 2, hh); ctx.stroke(); ctx.setLineDash([]);
      ctx.strokeStyle = 'rgba(255,255,255,.12)'; ctx.beginPath(); ctx.moveTo(X(ts) + 6, yo); ctx.lineTo(X(ts) + 6, yc); ctx.stroke();
    }
    // blob con grosor según volumen
    const hmax = v.spp * 0.95, gainF = Math.pow(10, n.gain / 40);
    ctx.beginPath();
    const top = [], bot = [];
    for (let i = n.s; i <= n.e; i += step) {
      const ii = Math.min(i, n.e - 1), k = ii - n.s;
      const tap = Math.min(1, (k + 1) / 4, (len - k) / 4);
      const h = Math.max(2.5, hmax * clamp((S.algo === 'perc' ? 0.45 : 0.18) + 0.82 * S.amp[ii] * gainF, 0.15, 1) * Math.sqrt(Math.max(0.05, tap)) / 2);
      const x = X(fr2t(i));
      top.push([x, yc - h]); bot.push([x, yc + h]);
    }
    ctx.moveTo(top[0][0], yc);
    for (const p of top) ctx.lineTo(p[0], p[1]);
    ctx.lineTo(X(te), yc);
    for (let i = bot.length - 1; i >= 0; i--) ctx.lineTo(bot[i][0], bot[i][1]);
    ctx.closePath();
    const gr = ctx.createLinearGradient(0, yc - hmax / 2, 0, yc + hmax / 2);
    if (sel) { gr.addColorStop(0, '#7fdcff'); gr.addColorStop(1, '#2a9fd6'); }
    else { gr.addColorStop(0, '#ffb35c'); gr.addColorStop(1, '#e0692e'); }
    ctx.fillStyle = gr; ctx.globalAlpha = sel ? 0.95 : 0.85; ctx.fill(); ctx.globalAlpha = 1;
    if (sel) { ctx.strokeStyle = '#d9f4ff'; ctx.lineWidth = 1.2; ctx.stroke(); }
    // curva de tono editada
    ctx.beginPath(); let pen = false;
    for (let i = n.s; i < n.e; i += step) {
      const p = editedAt(n, i, c);
      if (isNaN(p)) { pen = false; continue; }
      const x = X(fr2t(i)), y = Y(p);
      if (!pen) { ctx.moveTo(x, y); pen = true; } else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = sel ? 'rgba(10,30,45,.9)' : 'rgba(40,15,0,.75)'; ctx.lineWidth = 1.4; ctx.stroke();
    // etiqueta
    const wpx = X(te) - X(ts);
    if (wpx > 44 && v.spp >= 13 && (S.algo !== 'perc' || tagsNeeded(n))) {
      const cents = Math.round((tg - Math.round(tg)) * 100);
      ctx.font = '600 11px -apple-system, system-ui, sans-serif';
      ctx.fillStyle = sel ? '#e9f8ff' : '#ffe6cc';
      const tags = (Math.abs(n.formant) > 0.05 ? ' F' + (n.formant > 0 ? '+' : '') + n.formant.toFixed(1) : '') + (n.vAdd ? ' ~' : '') + (Math.abs(n.gain) > 0.05 ? ' ' + (n.gain > 0 ? '+' : '') + n.gain.toFixed(0) + 'dB' : '');
      ctx.fillText((S.algo === 'perc' ? '' : noteName(tg) + (Math.abs(cents) >= 5 ? (cents > 0 ? ' +' : ' ') + cents : '')) + tags, X(ts) + 3, yc - Math.max(8, v.spp * 0.55));
    }
  }
  // recuadro de selección
  if (S.box) {
    const b = S.box;
    ctx.fillStyle = 'rgba(62,198,255,.1)'; ctx.strokeStyle = 'rgba(62,198,255,.8)'; ctx.lineWidth = 1;
    ctx.fillRect(Math.min(b.x0, b.x1), Math.min(b.y0, b.y1), Math.abs(b.x1 - b.x0), Math.abs(b.y1 - b.y0));
    ctx.strokeRect(Math.min(b.x0, b.x1) + 0.5, Math.min(b.y0, b.y1) + 0.5, Math.abs(b.x1 - b.x0), Math.abs(b.y1 - b.y0));
  }
  // cursor de reproducción
  const ph = X(curPos());
  if (ph >= KW && ph <= W) { ctx.fillStyle = '#ffffff'; ctx.fillRect(Math.round(ph), RH, 1.5, H - RH); }

  // regla
  ctx.fillStyle = '#111823'; ctx.fillRect(KW, 0, W - KW, RH);
  ctx.fillStyle = '#243041'; ctx.fillRect(KW, RH - 1, W - KW, 1);
  ctx.font = '11px ui-monospace, Menlo, monospace'; ctx.fillStyle = '#8b9bb0';
  for (let t = Math.max(0, Math.floor(T(KW) / st) * st); t < T(W); t += st) {
    const x = X(t);
    if (x < KW) continue;
    ctx.fillRect(Math.round(x), RH - 7, 1, 6);
    ctx.fillText(st < 1 ? fmtTime(t) : fmtTime(t, false), x + 3, 14);
  }
  if (ph >= KW && ph <= W) { ctx.fillStyle = '#ff8a3d'; ctx.beginPath(); ctx.moveTo(ph - 6, 2); ctx.lineTo(ph + 6, 2); ctx.lineTo(ph, RH - 4); ctx.fill(); }

  // teclado
  for (let m = mLo; m <= mHi; m++) {
    const pc = ((m % 12) + 12) % 12, y0 = Y(m + 0.5);
    ctx.fillStyle = BLACK.has(pc) ? '#1d2532' : '#d8dee8';
    ctx.fillRect(0, y0, KW - 1, v.spp - (BLACK.has(pc) ? 0 : 1));
    if (pc === 0 || v.spp >= 16) {
      ctx.fillStyle = BLACK.has(pc) ? '#8b9bb0' : '#30394a';
      ctx.font = (pc === 0 ? '700 ' : '') + Math.min(11, v.spp - 2) + 'px -apple-system, system-ui, sans-serif';
      ctx.fillText(noteName(m), 4, y0 + v.spp / 2 + 4);
    }
  }
  ctx.fillStyle = '#111823'; ctx.fillRect(0, 0, KW, RH);
}
function tagsNeeded(n) { return Math.abs(n.formant) > 0.05 || Math.abs(n.gain) > 0.05 || Math.abs(n.shift) > 0.05; }
function roundRect(x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

// vista general
let ovPeaks = null;
function buildOverview() {
  if (!S.buf) return;
  const w = Math.max(1, Math.round(ov.clientWidth)), d = S.buf.getChannelData(0), n = d.length;
  ovPeaks = new Float32Array(w);
  const per = n / w;
  for (let i = 0; i < w; i++) {
    let m = 0;
    const a = Math.floor(i * per), b = Math.min(n, Math.floor((i + 1) * per));
    for (let k = a; k < b; k += 16) { const v = Math.abs(d[k]); if (v > m) m = v; }
    ovPeaks[i] = m;
  }
  let pk = 1e-6; for (const v of ovPeaks) pk = Math.max(pk, v);
  for (let i = 0; i < w; i++) ovPeaks[i] /= pk;
}
function drawOverview() {
  const W = ov.clientWidth, H = ov.clientHeight - (parseFloat(getComputedStyle(ov).paddingBottom) || 0);
  octx.setTransform(DPR, 0, 0, DPR, 0, 0);
  octx.clearRect(0, 0, W, ov.clientHeight);
  if (!S.ready || !ovPeaks) return;
  const dur = S.buf.duration, mid = H / 2;
  octx.fillStyle = '#2c3a4f';
  for (let i = 0; i < ovPeaks.length; i++) { const h = Math.max(1, ovPeaks[i] * (H - 10) / 2); octx.fillRect(i, mid - h, 1, h * 2); }
  octx.fillStyle = 'rgba(255,138,61,.85)';
  let lo = 120, hi = 0;
  for (const n of S.notes) { lo = Math.min(lo, target(n)); hi = Math.max(hi, target(n)); }
  const span = Math.max(1, hi - lo);
  for (const n of S.notes) {
    const x = fr2t(n.s) / dur * W, w = Math.max(1, (fr2t(n.e) - fr2t(n.s)) / dur * W);
    const y = 6 + (1 - (target(n) - lo) / span) * (H - 14);
    octx.fillStyle = S.sel.has(n.id) ? '#7fdcff' : 'rgba(255,138,61,.9)';
    octx.fillRect(x, y, w, 2.5);
  }
  const vx = S.view.t0 / dur * W, vw = (cv.clientWidth - KW) / S.view.pps / dur * W;
  octx.strokeStyle = 'rgba(255,255,255,.7)'; octx.lineWidth = 1;
  octx.strokeRect(Math.max(0.5, vx + 0.5), 1.5, Math.min(W - 1, vw), H - 3);
  octx.fillStyle = 'rgba(255,255,255,.05)'; octx.fillRect(vx, 1, vw, H - 2);
  octx.fillStyle = '#fff'; octx.fillRect(curPos() / dur * W, 0, 1.5, H);
}

let lastPh = -1;
function loop() {
  if (S.play.on) {
    const p = curPos(), v = S.view, vis = (cv.clientWidth - KW) / v.pps;
    if (!activeDrag() && (p > v.t0 + vis * 0.92 || p < v.t0)) { v.t0 = p - vis * 0.08; clampView(); }
    $('tNow').textContent = fmtTime(p);
    if (p !== lastPh) { lastPh = p; S.dirty = true; }
  }
  if (S.dirty) { S.dirty = false; draw(); drawOverview(); if (!S.play.on) $('tNow').textContent = fmtTime(curPos()); }
  requestAnimationFrame(loop);
}
let loopStarted = false;
function startLoop() { if (!loopStarted) { loopStarted = true; requestAnimationFrame(loop); } }

// ---------- interacción en el lienzo ----------
const PTOOLS = {
  mod: { key: 'mod', per: 120, min: 0, max: 2, label: 'Vibrato', fmt: (v) => Math.round(v * 100) + '%' },
  drift: { key: 'drift', per: 120, min: 0, max: 1, label: 'Corregir deriva', fmt: (v) => Math.round(v * 100) + '%' },
  formant: { key: 'formant', per: 18, min: -12, max: 12, label: 'Formante', fmt: (v) => (v > 0 ? '+' : '') + v.toFixed(1) + ' st' },
  gain: { key: 'gain', per: 6, min: -24, max: 12, label: 'Volumen', fmt: (v) => (v > 0 ? '+' : '') + v.toFixed(1) + ' dB' }
};
function toastLive(msg) { const el = $('toast'); el.textContent = msg; el.hidden = false; el.classList.remove('err'); clearTimeout(toastT); toastT = setTimeout(() => (el.hidden = true), 900); }
const ptrs = new Map();
let gest = null, drag = null, lastTap = { id: 0, t: 0 };
const activeDrag = () => !!(drag && drag.type !== 'seek') || !!gest;
function local(e) { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
function hitNote(x, y) {
  const t = T(x), f = t2fr(t);
  let best = null, bd = Infinity;
  const tol = Math.max(S.view.spp * 0.6, 14);
  for (const n of S.notes) {
    if (f < n.s - 1 || f > n.e + 1) continue;
    const d = Math.abs(y - Y(target(n)));
    if (d < tol && d < bd) { bd = d; best = n; }
  }
  return best;
}
function cancelDrag() {
  if (drag && drag.type === 'pitch' && drag.moved) { for (const n of S.notes) if (drag.start.has(n.id)) n.shift = drag.start.get(n.id); }
  drag = null; S.box = null; S.dirty = true;
}
cv.addEventListener('pointerdown', (e) => {
  if (!S.ready) return;
  e.preventDefault();
  try { cv.setPointerCapture(e.pointerId); } catch (_) {}
  const p = local(e);
  ptrs.set(e.pointerId, p);
  if (ptrs.size === 2) {
    cancelDrag();
    const [a, b] = [...ptrs.values()];
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    gest = { dx: Math.abs(a.x - b.x) + 30, dy: Math.abs(a.y - b.y) + 30, pps: S.view.pps, spp: S.view.spp, t: T(cx), m: M(cy) };
    return;
  }
  if (ptrs.size > 2) return;
  const { x, y } = p;
  if (y < RH) { drag = { type: 'seek' }; seek(T(x)); return; }
  if (x < KW) { drag = { type: 'panY', y0: y, top0: S.view.top }; return; }
  const hit = hitNote(x, y);
  if (S.tool === 'split' && hit) { splitNote(hit, T(x)); return; }
  if (PTOOLS[S.tool] && hit) {
    if (e.shiftKey || e.metaKey || e.ctrlKey) { S.sel.has(hit.id) ? S.sel.delete(hit.id) : S.sel.add(hit.id); }
    else if (!S.sel.has(hit.id)) S.sel = new Set([hit.id]);
    updateInsp();
    if (!S.sel.has(hit.id)) { S.dirty = true; return; }
    const P = PTOOLS[S.tool];
    drag = { type: 'param', P, y0: y, start: new Map(selNotes().map((n) => [n.id, n[P.key]])), moved: false };
    S.dirty = true;
    return;
  }
  if (S.tool === 'pitch' && hit) {
    const now = performance.now();
    if (lastTap.id === hit.id && now - lastTap.t < 330) { lastTap = { id: 0, t: 0 }; S.sel = new Set([...S.sel, hit.id]); centerSel(selNotes()); return; }
    lastTap = { id: hit.id, t: now };
    if (e.shiftKey || e.metaKey || e.ctrlKey) { S.sel.has(hit.id) ? S.sel.delete(hit.id) : S.sel.add(hit.id); }
    else if (!S.sel.has(hit.id)) S.sel = new Set([hit.id]);
    updateInsp();
    if (!S.sel.has(hit.id)) { S.dirty = true; return; }
    drag = { type: 'pitch', y0: y, hit, start: new Map(selNotes().map((n) => [n.id, n.shift])), moved: false, fine: e.altKey };
    S.dirty = true;
    return;
  }
  if (e.pointerType === 'touch' && S.tool !== 'select') { drag = { type: 'pan', x0: x, y0: y, t00: S.view.t0, top0: S.view.top, moved: false }; return; }
  drag = { type: 'box', add: e.shiftKey || e.metaKey || e.ctrlKey, base: new Set(S.sel) };
  S.box = { x0: x, y0: y, x1: x, y1: y };
});
cv.addEventListener('pointermove', (e) => {
  if (!ptrs.has(e.pointerId)) {
    if (S.ready && e.pointerType === 'mouse') { const p = local(e); cv.style.cursor = p.y < RH ? 'col-resize' : (S.tool === 'split' && hitNote(p.x, p.y)) ? 'crosshair' : hitNote(p.x, p.y) ? 'ns-resize' : 'default'; }
    return;
  }
  const p = local(e);
  ptrs.set(e.pointerId, p);
  if (gest && ptrs.size >= 2) {
    const [a, b] = [...ptrs.values()];
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    const fx = (Math.abs(a.x - b.x) + 30) / gest.dx, fy = (Math.abs(a.y - b.y) + 30) / gest.dy;
    const v = S.view;
    v.pps = clamp(gest.pps * fx, 2, 4000);
    v.spp = clamp(gest.spp * fy, 4, 90);
    v.t0 = gest.t - (cx - KW) / v.pps;
    v.top = gest.m + (cy - RH) / v.spp;
    clampView(); S.dirty = true;
    return;
  }
  if (!drag) return;
  const { x, y } = p;
  if (drag.type === 'seek') seek(T(x));
  else if (drag.type === 'panY') { S.view.top = drag.top0 + (y - drag.y0) / S.view.spp; clampView(); }
  else if (drag.type === 'pan') {
    if (Math.hypot(x - drag.x0, y - drag.y0) > 6) drag.moved = true;
    S.view.t0 = drag.t00 - (x - drag.x0) / S.view.pps;
    S.view.top = drag.top0 + (y - drag.y0) / S.view.spp; clampView();
  } else if (drag.type === 'pitch') {
    const dy = y - drag.y0;
    if (!drag.moved && Math.abs(dy) < 4) return;
    if (!drag.moved) { drag.moved = true; S.undo.push(snapshot()); S.redo = []; }
    const k = (e.altKey || drag.fine) ? 0.25 : 1;
    const d = -dy / S.view.spp * k;
    for (const n of S.notes) if (drag.start.has(n.id)) n.shift = drag.start.get(n.id) + d;
    updateInsp(true);
  } else if (drag.type === 'param') {
    const dy = y - drag.y0;
    if (!drag.moved && Math.abs(dy) < 4) return;
    if (!drag.moved) { drag.moved = true; S.undo.push(snapshot()); S.redo = []; }
    const P = drag.P;
    for (const n of S.notes) if (drag.start.has(n.id)) n[P.key] = clamp(drag.start.get(n.id) - dy / P.per, P.min, P.max);
    updateInsp(); toastLive(P.label + ': ' + P.fmt(selNotes()[0][P.key]));
  } else if (drag.type === 'box') {
    S.box.x1 = x; S.box.y1 = y;
    const b = S.box, ta = T(Math.min(b.x0, b.x1)), tb = T(Math.max(b.x0, b.x1)), ma = M(Math.max(b.y0, b.y1)), mb = M(Math.min(b.y0, b.y1));
    const s = new Set(drag.add ? drag.base : []);
    for (const n of S.notes) { const tg = target(n); if (fr2t(n.e) >= ta && fr2t(n.s) <= tb && tg >= ma - 0.5 && tg <= mb + 0.5) s.add(n.id); }
    S.sel = s;
  }
  S.dirty = true;
});
function endPointer(e) {
  if (!ptrs.has(e.pointerId)) return;
  ptrs.delete(e.pointerId);
  if (gest) { if (ptrs.size < 2) { gest = null; drag = null; } return; }
  if (!drag) return;
  const d = drag; drag = null;
  if (d.type === 'param' && d.moved) { commit(); }
  else if (d.type === 'pitch' && d.moved) {
    if (S.snap && !e.altKey && !d.fine) {
      const tg = target(d.hit), adj = Math.round(tg) - tg;
      for (const n of S.notes) if (d.start.has(n.id)) n.shift += adj;
    }
    commit();
  } else if (d.type === 'pan' && !d.moved) {
    S.sel.clear(); updateInsp();
  } else if (d.type === 'box') {
    const b = S.box; S.box = null;
    if (b && Math.hypot(b.x1 - b.x0, b.y1 - b.y0) < 5 && !d.add) { S.sel.clear(); }
    updateInsp();
  }
  S.dirty = true;
}
cv.addEventListener('pointerup', endPointer);
cv.addEventListener('pointercancel', (e) => { cancelDrag(); ptrs.delete(e.pointerId); if (ptrs.size < 2) gest = null; });
cv.addEventListener('wheel', (e) => {
  if (!S.ready) return;
  e.preventDefault();
  const p = local(e);
  if (e.ctrlKey || e.metaKey) zoomX(Math.exp(-e.deltaY * 0.01), p.x);
  else if (e.altKey) zoomY(Math.exp(-e.deltaY * 0.01), p.y);
  else {
    const dx = e.shiftKey ? e.deltaY : e.deltaX, dy = e.shiftKey ? 0 : e.deltaY;
    S.view.t0 += dx / S.view.pps; S.view.top -= dy / S.view.spp * 0.6; clampView();
  }
  S.dirty = true;
}, { passive: false });
// Safari: gestos de pellizco en trackpad
let gs0 = null;
cv.addEventListener('gesturestart', (e) => { e.preventDefault(); gs0 = S.view.pps; });
cv.addEventListener('gesturechange', (e) => { e.preventDefault(); if (gs0) { const p = local(e); const f = gs0 * e.scale / S.view.pps; zoomX(f, p.x); } });
cv.addEventListener('gestureend', (e) => { e.preventDefault(); gs0 = null; });

// vista general: tocar/arrastrar para moverse
let ovDrag = false;
function ovSeek(e) {
  if (!S.ready) return;
  const r = ov.getBoundingClientRect(), t = (e.clientX - r.left) / r.width * S.buf.duration;
  const vis = (cv.clientWidth - KW) / S.view.pps;
  S.view.t0 = t - vis / 2; clampView(); S.dirty = true;
}
ov.addEventListener('pointerdown', (e) => { ovDrag = true; try { ov.setPointerCapture(e.pointerId); } catch (_) {} ovSeek(e); });
ov.addEventListener('pointermove', (e) => { if (ovDrag) ovSeek(e); });
ov.addEventListener('pointerup', () => (ovDrag = false));
ov.addEventListener('pointercancel', () => (ovDrag = false));

// ---------- inspector ----------
function updateInsp(live) {
  const ns = selNotes();
  $('insp').hidden = !ns.length;
  if (!ns.length) { S.dirty = true; return; }
  const n = ns[0];
  const tg = target(n), cents = Math.round((tg - Math.round(tg)) * 100);
  $('iName').textContent = ns.length > 1 ? `${ns.length} notas` : noteName(tg);
  $('iInfo').textContent = ns.length > 1 ? '' : `${cents >= 0 ? '+' : ''}${cents}¢ · ${fr2t(n.s).toFixed(2)} s · ${((n.e - n.s) * S.hop / S.sr * 1000).toFixed(0)} ms` + (Math.abs(n.shift) > 0.004 ? ` · movida ${n.shift > 0 ? '+' : ''}${n.shift.toFixed(2)} st` : '');
  if (live) return;
  for (const d of SLIDERS) {
    const el = $('s_' + d.key);
    el.value = d.toUI(n[d.key]); $('o_' + d.key).textContent = d.fmt(n[d.key]);
    el.closest('.sl').hidden = S.algo === 'perc' && d.mel;
  }
  $('iMerge').disabled = ns.length < 2;
  S.dirty = true;
}
const SLIDERS = [
  { key: 'mod', label: 'Vibrato', min: 0, max: 200, step: 1, mel: 1, toUI: (v) => Math.round(v * 100), fromUI: (v) => v / 100, fmt: (v) => Math.round(v * 100) + '%' },
  { key: 'vRate', label: 'Velocidad vib.', min: 50, max: 200, step: 1, mel: 1, toUI: (v) => Math.round(v * 100), fromUI: (v) => v / 100, fmt: (v) => Math.round(v * 100) + '%' },
  { key: 'vDelay', label: 'Retardo vib.', min: 0, max: 800, step: 10, mel: 1, toUI: (v) => Math.round(v * 1000), fromUI: (v) => v / 1000, fmt: (v) => Math.round(v * 1000) + ' ms' },
  { key: 'vAdd', label: 'Agregar vib.', min: 0, max: 100, step: 1, mel: 1, toUI: (v) => v, fromUI: (v) => v, fmt: (v) => Math.round(v) + '¢' },
  { key: 'drift', label: 'Deriva', min: 0, max: 100, step: 1, mel: 1, toUI: (v) => Math.round(v * 100), fromUI: (v) => v / 100, fmt: (v) => Math.round(v * 100) + '%' },
  { key: 'trans', label: 'Transición', min: 10, max: 300, step: 5, mel: 1, toUI: (v) => v, fromUI: (v) => v, fmt: (v) => Math.round(v) + ' ms' },
  { key: 'formant', label: 'Formante', min: -12, max: 12, step: 0.1, toUI: (v) => v, fromUI: (v) => v, fmt: (v) => (v > 0 ? '+' : '') + (+v).toFixed(1) + ' st' },
  { key: 'gain', label: 'Volumen', min: -24, max: 12, step: 0.5, toUI: (v) => v, fromUI: (v) => v, fmt: (v) => (v > 0 ? '+' : '') + (+v).toFixed(1) + ' dB' }
];
$('isl').innerHTML = SLIDERS.map((d) => `<label class="sl"><span>${d.label}</span><input type="range" id="s_${d.key}" min="${d.min}" max="${d.max}" step="${d.step}"><output id="o_${d.key}"></output></label>`).join('');
let slidUndo = false;
for (const d of SLIDERS) {
  const el = $('s_' + d.key);
  el.addEventListener('input', () => {
    if (!slidUndo) { pushUndo(); slidUndo = true; }
    for (const n of selNotes()) n[d.key] = d.fromUI(+el.value);
    $('o_' + d.key).textContent = d.fmt(d.fromUI(+el.value));
    S.dirty = true;
  });
  el.addEventListener('change', () => { slidUndo = false; commit(); });
  el.addEventListener('dblclick', () => { pushUndo(); for (const n of selNotes()) n[d.key] = DEF[d.key]; commit(); });
}
document.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => stepSel(+b.dataset.step)));
$('iCenter').onclick = () => centerSel(selNotes());
$('iMerge').onclick = mergeSel;
$('iReset').onclick = () => { pushUndo(); for (const n of selNotes()) Object.assign(n, DEF); commit(); };
$('iClose').onclick = () => { S.sel.clear(); updateInsp(); };

// ---------- modo de detección ----------
function setAlgo(a, quiet) {
  S.algo = a;
  $('sAlgo').value = a; $('eAlgo').value = a;
  document.body.classList.toggle('perc', a === 'perc');
  if (a === 'perc' && ['mod', 'drift'].includes(S.tool)) setTool('pitch');
}
$('eAlgo').onchange = () => setAlgo($('eAlgo').value);
$('sAlgo').onchange = () => {
  setAlgo($('sAlgo').value);
  if (S.ready && S.blob) { toast(S.algo === 'perc' ? 'Modo Percusivo: se vuelve a analizar' : 'Modo Melódico: se vuelve a analizar'); loadBlob(S.blob, S.name, null, true); }
};

// ---------- barra ----------
function syncScaleUI() { $('sRoot').value = S.root; $('sMode').value = S.mode; S.dirty = true; }
$('sRoot').innerHTML = NAMES.map((n, i) => `<option value="${i}">${n}</option>`).join('');
$('sRoot').onchange = () => { S.root = +$('sRoot').value; S.dirty = true; saveSoon(); };
$('sMode').onchange = () => { S.mode = $('sMode').value; S.dirty = true; saveSoon(); };
function updateButtons() {
  $('bUndo').disabled = !S.undo.length; $('bRedo').disabled = !S.redo.length;
  for (const id of ['bPlay', 'bHome', 'bLoop', 'bAB', 'bExport']) $(id).disabled = !S.ready;
  $('bAuto').disabled = !S.ready || S.algo === 'perc';
}
function setTool(t) {
  S.tool = t;
  document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
  cv.style.cursor = t === 'split' ? 'crosshair' : 'default';
  if (S.ready && PTOOLS[t]) toast('Arrastra sobre una nota hacia arriba o abajo para cambiar ' + PTOOLS[t].label.toLowerCase());
}
document.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
$('bSnap').onclick = () => { S.snap = !S.snap; $('bSnap').classList.toggle('on', S.snap); toast(S.snap ? 'Imán activado: las notas caen en el semitono' : 'Imán desactivado: movimiento libre'); };
$('bPlay').onclick = toggle;
$('bHome').onclick = () => { seek(0); S.view.t0 = 0; clampView(); };
$('bLoop').onclick = () => { S.loop = !S.loop; $('bLoop').classList.toggle('on', S.loop); if (S.play.on) restartAt(curPos()); S.dirty = true; };
$('bAB').onclick = () => { S.bypass = !S.bypass; $('bAB').classList.toggle('on', S.bypass); if (S.play.on) restartAt(curPos()); toast(S.bypass ? 'Escuchando el ORIGINAL' : 'Escuchando la versión afinada'); };
$('bUndo').onclick = undo; $('bRedo').onclick = redo;
$('zIn').onclick = () => zoomX(1.5); $('zOut').onclick = () => zoomX(1 / 1.5); $('zFit').onclick = () => S.ready && fitView();
const pickFile = () => $('file').click();
$('bOpen').onclick = pickFile; $('eOpen').onclick = pickFile;
$('file').onchange = () => { const f = $('file').files[0]; if (f) loadBlob(f, f.name); $('file').value = ''; };

// autoafinar
const dAuto = $('dAuto');
for (const [i, o, u] of [['aPitch', 'oaPitch', '%'], ['aDrift', 'oaDrift', '%'], ['aMod', 'oaMod', '%'], ['aTrans', 'oaTrans', ' ms']]) $(i).oninput = () => ($(o).textContent = $(i).value + u);
$('bAuto').onclick = () => {
  const n = S.sel.size;
  $('autoScope').textContent = n ? `Se aplica a las ${n} notas seleccionadas.` : 'Se aplica a todas las notas.';
  $('autoScale').textContent = S.mode === 'chromatic' ? 'Cromática (semitono más cercano)' : `${NAMES[S.root]} ${S.mode === 'major' ? 'mayor' : 'menor'}`;
  dAuto.showModal();
};
dAuto.addEventListener('close', () => {
  if (dAuto.returnValue !== 'ok') return;
  const list = S.sel.size ? selNotes() : S.notes;
  const pa = $('aPitch').value / 100, da = $('aDrift').value / 100, ma = $('aMod').value / 100, tr = +$('aTrans').value;
  pushUndo();
  for (const n of list) {
    const cur = target(n), tg = nearestScale(cur);
    n.shift = (cur + (tg - cur) * pa) - n.center;
    n.drift = da; n.mod = ma; n.trans = tr;
  }
  commit();
  toast(`Afinadas ${list.length} notas`);
});

// exportar
const dExp = $('dExport');
$('bExport').onclick = () => dExp.showModal();
dExp.addEventListener('close', async () => {
  const v = dExp.returnValue;
  if (v === 'wav') {
    busy(true, 'Preparando WAV…', 0.5);
    await renderReady();
    const ch = []; for (let c = 0; c < S.out.numberOfChannels; c++) ch.push(S.out.getChannelData(c));
    download(encodeWav(ch, S.sr, 24), S.name + '_afinado.wav');
    busy(false);
  } else if (v === 'midi') {
    const bpm = clamp(+$('xBpm').value || 120, 30, 300);
    const notes = S.notes.map((n) => ({ start: fr2t(n.s), end: fr2t(n.e), pitch: Math.round(target(n)), vel: Math.round(40 + 87 * clamp(n.level, 0, 1)) }));
    download(encodeMidi(notes, bpm, S.name), S.name + '_melodia.mid');
  }
});

// ---------- teclado ----------
window.addEventListener('keydown', (e) => {
  if (e.target.closest && e.target.closest('input, select, textarea, dialog')) return;
  const mod = e.metaKey || e.ctrlKey;
  if (e.code === 'Space') { e.preventDefault(); toggle(); }
  else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
  else if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); S.sel = new Set(S.notes.map((n) => n.id)); updateInsp(); }
  else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); stepSel((e.key === 'ArrowUp' ? 1 : -1) * (e.altKey ? 0.1 : 1)); }
  else if (e.key === 'Escape') { S.sel.clear(); updateInsp(); }
  else if (e.key === '1') setTool('pitch');
  else if (e.key === '2') setTool('split');
  else if (e.key === '3') setTool('select');
  else if (e.key === '4' && S.algo !== 'perc') setTool('mod');
  else if (e.key === '5' && S.algo !== 'perc') setTool('drift');
  else if (e.key === '6') setTool('formant');
  else if (e.key === '7') setTool('gain');
  else if (e.key.toLowerCase() === 'o' && !mod) pickFile();
  else if (e.key === '+' || e.key === '=') zoomX(1.4);
  else if (e.key === '-') zoomX(1 / 1.4);
  else if (e.key.toLowerCase() === 'b') $('bAB').click();
  else if (e.key === 'Home') $('bHome').click();
});

// ---------- arrastrar y soltar ----------
window.addEventListener('dragover', (e) => { e.preventDefault(); main.classList.add('drop'); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) main.classList.remove('drop'); });
window.addEventListener('drop', (e) => {
  e.preventDefault(); main.classList.remove('drop');
  const f = e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) loadBlob(f, f.name);
});

// ---------- grabar ----------
const dRec = $('dRec');
let rec = null;
async function startRec() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    const c = ac(); if (c.state !== 'running') await c.resume();
    const an = c.createAnalyser(); an.fftSize = 1024;
    const srcN = c.createMediaStreamSource(stream); srcN.connect(an);
    const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', ''].find((m) => !m || (window.MediaRecorder && MediaRecorder.isTypeSupported(m)));
    const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    mr.ondataavailable = (ev) => ev.data.size && chunks.push(ev.data);
    rec = { stream, mr, chunks, an, srcN, t0: performance.now(), keep: false };
    mr.onstop = () => {
      stream.getTracks().forEach((t) => t.stop()); srcN.disconnect();
      const r = rec; rec = null;
      if (r.keep && chunks.length) loadBlob(new Blob(chunks, { type: mr.mimeType || 'audio/mp4' }), 'grabacion-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-'));
    };
    mr.start(250);
    dRec.showModal();
    const buf = new Float32Array(an.fftSize);
    const tick = () => {
      if (!rec) return;
      an.getFloatTimeDomainData(buf);
      let pk = 0; for (const v of buf) pk = Math.max(pk, Math.abs(v));
      $('recMeter').style.width = Math.min(100, pk * 110) + '%';
      $('recTime').textContent = fmtTime((performance.now() - rec.t0) / 1000, false);
      requestAnimationFrame(tick);
    };
    tick();
  } catch (err) {
    toast('No pude usar el micrófono: ' + (err.message || err), true);
  }
}
dRec.addEventListener('close', () => { if (!rec) return; rec.keep = dRec.returnValue === 'stop'; rec.mr.stop(); });
$('bRec').onclick = startRec; $('eRec').onclick = startRec;

// ---------- demo: voz sintética algo desafinada ----------
function demoBlob() {
  const sr = 44100;
  const mel = [[64, .45, 28], [64, .3, -20], [65, .35, 35], [67, .7, -38], [67, .3, 15], [65, .35, -30], [64, .35, 22], [62, .8, -45], [60, .45, 30], [60, .3, -15], [62, .35, 40], [64, .5, -25], [64, .45, 18], [62, .25, -35], [62, 1.0, 25]];
  const gap = 0.06, dur = mel.reduce((a, m) => a + m[1] + gap, 0.4);
  const n = Math.floor(dur * sr), x = new Float32Array(n);
  const forms = [[700, 110], [1220, 120], [2600, 160]];
  let t0 = 0.2, ph = 0, seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  for (const [m, d, cents] of mel) {
    const s = Math.floor(t0 * sr), e = Math.floor((t0 + d) * sr);
    for (let i = s; i < e; i++) {
      const tt = (i - s) / sr;
      const vib = 0.35 * Math.sin(2 * Math.PI * 5.4 * tt) * clamp((tt - 0.15) * 3, 0, 1);
      const scoop = -0.6 * Math.exp(-tt * 18);
      const f = 440 * Math.pow(2, (m - 69 + cents / 100 + vib + scoop) / 12);
      ph += 2 * Math.PI * f / sr;
      let v = 0;
      for (let h = 1; h <= 24; h++) {
        const fh = f * h;
        if (fh > 9000) break;
        let a = 0;
        for (const [fc, bw] of forms) a += 1 / (1 + Math.pow((fh - fc) / bw, 2));
        v += Math.sin(h * ph) * (0.25 / h + a * 0.5);
      }
      const env = Math.min(1, (i - s) / 900, (e - i) / 1400);
      x[i] = 0.12 * v * env + 0.002 * rnd();
    }
    t0 += d + gap;
  }
  let pk = 0; for (const v of x) pk = Math.max(pk, Math.abs(v));
  for (let i = 0; i < n; i++) x[i] *= 0.8 / pk;
  return encodeWav([x], sr, 16);
}
$('eDemo').onclick = () => loadBlob(demoBlob(), 'demo-voz.wav');

// ---------- autoguardado ----------
let saveT;
function saveSoon() {
  clearTimeout(saveT);
  saveT = setTimeout(() => { if (S.ready) idbPut('notes', { name: S.name, nFrames: S.nFrames, notes: snapshot(), root: S.root, mode: S.mode, algo: S.algo }).catch(() => {}); }, 700);
}
async function checkResume() {
  try {
    const a = await idbGet('audio');
    if (!a || !a.blob) return;
    const b = $('eResume');
    b.hidden = false; b.textContent = 'Continuar: ' + a.name;
    b.onclick = async () => { const nn = await idbGet('notes'); loadBlob(a.blob, a.name, nn || null); };
  } catch (e) {}
}

// ---------- inicio ----------
new ResizeObserver(resize).observe(main);
window.addEventListener('resize', resize);
resize(); updateButtons(); syncScaleUI(); startLoop(); checkResume();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
window.PICH = S; // depuración
window.PICHdbg = { full: () => { sentCurves = null; return requestRender(true); }, sel: (ids) => { S.sel = new Set(ids); updateInsp(); } };

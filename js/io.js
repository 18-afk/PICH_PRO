/* PICH PRO · exportar WAV / MIDI, detectar tonalidad, guardar proyecto */

export function encodeWav(channels, sr, bits = 24) {
  const nCh = channels.length, n = channels[0].length, bps = bits / 8;
  const dataLen = n * nCh * bps;
  const buf = new ArrayBuffer(44 + dataLen), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nCh, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * nCh * bps, true); v.setUint16(32, nCh * bps, true); v.setUint16(34, bits, true);
  str(36, 'data'); v.setUint32(40, dataLen, true);
  let o = 44;
  const max = bits === 24 ? 8388607 : 32767;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nCh; c++) {
      let s = Math.max(-1, Math.min(1, channels[c][i]));
      const q = Math.round(s * max);
      if (bits === 24) { v.setUint8(o, q & 255); v.setUint8(o + 1, (q >> 8) & 255); v.setUint8(o + 2, (q >> 16) & 255); o += 3; }
      else { v.setInt16(o, q, true); o += 2; }
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// notes: [{start, end (s), pitch (int), vel (1..127)}]
export function encodeMidi(notes, bpm = 120, name = 'Melodia') {
  const ppq = 480, tps = ppq * bpm / 60;
  const ev = [];
  for (const n of notes) {
    const p = Math.max(0, Math.min(127, n.pitch));
    ev.push({ t: Math.round(n.start * tps), d: [0x90, p, n.vel] });
    ev.push({ t: Math.max(Math.round(n.start * tps) + 1, Math.round(n.end * tps)), d: [0x80, p, 0] });
  }
  ev.sort((a, b) => a.t - b.t || (a.d[0] === 0x80 ? -1 : 1));
  const bytes = [];
  const vlq = (x) => {
    const st = [x & 127]; x >>= 7;
    while (x) { st.unshift((x & 127) | 128); x >>= 7; }
    bytes.push(...st);
  };
  // nombre de pista
  const nm = Array.from(new TextEncoder().encode(name)).slice(0, 100);
  vlq(0); bytes.push(0xff, 0x03); vlq(nm.length); bytes.push(...nm);
  // tempo
  const us = Math.round(60000000 / bpm);
  vlq(0); bytes.push(0xff, 0x51, 0x03, (us >> 16) & 255, (us >> 8) & 255, us & 255);
  vlq(0); bytes.push(0xff, 0x58, 0x04, 4, 2, 24, 8);
  let last = 0;
  for (const e of ev) { vlq(e.t - last); last = e.t; bytes.push(...e.d); }
  vlq(0); bytes.push(0xff, 0x2f, 0x00);
  const head = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, (ppq >> 8) & 255, ppq & 255];
  const len = bytes.length;
  const trk = [0x4d, 0x54, 0x72, 0x6b, (len >>> 24) & 255, (len >> 16) & 255, (len >> 8) & 255, len & 255];
  return new Blob([new Uint8Array([...head, ...trk, ...bytes])], { type: 'audio/midi' });
}

// Krumhansl-Schmuckler sobre duración de cada clase de altura
const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
function corr(a, b) {
  const ma = a.reduce((x, y) => x + y) / 12, mb = b.reduce((x, y) => x + y) / 12;
  let n = 0, da = 0, db = 0;
  for (let i = 0; i < 12; i++) { n += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
  return n / Math.sqrt(da * db || 1);
}
export function detectKey(items) { // items: [{pitch, dur}]
  const h = new Array(12).fill(0);
  for (const it of items) h[((Math.round(it.pitch) % 12) + 12) % 12] += it.dur;
  if (h.every((x) => x === 0)) return null;
  let best = { root: 0, mode: 'major', r: -2 };
  for (let r = 0; r < 12; r++) {
    for (const [mode, prof] of [['major', MAJ], ['minor', MIN]]) {
      const rot = prof.map((_, i) => prof[(i - r + 12) % 12]);
      const c = corr(h, rot);
      if (c > best.r) best = { root: r, mode, r: c };
    }
  }
  return best;
}

// ---- IndexedDB: último proyecto ----
const DB = 'pichpro', ST = 'proyecto';
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(ST);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
export async function idbPut(key, val) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(ST, 'readwrite');
    tx.objectStore(ST).put(val, key);
    tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
  });
}
export async function idbGet(key) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(ST, 'readonly');
    const r = tx.objectStore(ST).get(key);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}

export function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

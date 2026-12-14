/* AFINA · DSP: detección de tono (YIN con FFT), segmentación en notas y
   re-síntesis PSOLA con cambio de tono variable. Sin dependencias.
   Se usa dentro del worker (importScripts) y en pruebas con Node. */
'use strict';

const DSP = (() => {
  // ---------- FFT compleja radix-2 in-place ----------
  const fftCache = new Map();
  function fftTables(n) {
    let t = fftCache.get(n);
    if (t) return t;
    const rev = new Uint32Array(n);
    const bits = Math.log2(n) | 0;
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      rev[i] = r;
    }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      cos[i] = Math.cos(-2 * Math.PI * i / n);
      sin[i] = Math.sin(-2 * Math.PI * i / n);
    }
    t = { rev, cos, sin };
    fftCache.set(n, t);
    return t;
  }
  function fft(re, im, inverse) {
    const n = re.length;
    const { rev, cos, sin } = fftTables(n);
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sgn = inverse ? -1 : 1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = cos[k], wi = sgn * sin[k];
          const a = i + j, b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  // ---------- utilidades ----------
  function toMono(channels) {
    if (channels.length === 1) return channels[0];
    const n = channels[0].length, m = new Float32Array(n), k = 1 / channels.length;
    for (const c of channels) for (let i = 0; i < n; i++) m[i] += c[i] * k;
    return m;
  }

  // Paso bajo FIR (sinc con ventana) + diezmado entero.
  function decimate(x, factor) {
    if (factor <= 1) return Float32Array.from(x);
    const taps = 8 * factor + 1, h = new Float32Array(taps), fc = 0.45 / factor, mid = (taps - 1) / 2;
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const t = i - mid;
      const s = t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t);
      const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (taps - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (taps - 1));
      h[i] = s * w; sum += h[i];
    }
    for (let i = 0; i < taps; i++) h[i] /= sum;
    const n = Math.floor(x.length / factor), y = new Float32Array(n);
    for (let o = 0; o < n; o++) {
      const c = o * factor;
      let acc = 0;
      for (let i = 0; i < taps; i++) {
        const k = c + i - mid;
        if (k >= 0 && k < x.length) acc += x[k] * h[i];
      }
      y[o] = acc;
    }
    return y;
  }

  function median(arr) {
    const a = Array.from(arr).sort((p, q) => p - q);
    const n = a.length;
    if (!n) return NaN;
    return n % 2 ? a[(n - 1) / 2] : 0.5 * (a[n / 2 - 1] + a[n / 2]);
  }

  const hzToMidi = (f) => 69 + 12 * Math.log2(f / 440);
  const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12);

  // ---------- YIN ----------
  // Devuelve f0 (Hz, 0 = sin tono), confianza (0..1) y rms por cuadro.
  // Cuadro i centrado en i*hop (muestras originales).
  function detectPitch(channels, sr, opts = {}) {
    const fmin = opts.fmin || 65, fmax = opts.fmax || 1100;
    const mono = toMono(channels);
    const factor = Math.max(1, Math.round(sr / 16000));
    const x = decimate(mono, factor);
    const srp = sr / factor;
    const hopP = Math.max(1, Math.round(srp * 0.005));
    const hop = hopP * factor;
    const tauMin = Math.max(2, Math.floor(srp / fmax));
    const tauMax = Math.ceil(srp / fmin);
    const W = Math.max(256, 1 << Math.ceil(Math.log2(srp * 0.02)));
    const N = 1 << Math.ceil(Math.log2(2 * W + tauMax + 1));
    const nFrames = Math.floor(mono.length / hop) + 1;
    const f0 = new Float32Array(nFrames), conf = new Float32Array(nFrames), rms = new Float32Array(nFrames);
    const reA = new Float64Array(N), imA = new Float64Array(N), reB = new Float64Array(N), imB = new Float64Array(N);
    const d = new Float64Array(tauMax + 2);
    const seg = new Float64Array(W + tauMax + 1);
    const sq = new Float64Array(W + tauMax + 2);
    const half = (W + tauMax) >> 1;
    const onProgress = opts.onProgress;

    for (let i = 0; i < nFrames; i++) {
      const c = Math.round(i * hopP) - half;
      for (let k = 0; k < W + tauMax + 1; k++) {
        const idx = c + k;
        seg[k] = idx >= 0 && idx < x.length ? x[idx] : 0;
      }
      // rms sobre la ventana central (en señal original para mayor precisión)
      let e = 0;
      const c0 = i * hop - (W * factor >> 1);
      for (let k = 0; k < W * factor; k += 2) {
        const idx = c0 + k;
        const v = idx >= 0 && idx < mono.length ? mono[idx] : 0;
        e += v * v;
      }
      rms[i] = Math.sqrt(e / (W * factor / 2));
      if (rms[i] < 1e-4) continue;

      // correlación cruzada r(tau) = sum_{j<W} seg[j]*seg[j+tau] con FFT
      reA.fill(0); imA.fill(0); reB.fill(0); imB.fill(0);
      for (let k = 0; k < W; k++) reA[k] = seg[k];
      for (let k = 0; k < W + tauMax + 1; k++) reB[k] = seg[k];
      fft(reA, imA, false); fft(reB, imB, false);
      for (let k = 0; k < N; k++) {
        // conj(A) * B
        const r = reA[k] * reB[k] + imA[k] * imB[k];
        const m = reA[k] * imB[k] - imA[k] * reB[k];
        reA[k] = r; imA[k] = m;
      }
      fft(reA, imA, true);
      sq[0] = 0;
      for (let k = 0; k < W + tauMax + 1; k++) sq[k + 1] = sq[k] + seg[k] * seg[k];
      const e0 = sq[W] - sq[0];
      // diferencia y CMNDF
      d[0] = 1;
      let run = 0;
      for (let tau = 1; tau <= tauMax; tau++) {
        const et = sq[tau + W] - sq[tau];
        const diff = Math.max(0, e0 + et - 2 * reA[tau]);
        run += diff;
        d[tau] = run > 0 ? diff * tau / run : 1;
      }
      // primer mínimo bajo umbral
      const thr = 0.12;
      let best = -1;
      for (let tau = tauMin; tau < tauMax; tau++) {
        if (d[tau] < thr) {
          while (tau + 1 < tauMax && d[tau + 1] < d[tau]) tau++;
          best = tau; break;
        }
      }
      if (best < 0) {
        let mv = Infinity;
        for (let tau = tauMin; tau < tauMax; tau++) if (d[tau] < mv) { mv = d[tau]; best = tau; }
      }
      const a = d[best - 1], b = d[best], cc = d[best + 1];
      let shift = 0;
      const den = a - 2 * b + cc;
      if (best > tauMin && best < tauMax - 1 && den > 0) shift = 0.5 * (a - cc) / den;
      const tau = best + Math.max(-1, Math.min(1, shift));
      f0[i] = srp / tau;
      conf[i] = Math.max(0, 1 - b);
      if (onProgress && (i & 1023) === 0) onProgress(i / nFrames);
    }

    // sonoridad: confianza y energía relativa
    let peak = 0;
    for (let i = 0; i < nFrames; i++) if (rms[i] > peak) peak = rms[i];
    const gate = Math.max(peak * Math.pow(10, -42 / 20), 2e-4);
    const voiced = new Uint8Array(nFrames);
    for (let i = 0; i < nFrames; i++) voiced[i] = f0[i] > 0 && conf[i] > 0.78 && rms[i] > gate ? 1 : 0;
    // histéresis: extiende sobre cuadros vecinos con confianza media
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 1; i < nFrames - 1; i++) {
        if (!voiced[i] && f0[i] > 0 && conf[i] > 0.6 && rms[i] > gate && (voiced[i - 1] || voiced[i + 1])) {
          const ref = voiced[i - 1] ? f0[i - 1] : f0[i + 1];
          if (Math.abs(12 * Math.log2(f0[i] / ref)) < 1.5) voiced[i] = 1;
        }
      }
    }
    // corrige saltos de octava contra la mediana local
    const midi = new Float32Array(nFrames);
    for (let i = 0; i < nFrames; i++) midi[i] = voiced[i] ? hzToMidi(f0[i]) : NaN;
    const R = 12;
    for (let i = 0; i < nFrames; i++) {
      if (!voiced[i]) continue;
      const win = [];
      for (let k = Math.max(0, i - R); k <= Math.min(nFrames - 1, i + R); k++) if (voiced[k]) win.push(midi[k]);
      const med = median(win);
      const dlt = midi[i] - med;
      if (Math.abs(dlt - 12) < 1.2) midi[i] -= 12;
      else if (Math.abs(dlt + 12) < 1.2) midi[i] += 12;
      else if (Math.abs(dlt - 19) < 1.2) midi[i] -= 19.02;
    }
    // mediana de 3 para quitar picos sueltos
    const sm = Float32Array.from(midi);
    for (let i = 1; i < nFrames - 1; i++) {
      if (voiced[i - 1] && voiced[i] && voiced[i + 1]) sm[i] = median([midi[i - 1], midi[i], midi[i + 1]]);
    }
    // quita islas cortas (< 30 ms)
    const minRun = Math.max(2, Math.round(0.03 * sr / hop));
    for (let i = 0; i < nFrames;) {
      if (!voiced[i]) { i++; continue; }
      let j = i; while (j < nFrames && voiced[j]) j++;
      if (j - i < minRun) for (let k = i; k < j; k++) voiced[k] = 0;
      i = j;
    }
    for (let i = 0; i < nFrames; i++) {
      if (voiced[i]) f0[i] = midiToHz(sm[i]); else f0[i] = 0;
    }
    return { hop, f0, conf, rms, nFrames };
  }

  // ---------- segmentación en notas ----------
  function segmentNotes(an, sr) {
    const { f0, rms, nFrames, hop } = an;
    const fps = sr / hop;
    const midi = new Float32Array(nFrames);
    for (let i = 0; i < nFrames; i++) midi[i] = f0[i] > 0 ? hzToMidi(f0[i]) : NaN;
    const gapBridge = Math.round(0.025 * fps);
    const minLen = Math.round(0.06 * fps);
    const sustain = Math.round(0.045 * fps);
    const smR = Math.round(0.03 * fps);
    const notes = [];

    // tramos con tono (puentea huecos cortos)
    const runs = [];
    for (let i = 0; i < nFrames;) {
      if (!(f0[i] > 0)) { i++; continue; }
      let j = i;
      for (;;) {
        while (j < nFrames && f0[j] > 0) j++;
        let g = j; while (g < nFrames && !(f0[g] > 0) && g - j <= gapBridge) g++;
        if (g < nFrames && f0[g] > 0 && g - j <= gapBridge) j = g; else break;
      }
      runs.push([i, j]);
      i = j;
    }

    for (const [s, e] of runs) {
      // curva suavizada (mediana) para decidir cortes
      const smv = new Float32Array(e - s);
      for (let i = s; i < e; i++) {
        const w = [];
        for (let k = Math.max(s, i - smR); k <= Math.min(e - 1, i + smR); k++) if (!isNaN(midi[k])) w.push(midi[k]);
        smv[i - s] = w.length ? median(w) : NaN;
      }
      const cuts = [s];
      let start = s;
      const centerOf = (a, b) => {
        const w = [];
        for (let k = a; k < b; k++) if (!isNaN(smv[k - s])) w.push(smv[k - s]);
        return median(w);
      };
      let i = s + minLen;
      while (i < e) {
        const cen = centerOf(Math.max(start, i - Math.round(0.25 * fps)), i);
        const v = smv[i - s];
        if (!isNaN(v) && !isNaN(cen) && Math.abs(v - cen) > 0.8) {
          // ¿se sostiene la desviación?
          let k = i, ok = true;
          const dir = Math.sign(v - cen);
          for (; k < Math.min(e, i + sustain); k++) {
            const vv = smv[k - s];
            if (isNaN(vv) || Math.sign(vv - cen) !== dir || Math.abs(vv - cen) < 0.6) { ok = false; break; }
          }
          if (ok && e - i >= minLen) {
            // retrocede al inicio de la transición
            let c = i;
            while (c > start + minLen && Math.abs(smv[c - 1 - s] - cen) > 0.35) c--;
            cuts.push(c); start = c; i = c + minLen; continue;
          }
        }
        // corte por ataque de energía (nota repetida)
        if (i > start + minLen && i + 2 < e) {
          const back = Math.round(0.04 * fps);
          const before = Math.min(...Array.from(rms.subarray(Math.max(start, i - back), i)));
          if (rms[i] > 0 && before > 0 && rms[i + 2] / before > 2.8 && rms[i - 1] / before < 1.4) {
            cuts.push(i); start = i; i += minLen; continue;
          }
        }
        i++;
      }
      cuts.push(e);
      for (let c = 0; c < cuts.length - 1; c++) {
        let a = cuts[c], b = cuts[c + 1];
        while (a < b && !(f0[a] > 0)) a++;
        while (b > a && !(f0[b - 1] > 0)) b--;
        if (b - a < 2) continue;
        notes.push({ s: a, e: b });
      }
    }
    // une notas muy cortas con la vecina, calcula centros
    const center = (n) => {
      const len = n.e - n.s, trim = Math.floor(len * 0.15);
      const w = [];
      for (let k = n.s + trim; k < n.e - trim; k++) if (f0[k] > 0) w.push(midi[k]);
      if (!w.length) for (let k = n.s; k < n.e; k++) if (f0[k] > 0) w.push(midi[k]);
      return median(w);
    };
    let changed = true;
    while (changed) {
      changed = false;
      for (let k = 0; k < notes.length; k++) {
        const n = notes[k];
        if (n.e - n.s >= minLen) continue;
        const prev = notes[k - 1], next = notes[k + 1];
        const touchP = prev && n.s - prev.e <= gapBridge;
        const touchN = next && next.s - n.e <= gapBridge;
        if (!touchP && !touchN) { if (n.e - n.s < minLen / 2) { notes.splice(k, 1); changed = true; break; } continue; }
        const c = center(n);
        const target = touchP && (!touchN || Math.abs(center(prev) - c) <= Math.abs(center(next) - c)) ? prev : next;
        target.s = Math.min(target.s, n.s); target.e = Math.max(target.e, n.e);
        notes.splice(k, 1); changed = true; break;
      }
    }
    // une vecinas que quedaron en la misma nota sin ataque
    for (let k = 0; k < notes.length - 1; k++) {
      const a = notes[k], b = notes[k + 1];
      if (b.s - a.e <= 1 && Math.abs(center(a) - center(b)) < 0.45) {
        const pre = rms[Math.max(a.s, b.s - 3)], at = rms[Math.min(b.e - 1, b.s + 3)];
        if (!(at / Math.max(pre, 1e-6) > 2.5)) { a.e = b.e; notes.splice(k + 1, 1); k--; }
      }
    }
    let peak = 1e-9;
    for (let i = 0; i < nFrames; i++) if (rms[i] > peak) peak = rms[i];
    return notes.map((n, idx) => {
      let m = 0;
      for (let k = n.s; k < n.e; k++) m = Math.max(m, rms[k]);
      return { id: idx + 1, s: n.s, e: n.e, center: center(n), level: m / peak };
    });
  }

  // ---------- marcas de periodo ----------
  // Devuelve posiciones (muestras) de marcas de análisis + si son sonoras.
  function pitchMarks(mono, sr, an) {
    const { f0, hop, nFrames } = an;
    const n = mono.length;
    const unv = Math.round(sr * 0.005);
    const marks = [], vflag = [];
    const f0At = (t) => {
      const i = Math.round(t / hop);
      return i >= 0 && i < nFrames ? f0[i] : 0;
    };
    // señal suavizada para buscar picos
    const lp = new Float32Array(n);
    {
      const a = Math.exp(-2 * Math.PI * 1200 / sr);
      let y = 0;
      for (let i = 0; i < n; i++) { y = (1 - a) * mono[i] + a * y; lp[i] = y; }
      y = 0;
      for (let i = n - 1; i >= 0; i--) { y = (1 - a) * lp[i] + a * y; lp[i] = y; }
    }
    let t = 0, prevVoiced = false, sign = 1;
    while (t < n) {
      const f = f0At(t);
      if (f > 0) {
        const T = sr / f;
        let m = t;
        if (!prevVoiced) {
          // primer periodo: pico de mayor magnitud
          let best = t, bv = -1;
          for (let k = t; k < Math.min(n, t + T); k++) { const v = Math.abs(lp[k]); if (v > bv) { bv = v; best = k; } }
          m = best; sign = lp[best] >= 0 ? 1 : -1;
        } else {
          const r = Math.max(1, Math.round(0.12 * T));
          let best = t, bv = -Infinity;
          for (let k = Math.max(0, t - r); k <= Math.min(n - 1, t + r); k++) {
            const v = sign * lp[k];
            if (v > bv) { bv = v; best = k; }
          }
          m = best;
          if (marks.length && m - marks[marks.length - 1] < 0.6 * T) m = Math.round(t);
        }
        marks.push(m); vflag.push(1);
        prevVoiced = true;
        t = Math.round(m + T);
      } else {
        marks.push(Math.round(t)); vflag.push(0);
        prevVoiced = false;
        t = Math.round(t + unv);
      }
    }
    return { marks: Int32Array.from(marks), voiced: Uint8Array.from(vflag) };
  }

  // ---------- PSOLA ----------
  // shift: semitonos por cuadro (Float32Array nFrames), gain: lineal por cuadro.
  // Renderiza solo [sa, sb) muestras (por defecto todo).
  function psola(channels, sr, an, pm, shift, gain, sa, sb, formant) {
    const { hop, nFrames } = an;
    const { marks, voiced } = pm;
    const M = marks.length;
    const n = channels[0].length;
    if (sa == null) sa = 0;
    if (sb == null) sb = n;
    sa = Math.max(0, sa); sb = Math.min(n, sb);
    const len = sb - sa;
    const out = channels.map(() => new Float32Array(len));
    const wsum = new Float32Array(len);
    const at = (arr, t) => {
      const fi = t / hop, i = Math.floor(fi), fr = fi - i;
      if (i < 0) return arr[0];
      if (i >= nFrames - 1) return arr[nFrames - 1];
      return arr[i] * (1 - fr) + arr[i + 1] * fr;
    };
    // primera marca dentro (o justo antes) del tramo
    let lo = 0, hi = M - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (marks[mid] < sa) lo = mid + 1; else hi = mid; }
    let k = Math.max(0, lo - 1);
    let t = M ? marks[k] : 0;
    while (t < sb) {
      while (k + 1 < M && Math.abs(marks[k + 1] - t) <= Math.abs(marks[k] - t)) k++;
      const m = marks[k];
      const L = k > 0 ? m - marks[k - 1] : (k + 1 < M ? marks[k + 1] - m : 256);
      const R = k + 1 < M ? marks[k + 1] - m : L;
      let ratio = 1;
      if (voiced[k]) ratio = Math.pow(2, at(shift, t) / 12);
      // sin cambio de tono: vuelve a alinearse con las marcas (salida idéntica al original)
      if (Math.abs(ratio - 1) < 1e-4 && t !== m && !(formant && Math.abs(at(formant, t)) > 1e-4)) { t = m; if (t >= sb) break; }
      const g = gain ? at(gain, t) : 1;
      const stretch = ratio < 1 ? 1 / ratio : 1;
      const Lw = Math.max(1, Math.round(L * stretch)), Rw = Math.max(1, Math.round(R * stretch));
      const tc = Math.round(t);
      const fr = formant ? Math.pow(2, at(formant, t) / 12) : 1;
      if (Math.abs(fr - 1) < 1e-4) {
        const j0 = Math.max(-Lw, sa - tc, -m), j1 = Math.min(Rw, sb - tc, n - m);
        for (let j = j0; j < j1; j++) {
          const o = tc + j - sa, s = m + j;
          const w = j < 0 ? 0.5 + 0.5 * Math.cos(Math.PI * j / Lw) : 0.5 + 0.5 * Math.cos(Math.PI * j / Rw);
          const wg = w * g;
          for (let c = 0; c < channels.length; c++) out[c][o] += channels[c][s] * wg;
          wsum[o] += w;
        }
      } else {
        // formantes: el grano se lee más rápido/lento (cambia el timbre, no la nota)
        const j0 = Math.max(-Lw, sa - tc), j1 = Math.min(Rw, sb - tc);
        for (let j = j0; j < j1; j++) {
          const sp = m + j * fr;
          if (sp < 0 || sp >= n - 1) continue;
          const i0 = sp | 0, f = sp - i0;
          const o = tc + j - sa;
          const w = j < 0 ? 0.5 + 0.5 * Math.cos(Math.PI * j / Lw) : 0.5 + 0.5 * Math.cos(Math.PI * j / Rw);
          const wg = w * g;
          for (let c = 0; c < channels.length; c++) { const ch = channels[c]; out[c][o] += (ch[i0] + (ch[i0 + 1] - ch[i0]) * f) * wg; }
          wsum[o] += w;
        }
      }
      t += Math.max(1, R / ratio);
    }
    for (let i = 0; i < len; i++) {
      const w = wsum[i];
      if (w > 1e-3) { const inv = 1 / Math.max(w, 0.35); for (let c = 0; c < out.length; c++) out[c][i] *= inv; }
    }
    return out;
  }

  // ---------- modo percusivo: notas por ataques de energía ----------
  function segmentPercussive(channels, sr, an) {
    const { rms, nFrames, hop } = an;
    const mono = toMono(channels);
    const fps = sr / hop;
    const db = new Float32Array(nFrames);
    let peak = 1e-9;
    for (let i = 0; i < nFrames; i++) { db[i] = 20 * Math.log10(rms[i] + 1e-9); if (rms[i] > peak) peak = rms[i]; }
    const pdb = 20 * Math.log10(peak), gate = pdb - 40;
    const minGap = Math.round(0.06 * fps);
    const on = [];
    for (let i = 0; i < nFrames - 1; i++) {
      const p1 = i > 0 ? db[i - 1] : -200, p2 = i > 1 ? db[i - 2] : -200;
      const nov = db[i] - Math.min(p2, p1);
      if (nov > 6 && db[i] > gate && db[i] >= p1) {
        if (on.length && i - on[on.length - 1] < minGap) continue;
        on.push(i);
      }
    }
    const notes = [];
    for (let k = 0; k < on.length; k++) {
      const s = on[k], lim = k + 1 < on.length ? on[k + 1] : nFrames;
      let pk = -200, e = s;
      for (let i = s; i < lim; i++) { if (db[i] > pk) pk = db[i]; if (db[i] > pk - 35 && db[i] > gate - 10) e = i + 1; }
      if (e - s < 3) e = Math.min(lim, s + 3);
      // "altura" aproximada por cruces por cero en los primeros 60 ms
      const a = s * hop, b = Math.min(mono.length, a + Math.round(0.06 * sr));
      let z = 0;
      for (let i = a + 1; i < b; i++) if ((mono[i] >= 0) !== (mono[i - 1] >= 0)) z++;
      const f = Math.max(30, z * sr / 2 / Math.max(1, b - a));
      const m0 = Math.max(28, Math.min(100, 69 + 12 * Math.log2(f / 440)));
      const m = 45 + (m0 - 28) / 72 * 36; // rango compacto para verlo cómodo
      notes.push({ id: k + 1, s, e, center: Math.round(m), level: Math.pow(10, (pk - pdb) / 20) });
    }
    return notes;
  }

  return { segmentPercussive, fft, toMono, decimate, median, hzToMidi, midiToHz, detectPitch, segmentNotes, pitchMarks, psola };
})();

if (typeof module !== 'undefined') module.exports = DSP;

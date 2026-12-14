/* PICH PRO · worker de audio: análisis y render en segundo plano */
'use strict';
importScripts('dsp.js?v=2');

let S = null; // { channels, sr, an, pm, last }

self.onmessage = (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === 'analyze') {
      const { channels, sr } = msg;
      const an = DSP.detectPitch(channels, sr, {
        onProgress: (p) => self.postMessage({ type: 'progress', p: p * 0.85 })
      });
      let notes;
      if (msg.algo === 'perc') { an.f0.fill(0); notes = DSP.segmentPercussive(channels, sr, an); }
      else notes = DSP.segmentNotes(an, sr);
      self.postMessage({ type: 'progress', p: 0.9 });
      const pm = DSP.pitchMarks(DSP.toMono(channels), sr, an);
      S = { channels, sr, an, pm, last: null };
      self.postMessage({
        type: 'analyzed', id: msg.id,
        hop: an.hop, f0: an.f0, rms: an.rms, conf: an.conf, nFrames: an.nFrames, notes
      });
    } else if (msg.type === 'render') {
      if (!S) throw new Error('Sin audio cargado');
      const n = S.channels[0].length;
      if (!S.last || msg.a == null) {
        // render completo
        const out = DSP.psola(S.channels, S.sr, S.an, S.pm, msg.shift, msg.gain, null, null, msg.formant);
        S.last = out;
        const copy = out.map((c) => c.slice());
        self.postMessage({ type: 'rendered', id: msg.id, sa: 0, full: true, channels: copy }, copy.map((c) => c.buffer));
        return;
      }
      // render parcial con fundido hacia lo anterior
      const margin = Math.round(S.sr * 0.12), xf = Math.round(S.sr * 0.05);
      const sa = Math.max(0, msg.a * S.an.hop - margin), sb = Math.min(n, msg.b * S.an.hop + margin);
      const seg = DSP.psola(S.channels, S.sr, S.an, S.pm, msg.shift, msg.gain, sa, sb, msg.formant);
      const len = sb - sa;
      for (let c = 0; c < seg.length; c++) {
        const old = S.last[c], s = seg[c];
        for (let i = 0; i < len; i++) {
          let w = 1;
          if (sa > 0 && i < xf) w = i / xf;
          if (sb < n && len - 1 - i < xf) w = Math.min(w, (len - 1 - i) / xf);
          if (w < 1) s[i] = s[i] * w + old[sa + i] * (1 - w);
        }
        old.set(s, sa);
      }
      self.postMessage({ type: 'rendered', id: msg.id, sa, full: false, channels: seg }, seg.map((c) => c.buffer));
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, message: String(err && err.message || err) });
  }
};

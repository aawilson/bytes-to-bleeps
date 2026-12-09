// Decoding: WAV in, bytes out.
//
// Bell 103: a general non-coherent FSK demodulator plus a software UART. It looks for
// both the originate (1070/1270 Hz) and answer (2025/2225 Hz) channels, so it works on
// either direction and on full-duplex recordings, at any sample rate.
//
// V.34 / V.90: only this app's own output. A third party listening to a full-duplex
// V.34 call hears both modems in the same band, and real modems separate them with echo
// cancellation using their own transmit signal. We do the equivalent: the decoder
// re-renders everything this app would have put on the line except the data stream
// (handshake, the other side's idle signal, hiss), subtracts it, and then solves for the
// data symbols by least squares through the known channel (pulse shape plus telephone
// filter). That needs the WAV as exported: same length, no resampling or effects.
//
// Depends on modem.js and fastmodems.js.
(function () {
"use strict";

const { BELL103, telephoneFilter } = globalThis.Bell103Modem;
const FM = globalThis.FastModems;

// ---------- WAV parsing ----------

// Returns { samples: Float32Array (mono, channels averaged), sampleRate }.
function parseWav(arrayBuffer) {
  const v = new DataView(arrayBuffer);
  const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (v.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("Not a WAV file.");
  let fmt = null, data = null;
  for (let o = 12; o + 8 <= v.byteLength;) {
    const id = tag(o), size = v.getUint32(o + 4, true), body = o + 8;
    if (id === "fmt ") {
      let format = v.getUint16(body, true);
      const channels = v.getUint16(body + 2, true);
      const sampleRate = v.getUint32(body + 4, true);
      const bits = v.getUint16(body + 14, true);
      if (format === 0xfffe && size >= 26) format = v.getUint16(body + 24, true); // WAVE_FORMAT_EXTENSIBLE
      fmt = { format, channels, sampleRate, bits };
    } else if (id === "data") {
      data = { offset: body, size: Math.min(size, v.byteLength - body) };
    }
    o = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error("WAV file is missing its format or data chunk.");
  const { format, channels, sampleRate, bits } = fmt;
  const bytesPer = bits / 8;
  if (!((format === 1 && [8, 16, 24, 32].includes(bits)) || (format === 3 && [32, 64].includes(bits)))) {
    throw new Error(`Unsupported WAV encoding (format ${format}, ${bits}-bit).`);
  }
  const frames = Math.floor(data.size / (bytesPer * channels));
  const out = new Float32Array(frames);
  const read = (o) => {
    if (format === 3) return bits === 32 ? v.getFloat32(o, true) : v.getFloat64(o, true);
    if (bits === 8) return (v.getUint8(o) - 128) / 128;
    if (bits === 16) return v.getInt16(o, true) / 32768;
    if (bits === 24) {
      let x = v.getUint8(o) | (v.getUint8(o + 1) << 8) | (v.getUint8(o + 2) << 16);
      if (x & 0x800000) x -= 0x1000000;
      return x / 8388608;
    }
    return v.getInt32(o, true) / 2147483648;
  };
  for (let i = 0; i < frames; i++) {
    let s = 0;
    for (let c = 0; c < channels; c++) s += read(data.offset + (i * channels + c) * bytesPer);
    out[i] = s / channels;
  }
  return { samples: out, sampleRate };
}

// ---------- helpers ----------

function percentile(arr, p, stride = 1) {
  const a = [];
  for (let i = 0; i < arr.length; i += stride) a.push(arr[i]);
  a.sort((x, y) => x - y);
  return a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : 0;
}

function goertzelPower(x, start, n, freq, sr) {
  const c = 2 * Math.cos((2 * Math.PI * freq) / sr);
  let s1 = 0, s2 = 0;
  const end = Math.min(x.length, start + n);
  for (let i = Math.max(0, start); i < end; i++) { const s = x[i] + c * s1 - s2; s2 = s1; s1 = s; }
  return s1 * s1 + s2 * s2 - c * s1 * s2;
}

// Magnitude of a tone over a centered sliding window of n samples.
function toneEnvelope(x, sr, freq, n) {
  const L = x.length, w = (2 * Math.PI * freq) / sr;
  const pc = new Float64Array(L + 1), ps = new Float64Array(L + 1);
  for (let i = 0; i < L; i++) {
    pc[i + 1] = pc[i] + x[i] * Math.cos(w * i);
    ps[i + 1] = ps[i] + x[i] * Math.sin(w * i);
  }
  const out = new Float32Array(L), h = Math.floor(n / 2);
  for (let i = 0; i < L; i++) {
    const a = Math.max(0, i - h), b = Math.min(L, i - h + n);
    const c = pc[b] - pc[a], s = ps[b] - ps[a];
    out[i] = (2 * Math.sqrt(c * c + s * s)) / n; // ~ tone amplitude
  }
  return out;
}

const bytesToText = (bytes) => new TextDecoder("utf-8", { fatal: false }).decode(bytes);

// ---------- Bell 103 ----------

/**
 * Decode Bell 103 (300 baud, 8N1) from audio. Returns one result per channel:
 * { channel: "originate"|"answer", present, bytes: Uint8Array, framingErrors,
 *   carrierSeconds, firstByteAt }.
 */
function decodeBell103(samples, sampleRate) {
  const sr = sampleRate, bitN = sr / BELL103.baud, win = Math.round(bitN);
  // Overall level, for deciding whether a channel's carrier is present.
  let peakRms = 0;
  {
    const blk = Math.round(sr * 0.05), rms = [];
    for (let i = 0; i + blk <= samples.length; i += blk) {
      let e = 0;
      for (let j = i; j < i + blk; j++) e += samples[j] * samples[j];
      rms.push(Math.sqrt(e / blk));
    }
    peakRms = percentile(rms, 0.95);
  }

  return ["originate", "answer"].map((channel) => {
    const { mark, space } = BELL103[channel];
    const M = toneEnvelope(samples, sr, mark, win);
    const S = toneEnvelope(samples, sr, space, win);
    const L = samples.length;
    const e = new Float32Array(L);
    for (let i = 0; i < L; i++) e[i] = M[i] + S[i];
    const top = percentile(e, 0.95, 16);
    const present = peakRms > 1e-4 && top > 0.25 * peakRms;
    const thr = 0.4 * top;
    const on = (i) => e[i] > thr;
    const d = (i) => M[Math.min(L - 1, Math.max(0, Math.round(i)))] - S[Math.min(L - 1, Math.max(0, Math.round(i)))];

    let carrier = 0;
    for (let i = 0; i < L; i += 16) if (on(i)) carrier += 16;

    const bytes = [];
    let framingErrors = 0, firstByteAt = null;
    if (present) {
      let n = 1, markRun = 0;
      while (n + 10 * bitN < L) {
        if (!on(n)) { markRun = 0; n++; continue; }
        const isMark = d(n) > 0;
        // A start bit is a mark-to-space edge after at least half a bit of mark.
        if (isMark) { markRun++; n++; continue; }
        if (markRun < bitN / 2) { n++; continue; }
        if (d(n + bitN / 2) >= 0) { n++; markRun = 0; continue; } // glitch, not a start bit
        let b = 0;
        for (let i = 0; i < 8; i++) if (d(n + (1.5 + i) * bitN) > 0) b |= 1 << i;
        if (d(n + 9.5 * bitN) > 0) {
          if (firstByteAt === null) firstByteAt = n / sr;
          bytes.push(b);
          n = Math.round(n + 9.5 * bitN);
          markRun = bitN / 2; // we are in the middle of the stop bit
        } else {
          framingErrors++;
          n = Math.round(n + bitN / 2);
          markRun = 0;
        }
      }
    }
    return { channel, present, bytes: Uint8Array.from(bytes), framingErrors, carrierSeconds: carrier / sr, firstByteAt };
  });
}

// ---------- V.34 / V.90 (this app's output) ----------

// Banded symmetric positive-definite solve (Cholesky). A is given as rows of the
// upper band: A[i][k] = a(i, i + k), k = 0..W.
function solveBanded(n, W, A, rhs) {
  const L = A.map((row) => Float64Array.from(row)); // L[i][k] = l(i + k, i), lower band by column
  for (let j = 0; j < n; j++) {
    let d = L[j][0];
    for (let k = 1; k <= W && j - k >= 0; k++) d -= L[j - k][k] * L[j - k][k];
    d = Math.sqrt(Math.max(d, 1e-30));
    L[j][0] = d;
    for (let i = 1; i <= W && j + i < n; i++) {
      let s = L[j][i];
      for (let k = 1; k + i <= W && j - k >= 0; k++) s -= L[j - k][k] * L[j - k][k + i];
      L[j][i] = s / d;
    }
  }
  const y = Float64Array.from(rhs);
  for (let i = 0; i < n; i++) {
    for (let k = 1; k <= W && i - k >= 0; k++) y[i] -= L[i - k][k] * y[i - k];
    y[i] /= L[i][0];
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let k = 1; k <= W && i + k < n; k++) y[i] -= L[i][k] * y[i + k];
    y[i] /= L[i][0];
  }
  return y;
}

// Least-squares fit of r over [w0, w1) to a sum of basis vectors.
// bases: [{ start, data: Float32Array }] sorted by start.
function leastSquares(r, w0, w1, bases) {
  const n = bases.length;
  const clip = bases.map(({ start, data }) => {
    const a = Math.max(start, w0), b = Math.min(start + data.length, w1);
    return { a, b, start, data };
  });
  let W = 0;
  for (let i = 0; i < n; i++) {
    let j = i + 1;
    while (j < n && clip[j].a < clip[i].b) j++;
    W = Math.max(W, j - i - 1);
  }
  const A = Array.from({ length: n }, () => new Float64Array(W + 1));
  const rhs = new Float64Array(n);
  let trace = 0;
  for (let i = 0; i < n; i++) {
    const ci = clip[i];
    let s = 0;
    for (let t = ci.a; t < ci.b; t++) s += r[t] * ci.data[t - ci.start];
    rhs[i] = s;
    for (let k = 0; k <= W && i + k < n; k++) {
      const cj = clip[i + k];
      const a = Math.max(ci.a, cj.a), b = Math.min(ci.b, cj.b);
      let dot = 0;
      for (let t = a; t < b; t++) dot += ci.data[t - ci.start] * cj.data[t - cj.start];
      A[i][k] = dot;
    }
    trace += A[i][0];
  }
  const lambda = (1e-9 * trace) / Math.max(1, n);
  for (let i = 0; i < n; i++) A[i][0] += lambda;
  const x = solveBanded(n, W, A, rhs);
  // Fit quality: residual energy after the fit, relative to before.
  const fit = Float64Array.from(r.subarray(w0, w1));
  for (let i = 0; i < n; i++) {
    const c = clip[i];
    for (let t = c.a; t < c.b; t++) fit[t - w0] -= x[i] * c.data[t - c.start];
  }
  let e0 = 0, e1 = 0;
  for (let t = w0; t < w1; t++) e0 += r[t] * r[t];
  for (const v of fit) e1 += v * v;
  return { x, quality: e0 > 0 ? e1 / e0 : 1 };
}

function filteredBasis(sr, band, range, fill) {
  const tail = band ? Math.round(0.015 * sr) : 0;
  const [r0, r1] = range;
  const data = new Float32Array(r1 - r0 + tail);
  fill(data, r0);
  if (band) telephoneFilter(data, sr);
  return { start: r0, data };
}

function detectSettings(x, sr) {
  // Handshake: ANSam at 2100 Hz from 0.25 s. Its phase reverses every 450 ms, so
  // measure in short blocks (powers add, phases don't cancel).
  let tone = 0, other = 0;
  const blk = Math.round(0.1 * sr);
  if (x.length > 2 * sr) {
    for (let b = 0; b < 4; b++) {
      const s = Math.round(0.3 * sr) + b * blk;
      tone += goertzelPower(x, s, blk, 2100, sr);
      other += goertzelPower(x, s, blk, 1500, sr) + goertzelPower(x, s, blk, 2700, sr);
    }
  }
  const hs = tone > 20 * other && tone > 0;
  // Hiss: the opening silence (before 0.09 s) is exactly zero without it.
  let e = 0;
  const q = Math.round(0.09 * sr);
  for (let i = 0; i < q; i++) e += x[i] * x[i];
  const noise = Math.sqrt(e / q) > 2e-4;
  return { handshake: hs, noise };
}

/**
 * Try to decode this app's own V.34 or V.90 output. Returns the best match:
 * { kind: "v34"|"v90", sender, bytes, slicerError, settings }, { failed: true, kind, band }
 * when the handshake matched but the data couldn't be recovered, or null.
 */
function decodeAppFast(samples, sampleRate) {
  const sr = sampleRate, x = samples;
  if (!FM || x.length < 0.5 * sr) return null;
  const { handshake, noise } = detectSettings(x, sr);
  const hyps = [];
  for (const band of [true, false]) {
    hyps.push({ kind: "v34", sender: "originate", band }, { kind: "v34", sender: "answer", band }, { kind: "v90", sender: "answer", band });
  }

  let best = null, matched = null;
  for (const h of hyps) {
    const render = h.kind === "v90" ? FM.renderV90Call : FM.renderV34Call;
    const base = { sampleRate: sr, sender: h.sender, handshake, band: h.band, noise: noise ? 0.004 : 0 };
    const plan = render(new Uint8Array(0), { ...base, planOnly: true });
    const dur = x.length / sr - FM.HANGUP_TAIL - FM.TRAIL_SEC - plan.dataStart;
    let nBytes;
    if (h.kind === "v90") {
      const nPcm = Math.round(dur * FM.V90.pcmRate);
      nBytes = Math.floor((nPcm * 7) / 8);
      if (Math.ceil((nBytes * 8) / 7) !== nPcm) continue;
    } else {
      nBytes = Math.round(dur * FM.V34.baud);
    }
    if (nBytes < 0 || nBytes > 20000) continue;
    const ref = render(new Uint8Array(nBytes), { ...base, omitSender: true });
    if (Math.abs(ref.samples.length - x.length) > 1) continue;

    // Gain, from the part of the call before the data (if there is anything there).
    const s0 = Math.round(plan.dataStart * sr), pre = Math.max(0, s0 - Math.round(0.01 * sr));
    let xr = 0, rr = 0, xx = 0;
    for (let i = 0; i < pre; i++) { xr += x[i] * ref.samples[i]; rr += ref.samples[i] ** 2; xx += x[i] * x[i]; }
    const g = rr > 1e-9 ? xr / rr : 1;
    let preErr = 0;
    for (let i = 0; i < pre; i++) preErr += (x[i] - g * ref.samples[i]) ** 2;
    if (xx > 1e-9 && preErr / xx > 1e-3) continue; // handshake doesn't match

    if (!matched || (xx > 1e-9 && !matched.handshakeMatched)) matched = { ...h, handshakeMatched: xx > 1e-9 };
    const r = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) r[i] = x[i] - g * ref.samples[i];

    // Unknowns: the data symbols plus 30 of the trailing idle symbols.
    const extra = 30, bases = [];
    let w1;
    if (h.kind === "v90") {
      const nSym = Math.ceil((nBytes * 8) / 7) + extra, amp = g * FM.LEVELS.PCM;
      for (let k = 0; k < nSym; k++) {
        bases.push(filteredBasis(sr, h.band, FM.pulses.pcmPulseRange(sr, s0, k), (d, off) => FM.pulses.addPcmPulse(d, sr, s0, k, amp, off)));
      }
      w1 = FM.pulses.pcmPulseRange(sr, s0, nSym)[0];
    } else {
      const nSym = nBytes + extra, amp = g * (h.sender === "originate" ? FM.LEVELS.CALL : FM.LEVELS.ANS);
      for (let k = 0; k < nSym; k++) {
        const range = FM.pulses.qamPulseRange(sr, s0, k);
        bases.push(filteredBasis(sr, h.band, range, (d, off) => FM.pulses.addQamPulse(d, sr, s0, k, amp, 0, {}, off)));
        bases.push(filteredBasis(sr, h.band, range, (d, off) => FM.pulses.addQamPulse(d, sr, s0, k, 0, amp, {}, off)));
      }
      w1 = FM.pulses.qamPulseRange(sr, s0, nSym)[0];
    }
    const w0 = Math.max(0, bases[0].start);
    const { x: sol, quality: fitError } = leastSquares(r, w0, Math.min(w1, r.length), bases);
    if (fitError > 0.05) continue;

    // The least-squares fit alone can't tell hypotheses apart (any in-band signal fits),
    // so judge them by how cleanly the solved symbols land on constellation points.
    // Error is relative to half the spacing between points: 0 is perfect, ~0.5 is random.
    const I = FM.internals;
    let bits, slicerError = 0;
    if (h.kind === "v90") {
      const levels = Array.from(sol);
      bits = I.pcmDemap(levels);
      const pts = I.PCM_POINTS, nData = Math.max(1, Math.ceil((nBytes * 8) / 7));
      levels.slice(0, nData).forEach((v) => {
        const m = Math.abs(v);
        const bi = I.nearestPcmPoint(m);
        const half = ((pts[Math.min(pts.length - 1, bi + 1)] - pts[Math.max(0, bi - 1)]) / 4) || 1e-3;
        slicerError += ((m - pts[bi]) / half) ** 2;
      });
      slicerError = Math.sqrt(slicerError / nData);
      bits = I.descramble(bits, I.TAP_ANSWER);
    } else {
      // Judge only the data symbols; the trailing extras sit at the edge of the
      // window and are less well determined.
      const syms = [], nData = Math.max(1, nBytes);
      for (let k = 0; k < sol.length; k += 2) {
        syms.push([sol[k], sol[k + 1]]);
        if (k / 2 >= nData) continue;
        for (const v of [sol[k], sol[k + 1]]) {
          const lvl = Math.max(-15, Math.min(15, 2 * Math.round((v * 15 - 1) / 2) + 1));
          slicerError += (v * 15 - lvl) ** 2;
        }
      }
      slicerError = Math.sqrt(slicerError / (2 * nData));
      bits = I.descramble(I.qam256Demap(syms), h.sender === "originate" ? I.TAP_CALL : I.TAP_ANSWER);
    }
    if (best && slicerError >= best.slicerError) continue;
    const bytes = I.bitsToBytes(bits.slice(0, nBytes * 8));
    best = { kind: h.kind, sender: h.sender, bytes, slicerError, fitError, settings: { handshake, noise, band: h.band, gain: g } };
  }
  if (best && best.slicerError < 0.35) return best;
  // The start of the call matched, but the data didn't come out clean.
  if (matched && matched.handshakeMatched) return { failed: true, kind: matched.kind, band: matched.band };
  return null;
}

// ---------- top level ----------

/**
 * mode: "auto" | "bell103" | "v34" | "v90".
 * Returns { mode, sampleRate, duration, results: [{ label, bytes, text, notes }] }.
 */
function decode(samples, sampleRate, mode = "auto") {
  const duration = samples.length / sampleRate;
  const results = [];
  if (mode !== "bell103") {
    const fast = decodeAppFast(samples, sampleRate);
    if (fast && fast.failed) {
      const name = fast.kind === "v90" ? "V.90" : "V.34";
      return {
        mode: fast.kind, sampleRate, duration, results,
        error: fast.kind === "v90" && fast.band
          ? "This is a V.90 call from this app with the telephone band-limit on. The band-limit's high-pass filter " +
            "removes the lowest frequencies, which this simplified PCM data needs (real V.90 shapes its signal to " +
            "avoid them), so beyond a few dozen bytes the data can't be recovered. Export with the band-limit off to decode V.90."
          : `This looks like a ${name} call from this app, but the data didn't decode cleanly. Was the file edited, trimmed or resampled?`,
      };
    }
    if (fast && (mode === "auto" || mode === fast.kind)) {
      const who = fast.kind === "v90" ? "digital modem (downstream PCM)" : `${fast.sender === "originate" ? "calling" : "answering"} modem`;
      results.push({
        label: `${fast.kind === "v90" ? "V.90" : "V.34"}, ${who}`,
        bytes: fast.bytes, text: bytesToText(fast.bytes),
        notes: `Matched this app's output (${fast.settings.handshake ? "with" : "no"} handshake, band-limit ${fast.settings.band ? "on" : "off"}, hiss ${fast.settings.noise ? "on" : "off"}).`,
      });
      return { mode: fast.kind, sampleRate, duration, results };
    }
    if (mode !== "auto") {
      return { mode, sampleRate, duration, results, error: "This doesn't look like an unedited V.34 or V.90 WAV exported by this app, so it can't be decoded. Bell 103 works on any recording." };
    }
  }
  const bell = decodeBell103(samples, sampleRate);
  for (const r of bell) {
    if (!r.present && r.bytes.length === 0) continue;
    const ch = r.channel === "originate" ? "originating modem (1070/1270 Hz)" : "answering modem (2025/2225 Hz)";
    results.push({
      label: `Bell 103, ${ch}`,
      bytes: r.bytes, text: bytesToText(r.bytes),
      notes: `${r.bytes.length} byte${r.bytes.length === 1 ? "" : "s"}, carrier for ${r.carrierSeconds.toFixed(2)} s` +
        (r.framingErrors ? `, ${r.framingErrors} framing error${r.framingErrors === 1 ? "" : "s"}` : "") +
        (r.firstByteAt !== null ? `, data starts at ${r.firstByteAt.toFixed(2)} s` : ", no data (idle carrier only)") + ".",
    });
  }
  return {
    mode: "bell103", sampleRate, duration, results,
    error: results.length ? undefined : "No Bell 103 carrier found in this recording.",
  };
}

globalThis.ModemDecoder = { parseWav, decode, decodeBell103, decodeAppFast, bytesToText };
})();

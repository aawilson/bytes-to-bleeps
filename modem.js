// Bell 103 (300 baud FSK) signal synthesis.
// Pure functions, no DOM or Web Audio, so it runs in browsers and in Node for tests.
// Classic script (no ES modules) so the page works from file:// and any static server.
// Exposes globalThis.Bell103Modem; Node tests import it for that side effect.
(function () {
"use strict";

const BELL103 = {
  baud: 300,
  originate: { mark: 1270, space: 1070 },
  answer: { mark: 2225, space: 2025 },
};

// Parse the user's input into bytes.
//   mode "text": UTF-8 encode the string.
//   mode "hex":  accepts "48 65 6c", "48656c", "0x48,0x65", etc.
function parseInput(str, mode) {
  if (mode === "hex") {
    const cleaned = str.replace(/0x/gi, "").replace(/[\s,;:\-]/g, "");
    const bad = cleaned.match(/[^0-9a-f]/i);
    if (bad) throw new Error(`"${bad[0]}" is not a hex digit.`);
    if (cleaned.length % 2 !== 0) {
      throw new Error("Hex input needs an even number of digits.");
    }
    const out = new Uint8Array(cleaned.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(cleaned.substr(i * 2, 2), 16);
    }
    return out;
  }
  return new TextEncoder().encode(str);
}

// Async 8N1 framing: start bit (0), 8 data bits LSB first, stop bit (1).
function frameBytes(bytes) {
  const bits = [];
  for (const b of bytes) {
    bits.push(0);
    for (let i = 0; i < 8; i++) bits.push((b >> i) & 1);
    bits.push(1);
  }
  return bits;
}

// A tiny phase-continuous FSK oscillator.
class FskOsc {
  constructor(sampleRate, mark, space, amp) {
    this.sr = sampleRate;
    this.mark = mark;
    this.space = space;
    this.amp = amp;
    this.phase = 0;
  }
  // Render `n` samples of the given bit (1 = mark, 0 = space), mixing into out at offset.
  render(out, offset, n, bit, envelope) {
    const inc = (2 * Math.PI * (bit ? this.mark : this.space)) / this.sr;
    for (let i = 0; i < n; i++) {
      const g = envelope ? envelope(offset + i) : 1;
      out[offset + i] += this.amp * g * Math.sin(this.phase);
      this.phase += inc;
      if (this.phase > 2 * Math.PI) this.phase -= 2 * Math.PI;
    }
  }
}

// RBJ biquad, used for the telephone band-limit so the same audio is
// produced for live playback, WAV export, and tests.
function biquad(type, f0, q, sr) {
  const w0 = (2 * Math.PI * f0) / sr;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  let b0, b1, b2;
  if (type === "lowpass") {
    b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2;
  } else {
    b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
  }
  const a0 = 1 + alpha, a1 = -2 * cos, a2 = 1 - alpha;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function applyBiquad(buf, c) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    const y = c.b0 * x + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    buf[i] = y;
  }
}

// 4th-order Butterworth-ish band-pass, roughly 300-3400 Hz.
function telephoneFilter(buf, sr) {
  const qs = [0.5412, 1.3066];
  for (const q of qs) applyBiquad(buf, biquad("highpass", 300, q, sr));
  for (const q of qs) applyBiquad(buf, biquad("lowpass", 3400, q, sr));
}

// Deterministic PRNG so renders are reproducible.
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Render the whole call as heard on an extension phone.
 *
 * Timeline (seconds):
 *   0                 answering modem starts its 2225 Hz mark carrier (the answer tone)
 *   answerToneSec     originating modem replies with its 1270 Hz mark carrier
 *   + leadInSec       both carriers idle at mark, then the sender transmits the data
 *   + data            8N1 frames at 300 baud
 *   + trailSec        idle mark, then both carriers drop
 *
 * opts:
 *   sampleRate   default 48000
 *   sender       "originate" | "answer" (who sends the bytes; the other idles at mark)
 *   handshake    include answer tone and carrier lead-in (default true)
 *   answerToneSec, leadInSec, trailSec
 *   originateLevel, answerLevel  linear amplitudes of each carrier
 *   band         apply 300-3400 Hz telephone band-limit (default true)
 *   noise        line hiss amplitude (default 0.004, 0 for none)
 *
 * Returns { samples: Float32Array, sampleRate, byteTimes: [{start, end}], dataStart, dataEnd,
 *           phases: [{start, end, label}] }.
 */
function renderCall(bytes, opts = {}) {
  const sr = opts.sampleRate ?? 48000;
  const sender = opts.sender ?? "originate";
  const handshake = opts.handshake ?? true;
  const answerToneSec = handshake ? (opts.answerToneSec ?? 1.5) : 0;
  const leadInSec = handshake ? (opts.leadInSec ?? 0.75) : (opts.leadInSec ?? 0.1);
  const trailSec = opts.trailSec ?? 0.4;
  const origAmp = opts.originateLevel ?? 0.3;
  const ansAmp = opts.answerLevel ?? 0.22;
  const band = opts.band ?? true;
  const noise = opts.noise ?? 0.004;

  const bits = frameBytes(bytes);
  const spb = sr / BELL103.baud; // samples per bit (fractional is fine)

  const origStart = Math.round(answerToneSec * sr);
  const dataStart = origStart + Math.round(leadInSec * sr);
  const dataEnd = dataStart + Math.round(bits.length * spb);
  const end = dataEnd + Math.round(trailSec * sr);
  const total = end + Math.round(0.05 * sr); // small tail for the filter to ring out

  const out = new Float32Array(total);
  const ramp = Math.round(0.005 * sr); // 5 ms fade on carrier on/off to avoid clicks
  const env = (s0, s1) => (i) => {
    if (i < s0 || i >= s1) return 0;
    if (i - s0 < ramp) return (i - s0) / ramp;
    if (s1 - i < ramp) return (s1 - i) / ramp;
    return 1;
  };

  const orig = new FskOsc(sr, BELL103.originate.mark, BELL103.originate.space, origAmp);
  const ans = new FskOsc(sr, BELL103.answer.mark, BELL103.answer.space, ansAmp);
  const ansStart = 0;
  const txOsc = sender === "originate" ? orig : ans;
  const idleOsc = sender === "originate" ? ans : orig;
  const txStart = sender === "originate" ? origStart : ansStart;
  const idleStart = sender === "originate" ? ansStart : origStart;

  // Idle carrier: mark the whole time it's up.
  idleOsc.render(out, idleStart, end - idleStart, 1, env(idleStart, end));

  // Transmitting carrier: mark lead-in, data bits, mark trail.
  const txEnv = env(txStart, end);
  txOsc.render(out, txStart, dataStart - txStart, 1, txEnv);
  let pos = dataStart;
  for (let k = 0; k < bits.length; k++) {
    const next = dataStart + Math.round((k + 1) * spb);
    txOsc.render(out, pos, next - pos, bits[k], txEnv);
    pos = next;
  }
  txOsc.render(out, pos, end - pos, 1, txEnv);

  if (noise > 0) {
    const rnd = mulberry32(0x5eed);
    for (let i = 0; i < end; i++) out[i] += noise * (rnd() * 2 - 1);
  }
  if (band) telephoneFilter(out, sr);

  const byteTimes = [];
  for (let j = 0; j < bytes.length; j++) {
    byteTimes.push({
      start: (dataStart + j * 10 * spb) / sr,
      end: (dataStart + (j + 1) * 10 * spb) / sr,
    });
  }
  return {
    samples: out,
    sampleRate: sr,
    byteTimes,
    dataStart: dataStart / sr,
    dataEnd: dataEnd / sr,
    phases: [
      ...(origStart > 0 && sender === "originate" ? [{ start: 0, end: origStart / sr, label: "Answer tone (2225 Hz)" }] : []),
      ...(origStart > 0 && sender === "answer" ? [{ start: 0, end: origStart / sr, label: "Answering modem carrier (2225 Hz)" }] : []),
      { start: origStart / sr, end: dataStart / sr, label: "Both carriers up, idling at mark" },
      { start: dataStart / sr, end: dataEnd / sr, label: `Data from the ${sender === "originate" ? "originating" : "answering"} modem` },
      { start: dataEnd / sr, end: total / sr, label: "Carrier drop" },
    ],
  };
}

// 16-bit mono PCM WAV.
function encodeWav(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), true);
  }
  return buf;
}

globalThis.Bell103Modem = { BELL103, parseInput, frameBytes, telephoneFilter, renderCall, encodeWav, mulberry32 };
})();

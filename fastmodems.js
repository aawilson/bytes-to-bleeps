// V.34 and V.90 call sounds, approximated.
//
// The goal is what you hear on the line, not a modem you could connect with.
// The broad strokes follow the specs: V.8 start-up (ANSam, CM/JM/CJ over V.21 FSK),
// V.34 phase 2 (INFO0/INFO1 over 600 bps DPSK, tones A and B, L1/L2 line probing),
// phase 3/4 training (S, S-bar, PP, TRN) and scrambled QAM data; V.90 adds PCM
// training, digital impairment learning (DIL) and PCM downstream data.
//
// Simplified on purpose (and said so in the UI and README):
//   - V.34 data is 256-QAM at 3200 baud, 1920 Hz carrier (25.6 kbit/s). Real V.34
//     reaches 33.6 kbit/s with shell mapping, trellis coding and precoding.
//   - V.90 data is sign + 64 mu-law magnitudes per 8 kHz sample (56 kbit/s), with no
//     spectral shaping or robbed-bit handling.
//   - Message contents (CM/JM octets, INFO frames, MP) and segment durations are
//     plausible stand-ins, not negotiated values. No V.42/LAPM framing on the data.
//
// Depends on modem.js (globalThis.Bell103Modem) for framing, filtering and the PRNG.
(function () {
"use strict";

const { frameBytes, telephoneFilter, mulberry32 } = globalThis.Bell103Modem;
const TAU = 2 * Math.PI;

const V34 = { baud: 3200, carrier: 1920, bitsPerSymbol: 8 };
const V90 = { pcmRate: 8000, bitsPerSample: 7 };
const V21 = { ch1: { mark: 980, space: 1180 }, ch2: { mark: 1650, space: 1850 }, baud: 300 };

// ---------- bits ----------

function bytesToBits(bytes) {
  const bits = [];
  for (const b of bytes) for (let i = 0; i < 8; i++) bits.push((b >> i) & 1);
  return bits;
}

function bitsToBytes(bits) {
  const out = new Uint8Array(Math.floor(bits.length / 8));
  for (let j = 0; j < out.length; j++) {
    let b = 0;
    for (let i = 0; i < 8; i++) b |= bits[j * 8 + i] << i;
    out[j] = b;
  }
  return out;
}

// V.34 self-synchronizing scramblers: GPC = 1 + x^-18 + x^-23 (caller),
// GPA = 1 + x^-5 + x^-23 (answerer).
const TAP_CALL = 18, TAP_ANSWER = 5;

function scramble(bits, tap) {
  let st = 0;
  return bits.map((b) => {
    const o = b ^ ((st >> (tap - 1)) & 1) ^ ((st >> 22) & 1);
    st = ((st << 1) | o) & 0x7fffff;
    return o;
  });
}

function descramble(bits, tap) {
  let st = 0;
  return bits.map((c) => {
    const o = c ^ ((st >> (tap - 1)) & 1) ^ ((st >> 22) & 1);
    st = ((st << 1) | c) & 0x7fffff;
    return o;
  });
}

// ---------- constellations ----------

// 256-QAM: low nibble -> I level, high nibble -> Q level, levels (2i-15)/15.
function qam256Map(bits) {
  const syms = [];
  for (let k = 0; k + 8 <= bits.length; k += 8) {
    let i = 0, q = 0;
    for (let b = 0; b < 4; b++) { i |= bits[k + b] << b; q |= bits[k + 4 + b] << b; }
    syms.push([(2 * i - 15) / 15, (2 * q - 15) / 15]);
  }
  return syms;
}

function qam256Demap(syms) {
  const bits = [];
  for (const [I, Q] of syms) {
    const i = Math.max(0, Math.min(15, Math.round((I * 15 + 15) / 2)));
    const q = Math.max(0, Math.min(15, Math.round((Q * 15 + 15) / 2)));
    for (let b = 0; b < 4; b++) bits.push((i >> b) & 1);
    for (let b = 0; b < 4; b++) bits.push((q >> b) & 1);
  }
  return bits;
}

function qpskMap(bits) {
  const r = Math.SQRT1_2, syms = [];
  for (let k = 0; k + 2 <= bits.length; k += 2) syms.push([bits[k] ? r : -r, bits[k + 1] ? r : -r]);
  return syms;
}

// mu-law magnitudes (16-bit scale) for codes 0..127.
const MULAW = Array.from({ length: 128 }, (_, c) => ((((c & 15) << 3) + 0x84) << (c >> 4)) - 0x84);
// V.90 stand-in constellation: 64 magnitudes from mu-law segments 3..6, plus a sign.
const PCM_POINTS = MULAW.slice(48, 112).map((m) => m / 32768);

function pcmMap(bits) {
  const out = [];
  for (let k = 0; k + 7 <= bits.length; k += 7) {
    let idx = 0;
    for (let b = 0; b < 6; b++) idx |= bits[k + 1 + b] << b;
    out.push((bits[k] ? 1 : -1) * PCM_POINTS[idx]);
  }
  return out;
}

function nearestPcmPoint(mag) {
  let best = 0;
  for (let i = 1; i < PCM_POINTS.length; i++) if (Math.abs(PCM_POINTS[i] - mag) < Math.abs(PCM_POINTS[best] - mag)) best = i;
  return best;
}

function pcmDemap(levels) {
  const bits = [];
  for (const v of levels) {
    const idx = nearestPcmPoint(Math.abs(v));
    bits.push(v >= 0 ? 1 : 0);
    for (let b = 0; b < 6; b++) bits.push((idx >> b) & 1);
  }
  return bits;
}

// ---------- pulse shapes (shared with the decoder) ----------

const QAM_SHAPE = { alpha: 0.25, span: 6 };
const PCM_SPAN = 8;

function raisedCosine(x, alpha) {
  if (Math.abs(x) < 1e-9) return 1;
  const d = 1 - (2 * alpha * x) ** 2;
  const sinc = Math.sin(Math.PI * x) / (Math.PI * x);
  return Math.abs(d) < 1e-9 ? (Math.PI / 4) * sinc : (sinc * Math.cos(Math.PI * alpha * x)) / d;
}

// Sample range [n0, n1) touched by QAM symbol k of a stream starting at sample s0.
function qamPulseRange(sr, s0, k, baud = V34.baud) {
  const T = 1 / baud, tc = (k + 0.5) * T, span = QAM_SHAPE.span;
  return [s0 + Math.floor((tc - span * T) * sr), s0 + Math.ceil((tc + span * T) * sr)];
}

// Add symbol k (in-phase a, quadrature b) of a QAM stream starting at sample s0.
// `out` may be a window: pass offset = the absolute sample index of out[0].
function addQamPulse(out, sr, s0, k, a, b, { baud = V34.baud, fc = V34.carrier } = {}, offset = 0) {
  const T = 1 / baud, tc = (k + 0.5) * T;
  const [r0, r1] = qamPulseRange(sr, s0, k, baud);
  const n0 = Math.max(offset, r0), n1 = Math.min(offset + out.length, r1);
  for (let n = n0; n < n1; n++) {
    const t = (n - s0) / sr;
    const p = raisedCosine((t - tc) / T, QAM_SHAPE.alpha);
    const w = TAU * fc * t;
    out[n - offset] += p * (a * Math.cos(w) - b * Math.sin(w));
  }
}

function pcmPulseRange(sr, s0, k) {
  const r = V90.pcmRate;
  return [s0 + Math.floor(((k - PCM_SPAN) * sr) / r), s0 + Math.ceil(((k + PCM_SPAN) * sr) / r)];
}

// Windowed-sinc interpolation of one 8 kHz sample; passes exactly through each sample.
function addPcmPulse(out, sr, s0, k, v, offset = 0) {
  const r = V90.pcmRate;
  const [r0, r1] = pcmPulseRange(sr, s0, k);
  const n0 = Math.max(offset, r0), n1 = Math.min(offset + out.length, r1);
  for (let n = n0; n < n1; n++) {
    const x = ((n - s0) * r) / sr - k;
    if (Math.abs(x) >= PCM_SPAN) continue;
    const sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    out[n - offset] += v * sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / PCM_SPAN));
  }
}

// ---------- signal generators (all mix into one buffer) ----------

class Line {
  constructor(seconds, sr) {
    this.sr = sr;
    this.out = new Float32Array(Math.ceil(seconds * sr));
  }
  idx(t) { return Math.round(t * this.sr); }
  // Linear 5 ms fade in/out so segments don't click.
  static env(n, s, e, ramp) { return Math.min(1, (n - s) / ramp, (e - n) / ramp); }

  tone(t0, dur, freq, amp, { am = 0, amHz = 0, reverseEvery = 0 } = {}) {
    const s = this.idx(t0), e = Math.min(this.idx(t0 + dur), this.out.length), ramp = this.sr * 0.005;
    for (let n = s; n < e; n++) {
      const t = (n - s) / this.sr;
      const flip = reverseEvery ? Math.floor(t / reverseEvery) % 2 : 0;
      const a = amp * (1 + am * Math.sin(TAU * amHz * t)) * Line.env(n, s, e, ramp);
      this.out[n] += a * Math.sin(TAU * freq * t + flip * Math.PI);
    }
    return t0 + dur;
  }

  // Phase-continuous binary FSK. Returns end time.
  fsk(t0, bits, baud, mark, space, amp) {
    const s = this.idx(t0), spb = this.sr / baud, ramp = this.sr * 0.005;
    const e = Math.min(s + Math.round(bits.length * spb), this.out.length);
    let ph = 0;
    for (let n = s; n < e; n++) {
      const bit = bits[Math.min(bits.length - 1, Math.floor((n - s) / spb))];
      this.out[n] += amp * Line.env(n, s, e, ramp) * Math.sin(ph);
      ph += (TAU * (bit ? mark : space)) / this.sr;
    }
    return e / this.sr;
  }

  // Differential BPSK: a 1 bit flips the carrier phase by 180 degrees, with a short
  // amplitude dip at each flip so it sounds like a filtered modem, not a click track.
  dpsk(t0, bits, baud, fc, amp) {
    const s = this.idx(t0), spb = this.sr / baud, ramp = this.sr * 0.005;
    const e = Math.min(s + Math.round(bits.length * spb), this.out.length);
    const flips = [0];
    for (const b of bits) flips.push(flips[flips.length - 1] ^ b);
    const dip = spb * 0.2;
    for (let n = s; n < e; n++) {
      const x = (n - s) / spb, k = Math.floor(x), f = (x - k) * spb;
      const changing = bits[k] === 1;
      const g = changing && f < dip ? 0.5 - 0.5 * Math.cos((Math.PI * f) / dip) : 1;
      const t = (n - s) / this.sr;
      this.out[n] += amp * g * Line.env(n, s, e, ramp) * Math.sin(TAU * fc * t + flips[k + 1] * Math.PI);
    }
    return e / this.sr;
  }

  // V.34 L1/L2 line probing: tones every 150 Hz from 150 to 3750 Hz, some omitted.
  // Schroeder phases keep the crest factor down.
  probe(t0, dur, amp) {
    const omit = new Set([900, 1200, 1800, 2400]);
    const freqs = [];
    for (let f = 150; f <= 3750; f += 150) if (!omit.has(f)) freqs.push(f);
    const N = freqs.length, a = amp / Math.sqrt(N / 2);
    const s = this.idx(t0), e = Math.min(this.idx(t0 + dur), this.out.length), ramp = this.sr * 0.005;
    for (let n = s; n < e; n++) {
      const t = (n - s) / this.sr;
      let v = 0;
      for (let k = 0; k < N; k++) v += Math.sin(TAU * freqs[k] * t + (Math.PI * k * k) / N);
      this.out[n] += a * Line.env(n, s, e, ramp) * v;
    }
    return t0 + dur;
  }

  // Passband QAM with raised-cosine pulses. syms: [[I, Q], ...]. Returns end time.
  qam(t0, syms, amp, opts = {}) {
    const s0 = this.idx(t0);
    for (let k = 0; k < syms.length; k++) {
      const [I, Q] = syms[k];
      addQamPulse(this.out, this.sr, s0, k, amp * I, amp * Q, opts);
    }
    return t0 + syms.length / (opts.baud ?? V34.baud);
  }

  // PCM samples at 8 kHz, as a digital line card's codec would put them on the loop.
  pcm(t0, levels, amp) {
    const s0 = this.idx(t0);
    for (let k = 0; k < levels.length; k++) {
      if (levels[k] !== 0) addPcmPulse(this.out, this.sr, s0, k, amp * levels[k]);
    }
    return t0 + levels.length / V90.pcmRate;
  }
}

// Levels as heard on the caller's extension: our own modem is louder.
const LEVELS = { CALL: 0.22, ANS: 0.16, PCM: 0.16 * 1.6 };
const TRAIL_SEC = 0.6, HANGUP_TAIL = 0.1;

// ---------- canned sequences ----------

function randomBits(n, seed) {
  const rnd = mulberry32(seed);
  return Array.from({ length: n }, () => (rnd() < 0.5 ? 0 : 1));
}

const ones = (n) => new Array(n).fill(1);
const symsFor = (sec, baud = V34.baud) => Math.round(sec * baud);

// S: alternating points rotating by 90 degrees (a tone at carrier + baud/4).
// S-bar: the same, shifted by 180 degrees.
function sSeq(n, bar) {
  const r = Math.SQRT1_2;
  return Array.from({ length: n }, (_, k) => {
    const ph = (Math.PI / 2) * k + (bar ? Math.PI : 0) + Math.PI / 4;
    return [r * Math.cos(ph), r * Math.sin(ph)];
  });
}

// PP: a periodic 48-symbol QPSK sequence, repeated (used for equalizer training).
function ppSeq(n) {
  const base = qpskMap(randomBits(96, 0x4950));
  return Array.from({ length: n }, (_, k) => base[k % base.length]);
}

const trnSeq = (n, tap, seed) => qpskMap(scramble(randomBits(2 * n, seed).map(() => 1), tap));

// V.8 messages as V.21 async octets. Values are representative, not a real negotiation.
const V8_PREAMBLE = ones(10);
const cmBits = (v90) => [...V8_PREAMBLE, ...frameBytes([0xe0, 0xc1, 0x85, v90 ? 0x94 : 0x90, 0x4a])];
const jmBits = (v90) => [...V8_PREAMBLE, ...frameBytes([0xe0, 0xc1, 0x85, v90 ? 0x94 : 0x90, 0x4a])];
const cjBits = () => frameBytes([0, 0, 0]);

function repeatBits(unit, minSeconds, baud) {
  const bits = [];
  while (bits.length / baud < minSeconds) bits.push(...unit);
  return bits;
}

// ---------- call renderers ----------

/**
 * opts: sampleRate, sender ("originate" | "answer"; ignored for V.90, where the data
 * comes downstream from the digital side), handshake, band, noise, trailSec.
 * Returns the same shape as Bell103Modem.renderCall, including phases.
 */
function renderFastCall(kind, bytes, opts = {}) {
  const sr = opts.sampleRate ?? 48000;
  const handshake = opts.handshake ?? true;
  const band = opts.band ?? true;
  const noise = opts.noise ?? 0.004;
  const trailSec = opts.trailSec ?? TRAIL_SEC;
  // For the decoder: omitSender leaves out the data-carrying stream; planOnly
  // returns just the timeline without synthesizing anything.
  const omitSender = opts.omitSender ?? false;
  const upstream = opts.upstream ?? true; // the other direction's idle signal during data
  const v90 = kind === "v90";
  const sender = v90 ? "answer" : (opts.sender ?? "originate");

  // Levels as heard on the caller's extension: our own modem is louder.
  const { CALL, ANS, PCM } = LEVELS;

  // Data duration.
  const dataBits = bytesToBits(bytes);
  const dataSec = v90
    ? Math.ceil(dataBits.length / V90.bitsPerSample) / V90.pcmRate
    : Math.ceil(dataBits.length / V34.bitsPerSymbol) / V34.baud;

  const phases = [];
  const plan = []; // closures run once the buffer is sized
  let t = 0.25;

  if (handshake) {
    // V.8: answerer sends ANSam; caller answers with CM; answerer replies JM; caller sends CJ.
    const ansamStart = t, cmStart = t + 1.0;
    const cm = repeatBits(cmBits(v90), 0.45, V21.baud);
    const cmEnd = cmStart + cm.length / V21.baud;
    const jmStart = cmStart + 0.3;
    const jm = repeatBits(jmBits(v90), cmEnd - jmStart + 0.1, V21.baud);
    const cjEnd = cmEnd + cjBits().length / V21.baud;
    const jmEnd = jmStart + jm.length / V21.baud;
    plan.push((L) => {
      L.tone(ansamStart, jmStart - ansamStart, 2100, ANS, { am: 0.2, amHz: 15, reverseEvery: 0.45 });
      L.fsk(cmStart, cm, V21.baud, V21.ch1.mark, V21.ch1.space, CALL);
      L.fsk(cmEnd, cjBits(), V21.baud, V21.ch1.mark, V21.ch1.space, CALL);
      L.fsk(jmStart, jm, V21.baud, V21.ch2.mark, V21.ch2.space, ANS);
    });
    phases.push({ start: ansamStart, end: cmStart, label: "V.8: answer tone, ANSam 2100 Hz with phase reversals" });
    phases.push({ start: cmStart, end: jmStart, label: "V.8: caller sends CM (V.21 FSK)" });
    phases.push({ start: jmStart, end: Math.max(cjEnd, jmEnd), label: "V.8: answerer sends JM, caller confirms with CJ" });
    t = Math.max(cjEnd, jmEnd) + 0.075;

    // Phase 2: INFO0 exchange, tones A/B, line probing, INFO1.
    const p2 = t;
    const info0 = 45 / 600;
    plan.push((L) => {
      L.dpsk(p2, randomBits(45, 0x1c0), 600, 1200, CALL);
      L.dpsk(p2, randomBits(49, 0x1a0), 600, 2400, ANS);
      L.tone(p2 + info0 + 0.01, 0.95, 1200, CALL, { reverseEvery: 0.3 });      // tone B
      L.tone(p2 + info0 + 0.01, 0.37, 2400, ANS, { reverseEvery: 0.2 });       // tone A
      L.probe(p2 + 0.45, 0.16, CALL);                                         // caller L1
      L.probe(p2 + 0.61, 0.5, CALL * 0.8);                                     // caller L2
      L.tone(p2 + 1.12, 0.1, 2400, ANS);                                       // tone A again
      L.probe(p2 + 1.24, 0.16, ANS);                                          // answerer L1
      L.probe(p2 + 1.40, 0.5, ANS * 0.8);                                      // answerer L2
      L.dpsk(p2 + 1.94, randomBits(109, 0x1c1), 600, 1200, CALL);              // INFO1c
      L.dpsk(p2 + 1.94, randomBits(70, 0x1a1), 600, 2400, ANS);                // INFO1a
    });
    phases.push({ start: p2, end: p2 + 0.45, label: "Phase 2: INFO0 exchange and tones A (2400 Hz) / B (1200 Hz)" });
    phases.push({ start: p2 + 0.45, end: p2 + 1.12, label: "Phase 2: caller line probing (L1, L2)" });
    phases.push({ start: p2 + 1.12, end: p2 + 1.94, label: "Phase 2: answerer line probing (L1, L2)" });
    phases.push({ start: p2 + 1.94, end: p2 + 2.13, label: "Phase 2: INFO1 exchange" });
    t = p2 + 2.2;

    // Phase 3: equalizer and echo canceller training.
    const p3 = t;
    if (v90) {
      // Digital (answer) side: Sd, S-bar-d, TRN1d, then digital impairment learning.
      const rnd = mulberry32(0xd11);
      const sd = Array.from({ length: 320 }, (_, k) => (k % 2 ? -1 : 1) * PCM_POINTS[40]);
      const sdb = Array.from({ length: 64 }, (_, k) => (k % 2 ? 1 : -1) * PCM_POINTS[40]);
      const trn1d = Array.from({ length: 2400 }, () => (rnd() < 0.5 ? -1 : 1) * PCM_POINTS[30]);
      const dil = [];
      const periods = [6, 8, 10, 12, 16, 5, 9, 7, 20, 11, 4, 14];
      periods.forEach((L, seg) => {
        const pattern = Array.from({ length: L }, (_, i) =>
          (i % 2 ? -1 : 1) * PCM_POINTS[Math.min(63, 8 + seg * 4 + ((i * 7) % 12))]);
        for (let i = 0; i < 0.075 * V90.pcmRate; i++) dil.push(pattern[i % L]);
      });
      const pcmTrain = [...sd, ...sdb, ...trn1d];
      const dilStart = p3 + pcmTrain.length / V90.pcmRate;
      const dilEnd = dilStart + dil.length / V90.pcmRate;
      plan.push((L) => {
        L.pcm(p3, pcmTrain, PCM);
        L.pcm(dilStart, dil, PCM);
        const a = dilEnd + 0.05;
        L.qam(a, [...sSeq(128, false), ...sSeq(16, true), ...ppSeq(288), ...trnSeq(symsFor(0.4), TAP_CALL, 3)], CALL);
      });
      phases.push({ start: p3, end: dilStart, label: "Phase 3: digital modem trains (Sd, TRN1d, PCM)" });
      phases.push({ start: dilStart, end: dilEnd, label: "Phase 3: digital impairment learning (DIL)" });
      const analogEnd = dilEnd + 0.05 + (128 + 16 + 288 + symsFor(0.4)) / V34.baud;
      phases.push({ start: dilEnd, end: analogEnd, label: "Phase 3: analog modem trains (S, PP, TRN)" });
      t = analogEnd + 0.05;
    } else {
      const train = (tap, seed) => [...sSeq(128, false), ...sSeq(16, true), ...ppSeq(288), ...trnSeq(symsFor(0.5), tap, seed)];
      const len = (128 + 16 + 288 + symsFor(0.5)) / V34.baud;
      plan.push((L) => {
        L.qam(p3, train(TAP_ANSWER, 1), ANS);
        L.qam(p3 + len + 0.04, train(TAP_CALL, 2), CALL);
      });
      phases.push({ start: p3, end: p3 + len, label: "Phase 3: answerer trains (S, S-bar, PP, TRN)" });
      phases.push({ start: p3 + len + 0.04, end: p3 + 2 * len + 0.04, label: "Phase 3: caller trains (S, S-bar, PP, TRN)" });
      t = p3 + 2 * len + 0.08;
    }

    // Phase 4: final training and MP (modulation parameter) exchange, both directions.
    const p4 = t, p4len = 0.3;
    plan.push((L) => {
      L.qam(p4, trnSeq(symsFor(p4len), TAP_CALL, 4), CALL);
      if (v90) {
        const rnd = mulberry32(0x7d2);
        L.pcm(p4, Array.from({ length: p4len * V90.pcmRate }, () => (rnd() < 0.5 ? -1 : 1) * PCM_POINTS[36]), PCM);
      } else {
        L.qam(p4, trnSeq(symsFor(p4len), TAP_ANSWER, 5), ANS);
      }
    });
    phases.push({ start: p4, end: p4 + p4len, label: "Phase 4: final training and MP exchange" });
    t = p4 + p4len;
  } else {
    t = 0.1;
  }

  // Data.
  const dataStart = t, dataEnd = dataStart + dataSec, end = dataEnd + trailSec;
  if (opts.planOnly) return { dataStart, dataEnd, end, sampleRate: sr };
  const senderAmp = sender === "originate" ? CALL : ANS;
  const senderTap = sender === "originate" ? TAP_CALL : TAP_ANSWER;
  const otherTap = sender === "originate" ? TAP_ANSWER : TAP_CALL;
  const otherAmp = sender === "originate" ? ANS : CALL;
  plan.push((L) => {
    if (v90) {
      // Downstream PCM carrying the bytes, then scrambled ones while idle.
      const trailBits = Math.round(trailSec * V90.pcmRate) * V90.bitsPerSample;
      const bits = scramble([...dataBits, ...ones(trailBits)], TAP_ANSWER);
      if (!omitSender) L.pcm(dataStart, pcmMap(bits), PCM);
      if (upstream) L.qam(dataStart, trnSeq(symsFor(end - dataStart), TAP_CALL, 6), CALL);
    } else {
      const trailBits = symsFor(trailSec) * V34.bitsPerSymbol;
      const bits = scramble([...dataBits, ...ones(trailBits)], senderTap);
      if (!omitSender) L.qam(dataStart, qam256Map(bits), senderAmp);
      if (upstream) L.qam(dataStart, qam256Map(scramble(ones(symsFor(end - dataStart) * 8), otherTap)), otherAmp);
    }
  });
  const who = v90 ? "the digital (ISP) modem, PCM downstream" : `the ${sender === "originate" ? "calling" : "answering"} modem`;
  phases.push({ start: dataStart, end: dataEnd, label: `Data from ${who}` });
  phases.push({ start: dataEnd, end, label: "Idle: scrambled ones in both directions" });

  const L = new Line(end + HANGUP_TAIL, sr);
  for (const step of plan) step(L);
  const out = L.out;
  // Fade everything out at hang-up.
  const e0 = Math.round(end * sr), fade = Math.round(0.01 * sr);
  for (let n = e0 - fade; n < out.length; n++) out[n] *= Math.max(0, (e0 - n) / fade);

  if (noise > 0) {
    const rnd = mulberry32(0x5eed);
    for (let i = 0; i < e0; i++) out[i] += noise * (rnd() * 2 - 1);
  }
  if (band) telephoneFilter(out, sr);

  const perByte = v90 ? 8 / (V90.pcmRate * V90.bitsPerSample) : 8 / (V34.baud * V34.bitsPerSymbol);
  const byteTimes = Array.from(bytes, (_, j) => ({ start: dataStart + j * perByte, end: dataStart + (j + 1) * perByte }));
  return { samples: out, sampleRate: sr, byteTimes, dataStart, dataEnd, phases };
}

globalThis.FastModems = {
  V34, V90, V21,
  renderV34Call: (bytes, opts) => renderFastCall("v34", bytes, opts),
  renderV90Call: (bytes, opts) => renderFastCall("v90", bytes, opts),
  // Exposed for tests.
  LEVELS, TRAIL_SEC, HANGUP_TAIL,
  pulses: { addQamPulse, qamPulseRange, addPcmPulse, pcmPulseRange },
  internals: { scramble, descramble, TAP_CALL, TAP_ANSWER, qam256Map, qam256Demap, pcmMap, pcmDemap, nearestPcmPoint, bytesToBits, bitsToBytes, PCM_POINTS },
};
})();

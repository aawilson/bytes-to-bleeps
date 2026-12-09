import { test } from "node:test";
import assert from "node:assert/strict";
import "../modem.js";
import "../fastmodems.js";

const { parseInput } = globalThis.Bell103Modem;
const { renderV34Call, renderV90Call, V34, V90, internals: I } = globalThis.FastModems;

function goertzelPower(x, start, n, freq, sr) {
  const c = 2 * Math.cos((2 * Math.PI * freq) / sr);
  let s1 = 0, s2 = 0;
  for (let i = 0; i < n; i++) { const s = x[start + i] + c * s1 - s2; s2 = s1; s1 = s; }
  return s1 * s1 + s2 * s2 - c * s1 * s2;
}

const msg = parseInput("V.34 and V.90 \u{1F4DF} 0123456789", "text");

test("scramblers round trip and whiten a run of ones", () => {
  for (const tap of [I.TAP_CALL, I.TAP_ANSWER]) {
    const bits = I.bytesToBits(msg);
    assert.deepEqual(I.descramble(I.scramble(bits, tap), tap), bits);
    const s = I.scramble(new Array(4000).fill(1), tap);
    const ones = s.reduce((a, b) => a + b, 0);
    assert.ok(ones > 1700 && ones < 2300, `ones ${ones}`);
  }
});

test("256-QAM and PCM mappings round trip", () => {
  const bits = I.bytesToBits(msg);
  assert.deepEqual(I.bitsToBytes(I.qam256Demap(I.qam256Map(bits))), msg);
  const pad = [...bits, ...new Array((7 - (bits.length % 7)) % 7).fill(0)];
  assert.deepEqual(I.pcmDemap(I.pcmMap(pad)), pad);
});

test("V.90 bytes are recoverable from the PCM audio", () => {
  const sr = 48000;
  const r = renderV90Call(msg, { sampleRate: sr, handshake: false, band: false, noise: 0, upstream: false });
  const s0 = Math.round(r.dataStart * sr), step = sr / V90.pcmRate;
  const nSamples = Math.ceil((msg.length * 8) / 7);
  const levels = Array.from({ length: nSamples }, (_, k) => r.samples[s0 + k * step] / globalThis.FastModems.LEVELS.PCM);
  const bits = I.descramble(I.pcmDemap(levels), I.TAP_ANSWER);
  assert.deepEqual(I.bitsToBytes(bits.slice(0, msg.length * 8)), msg);
});

test("V.34 data rate and byte timing", () => {
  const r = renderV34Call(new Uint8Array(3200), { handshake: false });
  assert.ok(Math.abs(r.dataEnd - r.dataStart - 1.0) < 1e-9);
  assert.equal(r.byteTimes.length, 3200);
});

for (const [name, render] of [["V.34", renderV34Call], ["V.90", renderV90Call]]) {
  test(`${name} call: handshake tones, sane levels, ordered phases`, () => {
    const r = render(msg, { band: false, noise: 0 });
    const sr = r.sampleRate, n = 2400;
    // ANSam at 2100 Hz dominates the first second.
    const a = Math.round(0.6 * sr);
    assert.ok(goertzelPower(r.samples, a, n, 2100, sr) > 50 * goertzelPower(r.samples, a, n, 1500, sr));
    // CM is on V.21 channel 1 shortly after.
    const cm = Math.round(1.35 * sr);
    const ch1 = goertzelPower(r.samples, cm, n, 980, sr) + goertzelPower(r.samples, cm, n, 1180, sr);
    assert.ok(ch1 > 10 * goertzelPower(r.samples, cm, n, 3000, sr));
    // Phases are contiguous-ish and in order; data comes after several seconds of handshake.
    for (let i = 1; i < r.phases.length; i++) assert.ok(r.phases[i].start >= r.phases[i - 1].start);
    assert.ok(r.dataStart > 5, `data starts at ${r.dataStart}`);
    let peak = 0;
    for (const s of render(msg).samples) peak = Math.max(peak, Math.abs(s));
    assert.ok(peak < 1, `peak ${peak}`);
  });
}

test("V.34 data hiss sits in the voice band", () => {
  const r = renderV34Call(new Uint8Array(4000), { handshake: false, band: false, noise: 0 });
  const sr = r.sampleRate, s = Math.round((r.dataStart + 0.2) * sr), n = 4800;
  const inBand = goertzelPower(r.samples, s, n, V34.carrier, sr);
  assert.ok(inBand > 100 * goertzelPower(r.samples, s, n, 5000, sr));
});

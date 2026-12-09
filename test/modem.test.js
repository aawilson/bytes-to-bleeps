// Run with: node --test
// Decodes the rendered audio with a simple Goertzel FSK demodulator to prove
// the bytes really are in the signal, with the other carrier present and the
// telephone filter and noise applied.
import { test } from "node:test";
import assert from "node:assert/strict";
import "../modem.js";
const { BELL103, parseInput, frameBytes, renderCall, encodeWav } = globalThis.Bell103Modem;

function goertzelPower(x, start, n, freq, sr) {
  const k = (2 * Math.PI * freq) / sr;
  const c = 2 * Math.cos(k);
  let s1 = 0, s2 = 0;
  for (let i = 0; i < n; i++) {
    const s = x[start + i] + c * s1 - s2;
    s2 = s1; s1 = s;
  }
  return s1 * s1 + s2 * s2 - c * s1 * s2;
}

function demodulate(r, sender, nBytes) {
  const { samples, sampleRate: sr, dataStart } = r;
  const tones = BELL103[sender];
  const spb = sr / BELL103.baud;
  const win = Math.round(spb * 0.9);
  const bits = [];
  for (let k = 0; k < nBytes * 10; k++) {
    const center = Math.round(dataStart * sr + (k + 0.5) * spb);
    const s = center - Math.round(win / 2);
    const m = goertzelPower(samples, s, win, tones.mark, sr);
    const sp = goertzelPower(samples, s, win, tones.space, sr);
    bits.push(m > sp ? 1 : 0);
  }
  const out = [];
  for (let j = 0; j < nBytes; j++) {
    const f = bits.slice(j * 10, j * 10 + 10);
    assert.equal(f[0], 0, `start bit of byte ${j}`);
    assert.equal(f[9], 1, `stop bit of byte ${j}`);
    let b = 0;
    for (let i = 0; i < 8; i++) b |= f[1 + i] << i;
    out.push(b);
  }
  return Uint8Array.from(out);
}

test("parseInput text and hex", () => {
  assert.deepEqual([...parseInput("Hi", "text")], [0x48, 0x69]);
  assert.deepEqual([...parseInput("0x48, 0x69 ff", "hex")], [0x48, 0x69, 0xff]);
  assert.deepEqual([...parseInput("4869", "hex")], [0x48, 0x69]);
  assert.deepEqual([...parseInput("de:ad-be ef", "hex")], [0xde, 0xad, 0xbe, 0xef]);
  assert.throws(() => parseInput("486", "hex"));
  assert.throws(() => parseInput("Hello", "hex"));
});

test("8N1 framing is start, LSB first, stop", () => {
  assert.deepEqual(frameBytes([0x41]), [0, 1, 0, 0, 0, 0, 0, 1, 0, 1]);
});

for (const sender of ["originate", "answer"]) {
  test(`round trip through audio, ${sender} sending`, () => {
    const bytes = parseInput("Hello, world! \u{1F4DE}", "text");
    const r = renderCall(bytes, { sender });
    assert.deepEqual([...demodulate(r, sender, bytes.length)], [...bytes]);
  });
}

test("timing: 300 baud, 10 bits per byte", () => {
  const r = renderCall(new Uint8Array(30), { handshake: false });
  assert.ok(Math.abs(r.dataEnd - r.dataStart - 1.0) < 1e-3);
  assert.equal(r.byteTimes.length, 30);
});

test("handshake adds answer tone before the originate carrier", () => {
  const r = renderCall(new Uint8Array([0x55]), { band: false, noise: 0 });
  const sr = r.sampleRate;
  const n = 960;
  const early = Math.round(0.5 * sr);
  assert.ok(goertzelPower(r.samples, early, n, 2225, sr) > 100 * goertzelPower(r.samples, early, n, 1270, sr));
  const later = Math.round(2.0 * sr);
  assert.ok(goertzelPower(r.samples, later, n, 1270, sr) > 1);
});

test("output stays within [-1, 1] and WAV header is sane", () => {
  const r = renderCall(parseInput("ff".repeat(50), "hex"));
  let peak = 0;
  for (const s of r.samples) peak = Math.max(peak, Math.abs(s));
  assert.ok(peak < 1, `peak ${peak}`);
  const wav = new DataView(encodeWav(r.samples, r.sampleRate));
  assert.equal(wav.getUint32(24, true), r.sampleRate);
  assert.equal(wav.byteLength, 44 + r.samples.length * 2);
});

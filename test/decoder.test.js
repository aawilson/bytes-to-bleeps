import { test } from "node:test";
import assert from "node:assert/strict";
import "../modem.js";
import "../fastmodems.js";
import "../decoder.js";

const { parseInput, renderCall, encodeWav, mulberry32 } = globalThis.Bell103Modem;
const { renderV34Call, renderV90Call } = globalThis.FastModems;
const { parseWav, decode, decodeBell103 } = globalThis.ModemDecoder;

const msg = parseInput("Decode me! é\u{1F4DE} 0123456789", "text");

// Round trip through a 16-bit WAV, as the Download button produces.
function viaWav(r) {
  return parseWav(encodeWav(r.samples, r.sampleRate));
}

test("parseWav reads 16-bit mono, 24-bit stereo and 32-bit float", () => {
  const src = Float32Array.from({ length: 100 }, (_, i) => Math.sin(i / 5) * 0.5);
  const a = parseWav(encodeWav(src, 8000));
  assert.equal(a.sampleRate, 8000);
  assert.ok(Math.abs(a.samples[10] - src[10]) < 1e-4);

  const mk = (fmtCode, bits, channels, write) => {
    const bps = bits / 8, n = src.length, buf = new ArrayBuffer(44 + n * channels * bps), v = new DataView(buf);
    const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    str(0, "RIFF"); v.setUint32(4, 36 + n * channels * bps, true); str(8, "WAVE"); str(12, "fmt ");
    v.setUint32(16, 16, true); v.setUint16(20, fmtCode, true); v.setUint16(22, channels, true);
    v.setUint32(24, 22050, true); v.setUint32(28, 22050 * channels * bps, true);
    v.setUint16(32, channels * bps, true); v.setUint16(34, bits, true); str(36, "data"); v.setUint32(40, n * channels * bps, true);
    for (let i = 0; i < n; i++) for (let c = 0; c < channels; c++) write(v, 44 + (i * channels + c) * bps, src[i]);
    return buf;
  };
  const b = parseWav(mk(1, 24, 2, (v, o, s) => {
    const x = Math.round(s * 8388607) & 0xffffff;
    v.setUint8(o, x & 255); v.setUint8(o + 1, (x >> 8) & 255); v.setUint8(o + 2, (x >> 16) & 255);
  }));
  assert.equal(b.sampleRate, 22050);
  assert.ok(Math.abs(b.samples[10] - src[10]) < 1e-5);
  const c = parseWav(mk(3, 32, 1, (v, o, s) => v.setFloat32(o, s, true)));
  assert.ok(Math.abs(c.samples[10] - src[10]) < 1e-7);
  assert.throws(() => parseWav(new ArrayBuffer(20)));
});

for (const sender of ["originate", "answer"]) {
  test(`Bell 103 from this app, ${sender} sending, auto mode`, () => {
    const { samples, sampleRate } = viaWav(renderCall(msg, { sender, sampleRate: 44100 }));
    const out = decode(samples, sampleRate, "auto");
    assert.equal(out.mode, "bell103");
    const withData = out.results.filter((r) => r.bytes.length);
    assert.equal(withData.length, 1);
    assert.ok(withData[0].label.includes(sender === "originate" ? "originating" : "answering"));
    assert.deepEqual([...withData[0].bytes], [...msg]);
  });
}

test("Bell 103 survives 8 kHz, low level, noise and a 1.5% clock error", () => {
  const r = renderCall(msg, { sampleRate: 8000 });
  const rnd = mulberry32(7);
  // Resample by 1.015 (the sender's clock is fast) with linear interpolation.
  const n = Math.floor(r.samples.length / 1.015);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i * 1.015, k = Math.floor(t), f = t - k;
    x[i] = 0.3 * ((1 - f) * r.samples[k] + f * (r.samples[k + 1] ?? 0)) + 0.02 * (rnd() * 2 - 1);
  }
  const res = decodeBell103(x, 8000);
  const orig = res.find((c) => c.channel === "originate");
  assert.deepEqual([...orig.bytes], [...msg]);
  assert.equal(res.find((c) => c.channel === "answer").bytes.length, 0);
});

const fastCases = [
  ["V.34 caller, full call", renderV34Call, { sender: "originate" }, "v34"],
  ["V.34 answerer, full call", renderV34Call, { sender: "answer" }, "v34"],
  ["V.34, no handshake, no band-limit, no hiss", renderV34Call, { handshake: false, band: false, noise: 0 }, "v34"],
  ["V.90, full call, band-limit off", renderV90Call, { band: false }, "v90"],
  ["V.90, no handshake, band-limit off", renderV90Call, { handshake: false, band: false }, "v90"],
];
for (const [name, render, opts, kind] of fastCases) {
  test(`${name}: decodes from the exported WAV`, () => {
    const { samples, sampleRate } = viaWav(render(msg, { sampleRate: 44100, ...opts }));
    const out = decode(samples, sampleRate, "auto");
    assert.equal(out.mode, kind, out.error);
    assert.equal(out.results.length, 1);
    assert.deepEqual([...out.results[0].bytes], [...msg]);
  });
}

test("V.34 decoding handles a level change and 48 kHz", () => {
  const r = renderV34Call(msg, { sampleRate: 48000 });
  const x = r.samples.map((s) => s * 0.5);
  const out = decode(x, 48000, "v34");
  assert.deepEqual([...out.results[0].bytes], [...msg]);
});

test("band-limited V.90 explains why it can't be decoded", () => {
  const long = parseInput("x".repeat(150), "text");
  const { samples, sampleRate } = viaWav(renderV90Call(long, { sampleRate: 44100 }));
  const out = decode(samples, sampleRate, "auto");
  assert.equal(out.mode, "v90");
  assert.equal(out.results.length, 0);
  assert.match(out.error, /band-limit off/);
});

test("asking for V.90 on a Bell 103 file explains why it can't", () => {
  const r = renderCall(msg, { sampleRate: 22050 });
  const out = decode(r.samples, 22050, "v90");
  assert.equal(out.results.length, 0);
  assert.match(out.error, /Bell 103 works on any recording/);
});

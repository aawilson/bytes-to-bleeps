(function () {
"use strict";
const { BELL103, parseInput, renderCall, encodeWav } = globalThis.Bell103Modem;

const $ = (id) => document.getElementById(id);
const els = {
  input: $("input"), info: $("info"), sender: $("sender"), handshake: $("handshake"),
  band: $("band"), noise: $("noise"), volume: $("volume"), play: $("play"),
  stop: $("stop"), download: $("download"), phase: $("phase"), scope: $("scope"),
  bytes: $("bytes"),
};

let ctx = null;
let gain = null;
let analyser = null;
let source = null;
let playing = null; // { render, startedAt }
let raf = 0;

function mode() {
  return document.querySelector('input[name="mode"]:checked').value;
}

function currentBytes() {
  return parseInput(els.input.value, mode());
}

function options(sampleRate) {
  return {
    sampleRate,
    sender: els.sender.value,
    handshake: els.handshake.checked,
    band: els.band.checked,
    noise: els.noise.checked ? 0.004 : 0,
  };
}

function updateInfo() {
  try {
    const b = currentBytes();
    const secs = (b.length * 10) / BELL103.baud;
    els.info.textContent = `${b.length} byte${b.length === 1 ? "" : "s"}, ${secs.toFixed(2)} s of data at 300 baud.`;
    els.info.classList.remove("error");
    renderByteChips(b);
    return b;
  } catch (e) {
    els.info.textContent = e.message;
    els.info.classList.add("error");
    return null;
  }
}

function renderByteChips(bytes) {
  const MAX = 2000;
  const frag = document.createDocumentFragment();
  const n = Math.min(bytes.length, MAX);
  for (let i = 0; i < n; i++) {
    const s = document.createElement("span");
    const b = bytes[i];
    const ch = b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "·";
    s.textContent = `${b.toString(16).padStart(2, "0")} ${ch}`;
    frag.appendChild(s);
  }
  els.bytes.replaceChildren(frag);
}

function ensureAudio() {
  if (ctx) return;
  ctx = new AudioContext();
  gain = ctx.createGain();
  analyser = ctx.createAnalyser();
  analyser.fftSize = 4096;
  analyser.smoothingTimeConstant = 0.5;
  gain.connect(analyser);
  analyser.connect(ctx.destination);
  gain.gain.value = Number(els.volume.value);
}

async function play() {
  const bytes = updateInfo();
  if (!bytes) return;
  stop();
  ensureAudio();
  await ctx.resume();

  const render = renderCall(bytes, options(ctx.sampleRate));
  const buffer = ctx.createBuffer(1, render.samples.length, render.sampleRate);
  buffer.copyToChannel(render.samples, 0);

  source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(gain);
  source.onended = () => { if (source && source.buffer === buffer) finish(); };
  const startedAt = ctx.currentTime + 0.05;
  source.start(startedAt);
  playing = { render, startedAt, handshake: els.handshake.checked };

  els.play.disabled = true;
  els.stop.disabled = false;
  raf = requestAnimationFrame(tick);
}

function stop() {
  if (source) {
    source.onended = null;
    try { source.stop(); } catch {}
    source.disconnect();
    source = null;
  }
  finish();
}

function finish() {
  source = null;
  playing = null;
  cancelAnimationFrame(raf);
  els.play.disabled = false;
  els.stop.disabled = true;
  els.phase.textContent = "";
  for (const s of els.bytes.children) s.className = "";
  drawSpectrum(null);
}

function tick() {
  if (!playing) return;
  const t = ctx.currentTime - playing.startedAt;
  const { render } = playing;
  const sender = els.sender.value === "originate" ? "originating" : "answering";

  let phase;
  if (t < 0) phase = "";
  else if (t < render.dataStart) {
    const originStart = render.dataStart - (playing.handshake ? 0.75 : 0.1);
    phase = playing.handshake && t < originStart
      ? "Answer tone (2225 Hz)"
      : "Both carriers up, idling at mark";
  } else if (t < render.dataEnd) phase = `Data from the ${sender} modem`;
  else phase = "Carrier drop";
  els.phase.textContent = phase;

  const chips = els.bytes.children;
  for (let i = 0; i < chips.length && i < render.byteTimes.length; i++) {
    const bt = render.byteTimes[i];
    const cls = t >= bt.end ? "sent" : t >= bt.start ? "now" : "";
    if (chips[i].className !== cls) {
      chips[i].className = cls;
      if (cls === "now") chips[i].scrollIntoView({ block: "nearest" });
    }
  }

  drawSpectrum(analyser);
  raf = requestAnimationFrame(tick);
}

const freqData = new Float32Array(2048);
function drawSpectrum(an) {
  const c = els.scope;
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth * dpr, h = c.clientHeight * dpr;
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const g = c.getContext("2d");
  g.clearRect(0, 0, w, h);

  const maxHz = 4000;
  const x = (hz) => (hz / maxHz) * w;

  // Telephone passband and the four Bell 103 tones.
  g.fillStyle = "rgba(125,255,106,0.05)";
  g.fillRect(x(300), 0, x(3400) - x(300), h);
  g.font = `${11 * dpr}px ui-monospace, monospace`;
  const marks = [
    [BELL103.originate.space, "1070"], [BELL103.originate.mark, "1270"],
    [BELL103.answer.space, "2025"], [BELL103.answer.mark, "2225"],
  ];
  for (const [hz, label] of marks) {
    g.strokeStyle = "rgba(255,179,71,0.35)";
    g.beginPath(); g.moveTo(x(hz), 0); g.lineTo(x(hz), h); g.stroke();
    g.fillStyle = "rgba(255,179,71,0.8)";
    g.fillText(label, x(hz) + 3 * dpr, 12 * dpr);
  }

  if (!an) return;
  an.getFloatFrequencyData(freqData);
  const binHz = ctx.sampleRate / an.fftSize;
  g.strokeStyle = "#7dff6a";
  g.lineWidth = 1.5 * dpr;
  g.beginPath();
  const lastBin = Math.min(freqData.length, Math.ceil(maxHz / binHz));
  for (let i = 0; i < lastBin; i++) {
    const db = Math.max(-110, Math.min(-10, freqData[i]));
    const y = h - ((db + 110) / 100) * h;
    i === 0 ? g.moveTo(x(i * binHz), y) : g.lineTo(x(i * binHz), y);
  }
  g.stroke();
}

function download() {
  const bytes = updateInfo();
  if (!bytes) return;
  const render = renderCall(bytes, options(44100));
  const vol = Number(els.volume.value) / 0.5; // 0.5 on the slider is unity
  const samples = render.samples.map((s) => s * Math.min(vol, 2));
  const blob = new Blob([encodeWav(samples, render.sampleRate)], { type: "audio/wav" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "bell103.wav";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

els.input.addEventListener("input", updateInfo);
for (const r of document.querySelectorAll('input[name="mode"]')) r.addEventListener("change", updateInfo);
els.volume.addEventListener("input", () => { if (gain) gain.gain.value = Number(els.volume.value); });
els.play.addEventListener("click", play);
els.stop.addEventListener("click", stop);
els.download.addEventListener("click", download);
window.addEventListener("resize", () => { if (!playing) drawSpectrum(null); });

updateInfo();
drawSpectrum(null);
})();

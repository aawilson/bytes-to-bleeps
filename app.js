(function () {
"use strict";
const { parseInput, renderCall, encodeWav } = globalThis.Bell103Modem;
const { renderV34Call, renderV90Call } = globalThis.FastModems;

const MODEMS = {
  bell103: {
    render: renderCall, secondsPerByte: 10 / 300, rate: "300 bit/s",
    markers: [[1070, "1070"], [1270, "1270"], [2025, "2025"], [2225, "2225"]],
    about: "Bell 103: originate mark 1270 Hz, space 1070 Hz; answer mark 2225 Hz, space 2025 Hz. " +
      "Async 8N1 framing (start bit, 8 data bits LSB first, stop bit) at 300 bit/s. " +
      "Both carriers are on the line at once, as on a real call.",
  },
  v34: {
    render: renderV34Call, secondsPerByte: 8 / 25600, rate: "25.6 kbit/s",
    markers: [[1200, "tone B 1200"], [1920, "QAM carrier 1920"], [2100, "ANSam 2100"], [2400, "tone A 2400"]],
    about: "V.34 (approximate): V.8 start-up (ANSam 2100 Hz, CM/JM/CJ over V.21 FSK), phase 2 " +
      "INFO0/INFO1 over 600 bit/s DPSK with tones A and B and L1/L2 line probing, phase 3 and 4 " +
      "training (S, S-bar, PP, TRN), then scrambled QAM data in both directions. Simplified: data is " +
      "256-QAM at 3200 baud on a 1920 Hz carrier (25.6 kbit/s) without the shell mapping, trellis " +
      "coding and precoding that real V.34 uses to reach 33.6 kbit/s. Message contents and timings " +
      "are plausible stand-ins, and there is no V.42 error-correction framing.",
  },
  v90: {
    render: renderV90Call, secondsPerByte: 8 / 56000, rate: "56 kbit/s", fixedSender: true,
    markers: [[1200, "tone B 1200"], [1920, "QAM carrier 1920"], [2100, "ANSam 2100"], [2400, "tone A 2400"]],
    about: "V.90 (approximate): the same V.8 and phase 2 start-up as V.34, then the digital (ISP) " +
      "modem trains with PCM sequences and runs digital impairment learning (DIL), the analog modem " +
      "trains V.34-style, and data flows downstream as PCM while the upstream sends V.34-style QAM. " +
      "Simplified: each 8 kHz sample carries a sign and one of 64 mu-law levels (56 kbit/s), with no " +
      "spectral shaping or robbed-bit handling, and DIL patterns are illustrative. The data always " +
      "comes from the digital side, so the sender choice does not apply.",
  },
};
const modem = () => MODEMS[els.modem.value];

const $ = (id) => document.getElementById(id);
const els = {
  input: $("input"), info: $("info"), sender: $("sender"), handshake: $("handshake"),
  band: $("band"), noise: $("noise"), volume: $("volume"), play: $("play"),
  stop: $("stop"), download: $("download"), phase: $("phase"), scope: $("scope"),
  bytes: $("bytes"), modem: $("modem"), about: $("about"),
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
    const m = modem();
    const secs = b.length * m.secondsPerByte;
    const shown = secs < 1 ? `${(secs * 1000).toFixed(1)} ms` : `${secs.toFixed(2)} s`;
    els.info.textContent = `${b.length} byte${b.length === 1 ? "" : "s"}, ${shown} of data at ${m.rate}.`;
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

  const render = modem().render(bytes, options(ctx.sampleRate));
  const buffer = ctx.createBuffer(1, render.samples.length, render.sampleRate);
  buffer.copyToChannel(render.samples, 0);

  source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(gain);
  source.onended = () => { if (source && source.buffer === buffer) finish(); };
  const startedAt = ctx.currentTime + 0.05;
  source.start(startedAt);
  playing = { render, startedAt };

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
  const current = render.phases.filter((p) => t >= p.start && t < p.end).pop();
  els.phase.textContent = current ? current.label : "";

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
  const marks = modem().markers;
  marks.forEach(([hz, label], i) => {
    g.strokeStyle = "rgba(255,179,71,0.35)";
    g.beginPath(); g.moveTo(x(hz), 0); g.lineTo(x(hz), h); g.stroke();
    g.fillStyle = "rgba(255,179,71,0.8)";
    g.fillText(label, x(hz) + 3 * dpr, (12 + 13 * i) * dpr);
  });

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
  // Exported at the rendered level (the volume slider only affects playback), so the
  // file never clips and the decoder below can read it back.
  const render = modem().render(bytes, options(44100));
  const blob = new Blob([encodeWav(render.samples, render.sampleRate)], { type: "audio/wav" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${els.modem.value}.wav`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

function updateModem() {
  const m = modem();
  els.sender.disabled = !!m.fixedSender;
  els.about.textContent = m.about;
  updateInfo();
  if (!playing) drawSpectrum(null);
}

els.modem.addEventListener("change", updateModem);
els.input.addEventListener("input", updateInfo);
for (const r of document.querySelectorAll('input[name="mode"]')) r.addEventListener("change", updateInfo);
els.volume.addEventListener("input", () => { if (gain) gain.gain.value = Number(els.volume.value); });
els.play.addEventListener("click", play);
els.stop.addEventListener("click", stop);
els.download.addEventListener("click", download);
window.addEventListener("resize", () => { if (!playing) drawSpectrum(null); });

updateModem();
drawSpectrum(null);

// ---------- decoder panel ----------

const dec = {
  file: $("decodeFile"), mode: $("decodeMode"), last: $("decodeLast"), drop: $("decoder"),
  status: $("decodeStatus"), results: $("decodeResults"),
};

function hexDump(bytes) {
  const lines = [];
  for (let o = 0; o < bytes.length; o += 16) {
    const row = Array.from(bytes.subarray(o, o + 16));
    const hex = row.map((b) => b.toString(16).padStart(2, "0")).join(" ").padEnd(47, " ");
    const asc = row.map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ".")).join("");
    lines.push(`${o.toString(16).padStart(6, "0")}  ${hex}  ${asc}`);
  }
  return lines.join("\n");
}

function showDecode(out, source) {
  const head = `${source}: ${out.duration.toFixed(2)} s at ${out.sampleRate} Hz.`;
  dec.status.textContent = out.error ? `${head} ${out.error}` : head;
  dec.status.classList.toggle("error", !!out.error && !out.results.length);
  const frag = document.createDocumentFragment();
  for (const r of out.results) {
    const box = document.createElement("div");
    box.className = "result";
    const h = document.createElement("h3");
    h.textContent = r.label;
    const notes = document.createElement("p");
    notes.className = "hint";
    notes.textContent = r.notes;
    box.append(h, notes);
    if (r.bytes.length) {
      for (const [title, body] of [["Text (UTF-8)", r.text], ["Hex", hexDump(r.bytes)]]) {
        const label = document.createElement("div");
        label.className = "label";
        label.textContent = title;
        const pre = document.createElement("pre");
        if (title === "Hex") pre.className = "hex";
        pre.textContent = body;
        box.append(label, pre);
      }
    }
    frag.append(box);
  }
  dec.results.replaceChildren(frag);
}

function runDecode(samples, sampleRate, source) {
  dec.status.classList.remove("error");
  dec.status.textContent = `Decoding ${source}…`;
  dec.results.replaceChildren();
  // Let the status paint before the (synchronous) decode runs.
  setTimeout(() => {
    try {
      showDecode(globalThis.ModemDecoder.decode(samples, sampleRate, dec.mode.value), source);
    } catch (e) {
      dec.status.textContent = `Couldn't decode ${source}: ${e.message}`;
      dec.status.classList.add("error");
    }
  }, 30);
}

async function decodeFile(file) {
  if (!file) return;
  const buf = await file.arrayBuffer();
  let wav;
  try {
    wav = globalThis.ModemDecoder.parseWav(buf);
  } catch (e) {
    // Not a PCM WAV: let the browser decode it (resampled, so only Bell 103 will work).
    try {
      ensureAudio();
      const ab = await ctx.decodeAudioData(buf.slice(0));
      wav = { samples: ab.getChannelData(0), sampleRate: ab.sampleRate };
    } catch {
      dec.status.textContent = `${file.name}: ${e.message}`;
      dec.status.classList.add("error");
      return;
    }
  }
  runDecode(wav.samples, wav.sampleRate, file.name);
}

dec.file.addEventListener("change", () => decodeFile(dec.file.files[0]));
dec.drop.addEventListener("dragover", (e) => { e.preventDefault(); dec.drop.classList.add("dragging"); });
dec.drop.addEventListener("dragleave", () => dec.drop.classList.remove("dragging"));
dec.drop.addEventListener("drop", (e) => {
  e.preventDefault();
  dec.drop.classList.remove("dragging");
  decodeFile(e.dataTransfer.files[0]);
});
dec.last.addEventListener("click", () => {
  const bytes = updateInfo();
  if (!bytes) return;
  // Same path as Download WAV, then read back through the WAV parser.
  const render = modem().render(bytes, options(44100));
  const wav = globalThis.ModemDecoder.parseWav(encodeWav(render.samples, render.sampleRate));
  runDecode(wav.samples, wav.sampleRate, "the call above");
});
})();

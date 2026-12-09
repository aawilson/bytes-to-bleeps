# Bytes to Bleeps

<img src="icons/icon.svg" alt="Stylized modem with a speech bubble" width="128">

A single-page app that plays what you would hear if you picked up the phone while a
modem was transmitting your bytes: Bell 103 at 300 bit/s, or an approximate V.34 or
V.90 call. Plain browser JavaScript and
Web Audio, no framework, no build step.

## What it simulates

### Bell 103 (accurate)

- **Bell 103 FSK at 300 baud.** Originating modem: mark 1270 Hz, space 1070 Hz.
  Answering modem: mark 2225 Hz, space 2025 Hz. Phase-continuous tones.
- **Async 8N1 framing.** Start bit (space), 8 data bits LSB first, stop bit (mark).
- **Call setup.** The answering modem's 2225 Hz answer tone, then the originating
  modem's 1270 Hz carrier, both idling at mark before the data starts. Both carriers
  stay on the line for the whole call, as they would on a real full-duplex link.
- **Telephone line.** Optional 300 to 3400 Hz band-limit and a little line hiss.

### V.34 (approximate)

- **V.8 start-up.** ANSam (2100 Hz, 15 Hz amplitude modulation, phase reversals every
  450 ms), CM from the caller on V.21 channel 1 (980/1180 Hz), JM from the answerer on
  channel 2 (1650/1850 Hz), then CJ.
- **Phase 2.** INFO0 and INFO1 over 600 bit/s DPSK (1200 Hz caller, 2400 Hz answerer),
  tones A and B with phase reversals, and L1/L2 line probing (tones every 150 Hz from
  150 to 3750 Hz), first from the caller and then from the answerer.
- **Phases 3 and 4.** S, S-bar, PP and scrambled TRN training from each side, then final
  training in both directions.
- **Data.** Bytes are scrambled with the V.34 self-synchronizing scramblers and sent as
  QAM, while the other side sends scrambled ones, so you hear hiss from both.

Simplified: the data uses 256-QAM at 3200 baud on a 1920 Hz carrier (25.6 kbit/s). Real
V.34 reaches 33.6 kbit/s using shell mapping, trellis coding and precoding, which are not
simulated. Message contents (CM/JM octets, INFO frames, MP) and segment durations are
plausible stand-ins, not a real negotiation, and there is no V.42 framing on the data.

### V.90 (approximate)

The same V.8 and phase 2 start-up, then the digital (ISP) modem sends PCM training (Sd,
S-bar-d, TRN1d) and digital impairment learning (DIL), the analog modem trains in the
V.34 style, and the bytes go downstream as PCM while the upstream sends V.34-style QAM.

Simplified: each 8 kHz sample carries a sign and one of 64 mu-law magnitudes (56
kbit/s), with no spectral shaping or robbed-bit handling, and the DIL patterns are
illustrative rather than the ones the spec defines.

### Common

Input can be UTF-8 text or hex (`48 65 6c`, `0x48,0x65`, `de:ad:be:ef`). You can
choose the modem and which side sends the data, watch the line spectrum and the byte being sent,
and download the call as a WAV file (at the rendered level; the volume slider only
affects playback).

## Decoding

The page can also go the other way: drop in a WAV file and it shows the bytes it
decodes, as text and as a hex dump.

- **Bell 103** works on any recording, from either modem, at any sample rate. It
  looks for both channels' carriers, demodulates each with a non-coherent FSK
  detector, and runs a software UART (8N1) on the result. Full-duplex recordings show
  both directions.
- **V.34 and V.90** decode only unedited WAVs downloaded from this page. Someone
  listening in on a V.34 call hears both modems in the same band, and real modems pull
  them apart with echo cancellation, using their own transmit signal. The decoder does
  the same thing: it re-renders everything except the data stream (handshake, the
  other side's idle signal and the hiss), subtracts it, and then solves for the data
  symbols by least squares through the known channel. V.90 decodes reliably only with
  the band-limit off, because its high-pass filter removes low frequencies that this
  simplified PCM signal depends on. Real V.90 shapes its spectrum to avoid them.

## Live site

https://aawilson.github.io/bytes-to-bleeps/ (GitHub Pages, deployed from the root of `main`).

## Run it

Open `index.html` directly in a browser (double-click it). No server is needed: the
page uses plain classic scripts, so it also works from any static server regardless of
the MIME type it sends for `.js` files.

## Tests

`modem.js` (Bell 103), `fastmodems.js` (V.34, V.90) and `decoder.js` have no DOM
dependencies. The tests decode Bell 103 audio (including resampled, noisy, off-speed
audio), decode V.34 and V.90 from exported WAVs, parse several WAV encodings,
round-trip the scramblers and constellations, and check the handshake tones land
where they should.

```sh
node --test
```

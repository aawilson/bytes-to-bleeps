# Bytes to Bleeps

A single-page app that plays what you would hear if you picked up the phone while a
300 baud Bell 103 modem was transmitting your bytes. Plain browser JavaScript and
Web Audio, no framework, no build step.

## What it simulates

- **Bell 103 FSK at 300 baud.** Originating modem: mark 1270 Hz, space 1070 Hz.
  Answering modem: mark 2225 Hz, space 2025 Hz. Phase-continuous tones.
- **Async 8N1 framing.** Start bit (space), 8 data bits LSB first, stop bit (mark).
- **Call setup.** The answering modem's 2225 Hz answer tone, then the originating
  modem's 1270 Hz carrier, both idling at mark before the data starts. Both carriers
  stay on the line for the whole call, as they would on a real full-duplex link.
- **Telephone line.** Optional 300 to 3400 Hz band-limit and a little line hiss.

Input can be UTF-8 text or hex (`48 65 6c`, `0x48,0x65`, `de:ad:be:ef`). You can
choose which modem sends the data, watch the line spectrum and the byte being sent,
and download the call as a WAV file.

## Live site

https://aawilson.github.io/bytes-to-bleeps/ (GitHub Pages, deployed from the root of `main`).

## Run it

Open `index.html` directly in a browser (double-click it). No server is needed: the
page uses plain classic scripts, so it also works from any static server regardless of
the MIME type it sends for `.js` files.

## Tests

`modem.js` has no DOM dependencies. The tests render calls and decode them back with
a Goertzel FSK demodulator to check the bytes really are in the audio.

```sh
node --test
```

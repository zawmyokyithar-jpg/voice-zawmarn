# Zaw Marn Voice

## Run
Put all files in one folder, then:

    python3 -m http.server 8000

Open http://localhost:8000. Opening index.html by double-click will not work (workers need a server).
On a phone, the page must be served over HTTPS (for example GitHub Pages or Netlify), or the microphone and caching are blocked.

## Voice samples (play without downloading the model)
1. Open the app, expand **Site owner** in the footer, press **samples.json ထုတ်မည်**. This downloads the models once and renders one sample per voice.
2. Upload the resulting `samples.json` next to `index.html`.
3. After that, ▶ on a voice plays the sample instantly. Without the file, ▶ renders with the model instead.

## Speed
- Sound starts after the first sentence; the WAV is ready when all sentences finish.
- `sw.js` enables multi-threading after one automatic reload (localhost or HTTPS). If generation fails or hangs, untick **Multi-thread**.
- Rendered sentences are reused until the page is closed.

## Test status
Tested in headless Chromium with **stand-in models**. The real Nara, Kokoro and ASR models and CDN libraries have not been run.

Check these on first real run:
1. Generate with ခင်နွယ် (Nara, about 181 MB).
2. Generate with Heart (Kokoro, English).
3. Transcribe a short Burmese clip (about 78 MB).

## What differs from the brief
- **Voices:** Nara Mini v1 has four adult voices. Child and cartoon voices are pitch effects on them.
- **Cloning:** no zero-shot cloning. You can load a fine-tuned voice pack or a replacement voice.json. A reference clip only matches pitch.
- **Kokoro-82M:** no Burmese, so it is offered for English text.
- **ASR:** freococo/myanmar_asr is published as PyTorch. The app uses the third-party ONNX export thura2/freococo-myanmar-asr-onnx.
- **Speed:** applied by time-stretching the audio.
- **English inside Burmese text:** Nara voices may skip it. Add a Burmese spelling in the pronunciation panel.

## Before publishing
- The Burmese frontend is loaded from the SagaPyaw repo's `main` branch. Download `dist/sagapyaw.mjs` into `vendor/` so it cannot change under you.
- Keep the credits in the footer (Apache-2.0 attribution).

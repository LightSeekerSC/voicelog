# Voicelog

Live transcription for iPhone and Android that shows who is speaking. It is a web app you add to your home screen. Speech recognition runs on the phone, so there are no fees, no accounts and no uploads, and it works offline after the first download.

## Put it online

Phones only allow the microphone on `https://` pages, so the `app` folder needs a web host.

**Netlify or Cloudflare Pages (free):** upload the `app` folder, from a computer.

**GitHub Pages (free, public repository):** push this folder to the `main` branch, then choose Settings > Pages > Source: GitHub Actions. The included workflow publishes the app.

**Any other static host:** upload the `app` folder. No file is larger than 20 MB.

To try it on a computer: `npm start`, then open http://localhost:8080/voicelog/.

## Install it on a phone

The app has its own Install button. To send people straight to it, add `#install` to your link, for example `https://your-site.example/#install`.

- **iPhone (iOS 16.4 or newer):** open the link in Safari, tap Share, then Add to Home Screen. Open it from there before downloading the speech engine.
- **Android:** open the link in Chrome and tap Install app.
- **Older devices:** anything below iOS or iPadOS 16.4 cannot run the speech engine; the app says so instead of starting.

## What to expect

- It listens until you tap Stop. After a call or another interruption it reconnects and notes the gap in the transcript.
- **The app must stay on screen.** It keeps the screen awake, and Dim screen turns it black to save battery. iPhones suspend web apps when the phone is locked or you switch apps, so nothing is heard during that time. Android may keep going in the background, but don't rely on it.
- The speech engine is one download of 137 MB. Phones that cannot run it fall back to a light engine, which is much less accurate; you can also choose under Settings.
- English only. Names and technical terms are the most common mistakes; tap a line to fix it.
- Voices are clearest when people take turns. People talking over each other, very short replies and similar voices cause mix-ups. Tap a name to rename it, join two voices, or delete a voice with everything it said, or set the exact number of people under Saved.
- Voices you name are remembered and recognized in later transcripts. In tests with 75 people, each learned from about 15 seconds of speech, 74 to 82% of their sentences got the right name (the rest showed up as an unnamed voice), and fewer than 1 in 100 sentences from strangers got a name by mistake; tap the name and choose "This isn't ..." to undo that. Saved > Remembered voices lists everyone, and Forget erases what someone sounds like. Labels such as "Unknown" are not remembered.
- At most five unnamed voices are kept (more if you set a higher number of people). When another turns up, the one silent longest is dropped from the list; its words stay as "Unnamed voice". Naming a voice frees its number.
- Tap a voice to name it and pick its color. A named person keeps that color in every transcript. Settings has separate sizes for the transcript and for buttons and menus.
- Mute a voice to leave it out of the transcript and of anything you share, here and, if it has a name, in later transcripts. Its words are still written down and kept on the device, so unmuting brings them back; use Delete to remove them for good.
- Battery: the engine runs on one thread unless the phone is measured to be too slow for that, because a second thread keeps spinning even in silence. Settings > Battery can also wait for a pause before showing words, and dim the screen when nobody touches it.
- Get consent before recording. Many places require it from everyone.

## How it works

`mic-worklet.js` (audio thread) sends sound to `worker.js`, which runs `engine/pipeline.js`: find speech, split it where the voice changes, match each part to a known voice, write the words. `engine/speakers.js` holds the voice-matching settings. Run the tests with `npm test`. After editing any app file, raise the version number in both `sw.js` (`VERSION`) and `app.js` (`APP`), so installed copies update. A test checks that they match.

## Credits and licenses

| Part | Work | License |
|---|---|---|
| High-accuracy speech engine | [Parakeet TDT-CTC 110M](https://huggingface.co/nvidia/parakeet-tdt_ctc-110m), NVIDIA NeMo and Suno.ai | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Telling voices apart | [WeSpeaker ResNet34-LM](https://github.com/wenet-e2e/wespeaker), trained on VoxCeleb | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Light speech engine | [Moonshine Tiny](https://github.com/moonshine-ai/moonshine) (English), Useful Sensors | MIT |
| Speaker changes | [pyannote segmentation 3.0](https://huggingface.co/pyannote/segmentation-3.0), CNRS | MIT |
| Finding speech | [Silero VAD](https://github.com/snakers4/silero-vad), Silero Team | MIT |
| Running the models | [ONNX Runtime Web](https://github.com/microsoft/onnxruntime), Microsoft | MIT |
| Typeface | [Atkinson Hyperlegible Next](https://github.com/googlefonts/atkinson-hyperlegible-next) | SIL OFL 1.1 |

The [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) project converted the models. The changes made to the CC BY 4.0 models, the copyright notices and the full license texts are in [app/licenses.txt](app/licenses.txt), and the app shows them under Saved > Credits and licenses. None of these projects endorses Voicelog.

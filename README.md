# Shot Clock Tuner

Open it: **https://bbsanti.github.io/shotclock-tuner/** (Chrome or Edge on a computer)

Give it a recording and a shot-clock model folder. It grabs every number the clock shows, tells you which ones the model
misreads, and finds settings that read them all. You can also move every setting by hand and see what changes.

Everything runs in your browser. The recording and the model are read from your disk and are never uploaded, and the
model folder is never changed. This repository holds only the tool: no models and no footage.

## Use it

1. **Recording:** a clip of the real feed in which the clock runs down through the tenths. A few seconds without the
   scorebug help too. ProRes, DNxHD, MXF and H.264 work. Use a clip of up to about 5 minutes: opening a full-game
   recording of hundreds of GB takes minutes.
2. **Model folder:** the one holding the model's `.json`, `saved_model.pb`, `variables` and `DigitTemplates`. A folder
   holding several models works too; switch between them in the list.
3. **Grab the numbers.** It finds the clock by itself. If it picked the wrong spot, use *Not the shot clock?* and click on
   the right one.
4. **Check the numbers.** Every card is one number the clock showed. The value in the list is what the clock really shows,
   and everything is scored against it, so correct any that are wrong. Look at the ones marked *check* first.
5. **Adjust.** *Find the best settings* searches for you. Or drag the green box, drag its corner, use the arrow keys, or
   move the sliders: the score, the timeline and the cards update as you go. *Next mistake* jumps to a frame that is
   read wrong.
6. **Save.** Copy or save the new JSON (changed lines are highlighted), a text report, or the number pictures as a zip.

## How it works

- **Same steps as the reader:** cut out `rect`, scale to `processing_size`, grey (or the red channel), white where the pixel
  is above `binary_threshold`, then the network. The best digit picture must match by `cross_correlation_threshold`, and the
  network must be sure by `detection_threshold`. The weights are read straight from the TensorFlow SavedModel and run in
  WebAssembly. Checked against TensorFlow and OpenCV on eight models: same answers, probabilities within 0.000004.
- **Finding the clock:** the model's digit pictures are matched over sample frames, first around the model's own box, then
  over the whole picture. The spot must also change over time, because a team's score matches the digits just as well.
- **Grabbing the numbers:** a new number starts when a solid 3 x 3 patch of the clock changes. Counting changed pixels over the
  whole clock misses small changes: 19 to 18 can be 35 pixels.
- **Naming them:** the digit pictures, the network's vote over many positions and thresholds, and the order of the countdown.
- **Best settings:** of the settings that read the most frames right, it takes one with room to spare in every direction and
  changes as little as it can.
- **Video:** ffmpeg compiled to WebAssembly, several copies at once. ProRes frames are identical to desktop ffmpeg's; 8-bit formats
  differ by rounding.

## Files

- `index.html`, `style.css`, `js/app.js`: the page
- `js/analyse.js`, `js/worker.js`: finding the clock, grabbing the numbers, scoring, searching
- `js/reader.js`, `js/reader.wasm` (built from `src/reader.c` with `src/build.sh`): the reading steps
- `js/savedmodel.js`: opens the model folder
- `js/video.js`, `lib/ffmpeg`: video. The wrapper is [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) 0.12 (MIT); the 31 MB core is
  downloaded from a public CDN on the first run and kept in the browser
- `test`: `page.mjs` and `controls.mjs` drive the page in headless Chrome, `codecs.mjs` compares frames with desktop ffmpeg, `parity.mjs`
  compares readings with TensorFlow, `clip.mjs` runs the analysis without a browser

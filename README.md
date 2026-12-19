# HUSS/LAB

The webcam watches your body and plays a "huss" on every rep of a move.

## Run it

```bash
git clone https://github.com/Stephen-Agyemang/huss-lab.git
cd huss-lab
python3 -m http.server 8000
```

Then open <http://localhost:8000> in Chrome. If the page looks out of date after an update, press **Cmd+Shift+R** to reload it. You need to serve it from localhost: the browser won't open the camera or load modules from a `file://` page.

## Use it

1. **Start camera.** Stand back until your upper body is in frame.
2. **The move.** Swipe an arm across your body, back and forth. Each swipe plays one huss, in either direction. The app only counts a hand it can actually see in the picture. **Teach a move** can add your own move; for a back-and-forth move it counts both directions. **Sens** sets how small a move can be and still trigger the sound.
3. **Sound.** The audio isn't included in this repo. Either get the original "huss huss huss" audio, save it in the app folder as `Huss Huss Huss.m4a` and reload, or hold **Hold to record your voice** three times, once for each huss. Until you do one of those, the Sound box says "No sound yet". The file is cut into its three husses: move 1 plays huss 1, move 2 plays huss 2, move 3 plays huss 3, and then it starts again. A pause of more than 0.8 seconds also starts again at huss 1, a swipe less than 0.45 seconds after huss 3 is ignored (that's your arm drifting back), and the first swipe of a set has to be a bit faster than the other two, so a casual hand movement rarely starts a set. The three dots at the top of the stage show where you are in the set. **↺** switches from your voice back to the file.
4. **REC** (or press `R`). A 3-2-1 countdown gives you time to get into position, then it records until you press STOP. The clip shows only you, with a small zoom on each huss and captions that build "HUSS → HUSS HUSS → HUSS HUSS HUSS". The stick figure and the dots appear only while you set up, never in the clip. Type a **Punchline** to show a line under the third huss, or leave it empty. You get an MP4 or WebM file to download.

To use a file with a different name, change `ORIGINAL_FILE` in `app.js`.

Pose detection runs in the browser with MediaPipe Pose Landmarker, which loads from a CDN, so the first load needs internet. Your camera video stays on your computer.

# HUSS-LAB

Your laptop watches you swipe your arm and says "huss" for you. Three swipes, three husses.

![HUSS-LAB: the moves panel, the sound box and the camera stage, waiting for you to press Start camera](docs/screenshot.png)

## Run it

```bash
git clone https://github.com/Stephen-Agyemang/huss-lab.git
cd huss-lab
python3 -m http.server 8000
```

Open <http://localhost:8000> in Chrome or any browser of your choice (Tested on Chrome though). It has to be served from localhost: browsers won't hand a `file://` page your camera, and honestly, fair enough. If the page looks out of date after an update, press **Cmd+Shift+R**.

## Get the huss

The sound isn't in this repo, because it isn't ours to share. You have two options:

- **The original:** get the "huss huss huss" audio, save it in the app folder as `Huss Huss Huss.m4a` and reload. The app cuts it into its three husses for you.
- **Your own:** hold **Hold to record your voice** three times, once per huss. Commit to it. Half-hearted husses help no one.

Until you do one of these, the Sound box says "No sound yet" and you're just a person waving at a laptop.

To use a file with a different name, change `ORIGINAL_FILE` in `app.js`.

## The move

Swipe an arm across your body, back and forth. Each swipe plays one huss, in either direction.

- **It counts in threes.** Swipe 1 plays huss 1, swipe 2 plays huss 2, swipe 3 plays huss 3, then it starts again. The three dots on the stage show where you are.
- **Pause for more than 0.8 seconds** and the next swipe starts a fresh set.
- **It ignores your arm drifting back** after huss 3 (any swipe within 0.45 seconds). Your arm deserves a break.
- **The first swipe of a set has to be a bit faster** than the other two, so scratching your nose doesn't start a set.
- **It only counts hands it can actually see.** If you get the "Can't see your hands" message, sit back so your hands stay in the picture.
- **Sens** sets how small a swipe can be and still count.
- **Teach a move** lets you add your own move. For a back-and-forth move it counts both directions.

## Make a reel

Press **REC** (or `R`). You get a 3-2-1 countdown to arrange your face into something suitably deadpan, then it records until you press STOP.

The clip shows only you, with:

- captions that build up: HUSS → HUSS HUSS → HUSS HUSS HUSS;
- a small dramatic zoom on each huss;
- an optional **Punchline** under the third huss (leave it empty to skip it).

The stick figure and dots only show while you set up, never in the clip. You get an MP4 or WebM file to download.

## How it works

Pose detection runs in the browser with MediaPipe Pose Landmarker, loaded from a CDN, so the first load needs internet. Your camera video stays on your computer. Nobody else sees you practising.

## Credits

The huss huss huss trend comes from [@larpniverse](https://www.tiktok.com/@larpniverse) on TikTok, whose Roblox basketball video (November 2026) gave the internet its new favourite breathing pattern. All husses respectfully theirs. HUSS-LAB is a fan project and isn't affiliated with them.

## License

MIT. See [LICENSE](LICENSE).

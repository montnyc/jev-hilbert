# jev-hilbert

One of 1,461 pink icons is the TypeSafe logo. This finds it with a few calls to Jev, TypeSafe's vision model, by searching along a Hilbert curve.

<a href="media/unroll-4x5.mp4"><img src="media/poster.jpg" width="360" alt="The search, replayed"></a>

The video is a replay of a real run: [media/unroll-4x5.mp4](media/unroll-4x5.mp4).

## How it works

1. **Find the icons.** Plain image code finds each icon as a blob. Jev does all the recognizing.
2. **Line them up.** A Hilbert curve visits every spot in the picture in one line. Icons close on the curve are close in the picture, so any stretch of the curve is one compact patch that can be cropped as one image.
3. **Ask Jev.** Cut the line into pieces, send one image per piece with the logo, and ask which piece has it, or none.
4. **Narrow down.** Jev's answers raise or lower each icon's chance. The next call uses smaller pieces where the chance is high.
5. **Stop** when one icon is very likely and passes a single-icon logo check.

## What the WebAssembly does

`hilbert/hilbert.wat` is the search logic, written in WebAssembly text. `npm run build:wasm` compiles it to `demo/data/hilbert.wasm` (5.7 KB).

- It orders the icons along the curve, keeps a chance for every icon, plans which pieces to show next, and decides when to stop.
- It never calls Jev or looks at images. It has no imports. JavaScript (`hilbert/find.mjs`) crops the pieces, asks Jev, and passes the answers in.
- It takes only the icon boxes and the picture size, so it works on any layout.
- The browser demo runs the same WebAssembly on the recorded answers and checks every decision against the recording.

## Run it

Needs Node 22.24+, 24.24+ or 26.15.1+.

```bash
npm install
npm test        # offline tests
npm run demo    # then open http://localhost:5178/demo/unroll/ (add ?fmt=4x5 for the portrait cut)
```

To run it live against Jev you need a TypeSafe API key:

```bash
read -rs TYPESAFE_API_KEY && export TYPESAFE_API_KEY
npm run find    # prints the result and writes hilbert/found.png
```

## Notice

`demo/data/puzzle.jpg`, `demo/data/logo.png` and the images derived from them are TypeSafe's challenge assets, included so the run can be reproduced. TypeSafe and Jev are TypeSafe's names. This project is not affiliated with TypeSafe.

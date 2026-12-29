# QR drop

Send text and small files from one device to another with an animated QR code. One screen plays the code, the other device's camera reads it. Nothing is uploaded, and the devices do not need to share a network.

**Open it: [qr-drop.hari31416.in](https://qr-drop.hari31416.in/)**

## Use

1. On the sending device, type or paste text, add files, or both. Press **Start QR code**.
2. On the other device, open **Receive** and press **Scan with camera**.
3. Download the received items, or copy the text. They stay in that browser until you delete them or the browser clears its storage.

The limit is 5 MB after compression.

## Speed

Speed is the bytes in each code times the codes read per second. These are the best cases for the sender settings:

| Code | 8 per second | 15 per second | 30 per second |
|---|---|---|---|
| Easy to scan | 4 KB/s | 7 KB/s | 15 KB/s |
| Normal | 10 KB/s | 18 KB/s | 37 KB/s |
| Dense | 18 KB/s | 33 KB/s | 67 KB/s |
| 4 normal codes | 39 KB/s | 73 KB/s | 146 KB/s |

**Custom** sets the size of each code and shows 1, 4 or 9 at once. More or larger codes mean smaller squares, so they need a bigger screen and a sharper camera. The sender says so if it cannot draw them fast enough or large enough.

To get closer to them:

- Tap the code to enlarge it, turn the sender's brightness up, and fill the camera square with it.
- Keep the speed at or below half the camera's frame rate, so every code gets a clean image. For a 30 fps camera that is 15 per second.
- If the picture stays soft, choose another camera under the preview. Where the camera offers it, **60 fps, smaller image** suits 30 codes per second.
- Prop the receiving device against something. Hand shake makes the camera refocus.
- Watch the line under the progress bar. If there are far fewer new codes than the sender shows, lower the speed or pick an easier code.

Transfers are not encrypted. Anyone who can film the whole animation can read what you send.

## How it works

- The items are packed together and compressed with gzip when that makes them smaller.
- The result is cut into blocks. The first codes carry the plain blocks, and every later code carries a random mix of them (a fountain code).
- The receiver can miss any codes. It needs about as many as there are blocks, usually one or two extra, in any order.
- Frames are read straight from the camera track with `MediaStreamTrackProcessor` where the browser has it, so page updates do not limit the rate. Otherwise they come from the video element.
- Background workers decode the camera frames, looking first where the codes last were. The page asks for 60 frames per second and falls back to what the camera offers. Where the browser allows it, the focus is held while codes read well.
- A SHA-256 check confirms the data before it is saved to IndexedDB.

QR codes are drawn with [uqr](https://github.com/unjs/uqr) and read with [zxing-wasm](https://github.com/Sec-ant/zxing-wasm).

## Develop

```sh
pnpm install
pnpm dev
pnpm build
```

`pnpm build` writes a static site to `dist/` that works from any path. Browsers only allow camera access over HTTPS or on `localhost`.

## Deploy

The site runs on Cloudflare Workers as static files. To host your own copy, change the address under `routes` in `wrangler.jsonc` to a domain in your Cloudflare account, then run:

```sh
pnpm build && wrangler deploy
```

## Licence

[MIT](LICENSE)

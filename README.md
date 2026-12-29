# QR drop

Send text and small files from one device to another with an animated QR code. One screen plays the code, the other device's camera reads it. Nothing is uploaded, and the devices do not need to share a network.

## Use

1. On the sending device, type or paste text, add files, or both. Press **Start QR code**.
2. On the other device, open **Receive** and press **Scan with camera**.
3. Download the received items, or copy the text. They stay in that browser until you delete them or the browser clears its storage.

The limit is 5 MB after compression. Normal settings send about 10 KB per second, so 1 MB takes just under 2 minutes at best. If scanning struggles, pick **Easy to scan** or the **Slow** speed on the sender. **Dense** and **Fast** are quicker when the camera can keep up.

Transfers are not encrypted. Anyone who can film the whole animation can read what you send.

## How it works

- The items are packed together and compressed with gzip when that makes them smaller.
- The result is cut into blocks. The first codes carry the plain blocks, and every later code carries a random mix of them (a fountain code).
- The receiver can miss any codes. It needs about as many as there are blocks, usually one or two extra, in any order.
- A SHA-256 check confirms the data before it is saved to IndexedDB.

QR codes are drawn with [uqr](https://github.com/unjs/uqr) and read with [zxing-wasm](https://github.com/Sec-ant/zxing-wasm).

## Develop

```sh
pnpm install
pnpm dev
pnpm build
```

`pnpm build` writes a static site to `dist/` that works from any path. Browsers only allow camera access over HTTPS or on `localhost`.

## Licence

[MIT](LICENSE)

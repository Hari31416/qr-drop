import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader'

/** Side length and position of a code inside the image, in image pixels. */
export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

export interface FoundCode {
  bytes: Uint8Array
  box: Box
}

export type DecoderRequest = { wasm: ArrayBuffer } | { image: ImageBitmap; maxCodes: number }
export type DecoderResponse = { codes: FoundCode[] } | { error: string }

const canvas = new OffscreenCanvas(1, 1)
const context = canvas.getContext('2d', { willReadFrequently: true })!

const decode = async (image: ImageBitmap, maxCodes: number): Promise<FoundCode[]> => {
  const { width, height } = image
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
  context.drawImage(image, 0, 0)
  image.close()
  const results = await readBarcodes(context.getImageData(0, 0, width, height), {
    formats: ['QRCode'],
    maxNumberOfSymbols: maxCodes,
    tryInvert: false,
  })
  return results
    .filter((result) => result.isValid)
    .map(({ bytes, position }) => {
      const corners = [position.topLeft, position.topRight, position.bottomLeft, position.bottomRight]
      const xs = corners.map((corner) => corner.x)
      const ys = corners.map((corner) => corner.y)
      const box = { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }
      return { bytes, box }
    })
}

self.onmessage = async ({ data }: MessageEvent<DecoderRequest>) => {
  let response: DecoderResponse
  try {
    if ('wasm' in data) {
      await prepareZXingModule({ overrides: { wasmBinary: data.wasm }, fireImmediately: true })
      response = { codes: [] }
    } else {
      response = { codes: await decode(data.image, data.maxCodes) }
    }
  } catch (error) {
    response = { error: String(error) }
  }
  self.postMessage(response)
}

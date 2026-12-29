import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader'
import type { Area } from './frames.ts'

export interface FoundCode {
  bytes: Uint8Array
  /** Where the code is, inside the searched area. */
  box: Area
}

export interface DecodeRequest {
  image: ImageBitmap | VideoFrame
  /** The part of the image to search. */
  left: number
  top: number
  width: number
  height: number
  maxCodes: number
}

export type DecoderRequest = { wasm: ArrayBuffer } | DecodeRequest
export type DecoderResponse = { codes: FoundCode[] } | { error: string }

const canvas = new OffscreenCanvas(1, 1)
const context = canvas.getContext('2d', { willReadFrequently: true })!

const decode = async ({ image, left, top, width, height, maxCodes }: DecodeRequest): Promise<FoundCode[]> => {
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
  context.drawImage(image, left, top, width, height, 0, 0, width, height)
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
      response = { codes: await decode(data) }
    }
  } catch (error) {
    response = { error: String(error) }
  }
  self.postMessage(response)
}

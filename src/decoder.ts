import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'
import type { DecoderRequest, DecoderResponse, FoundCode } from './decoder.worker.ts'

/** One background thread that reads codes. It handles a single image at a time. */
export interface Decoder {
  isBusy: boolean
  decode: (image: ImageBitmap, maxCodes: number) => Promise<FoundCode[]>
}

const MAX_WORKERS = 4

const createDecoder = async (wasm: ArrayBuffer): Promise<Decoder> => {
  const worker = new Worker(new URL('./decoder.worker.ts', import.meta.url), { type: 'module' })
  const send = (request: DecoderRequest, transfer: Transferable[]) =>
    new Promise<FoundCode[]>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<DecoderResponse>) =>
        'error' in data ? reject(new Error(data.error)) : resolve(data.codes)
      worker.onerror = () => reject(new Error('The QR reader stopped working.'))
      worker.postMessage(request, transfer)
    })

  try {
    await send({ wasm }, [])
  } catch (error) {
    worker.terminate()
    throw error
  }
  const decoder: Decoder = {
    isBusy: false,
    decode: async (image, maxCodes) => {
      decoder.isBusy = true
      try {
        return await send({ image, maxCodes }, [image])
      } finally {
        decoder.isBusy = false
      }
    },
  }
  return decoder
}

let decoders: Promise<Decoder[]> | undefined

/** Loads the decoder once, ahead of time, so scanning also works if the network drops later. */
export const loadDecoders = (): Promise<Decoder[]> => {
  const load = async () => {
    const response = await fetch(wasmUrl)
    if (!response.ok) throw new Error(`Decoder download failed: ${response.status}`)
    const wasm = await response.arrayBuffer()
    const count = Math.min(MAX_WORKERS, navigator.hardwareConcurrency || 2)
    return Promise.all(Array.from({ length: count }, () => createDecoder(wasm)))
  }
  decoders ??= load().catch((error) => {
    decoders = undefined
    throw error
  })
  return decoders
}

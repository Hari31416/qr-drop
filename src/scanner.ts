import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader'
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'

let decoder: Promise<unknown> | undefined

/** Downloads the decoder ahead of time, so scanning also works if the network drops later. */
export const loadDecoder = () => {
  decoder ??= Promise.resolve(
    prepareZXingModule({ overrides: { locateFile: () => wasmUrl }, fireImmediately: true }),
  ).catch((error) => {
    decoder = undefined
    throw error
  })
  return decoder
}

const openCamera = async (): Promise<MediaStream> => {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('This browser does not give the page a camera. Open the page in Safari or Chrome.')
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
    })
  } catch (error) {
    const name = error instanceof DOMException ? error.name : ''
    if (name === 'NotAllowedError') {
      throw new Error('Camera access is blocked. Allow it for this site in your browser settings, then try again.')
    }
    if (name === 'NotFoundError') throw new Error('No camera found on this device.')
    throw new Error('Could not open the camera. Close other apps that use it, then try again.')
  }
}

/** Reads QR codes from the camera until the signal aborts. */
export const scanQrCodes = async (
  video: HTMLVideoElement,
  onCode: (bytes: Uint8Array) => Promise<void>,
  signal: AbortSignal,
): Promise<void> => {
  const stream = await openCamera()
  try {
    if (signal.aborted) return
    video.srcObject = stream
    // A webcam facing the user is easier to aim when it acts like a mirror
    const facingMode = stream.getVideoTracks()[0].getSettings().facingMode
    video.classList.toggle('mirrored', facingMode !== 'environment')
    await video.play()
    await loadDecoder().catch(() => {
      throw new Error('Could not load the QR reader. Check your connection, then try again.')
    })

    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { willReadFrequently: true })!
    while (!signal.aborted) {
      const size = Math.min(video.videoWidth, video.videoHeight)
      if (size > 0) {
        if (canvas.width !== size) canvas.width = canvas.height = size
        // The preview shows the same centre square
        const x = (video.videoWidth - size) / 2
        const y = (video.videoHeight - size) / 2
        context.drawImage(video, x, y, size, size, 0, 0, size, size)
        const [result] = await readBarcodes(context.getImageData(0, 0, size, size), {
          formats: ['QRCode'],
          maxNumberOfSymbols: 1,
          tryInvert: false,
        })
        if (signal.aborted) return
        if (result?.isValid) await onCode(result.bytes)
      }
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
  } catch (error) {
    // Leaving the page or stopping mid-start interrupts video.play()
    if (!signal.aborted) throw error
  } finally {
    stream.getTracks().forEach((track) => track.stop())
    video.srcObject = null
  }
}

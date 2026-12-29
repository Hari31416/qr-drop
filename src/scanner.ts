import { loadDecoders, type Decoder } from './decoder.ts'
import type { Box } from './decoder.worker.ts'
import { createFocusKeeper } from './focus.ts'

/** How long to keep looking only where the codes last were before searching the whole square. */
const REGION_LIFETIME_MS = 400
const REGION_MARGIN = 0.12

export interface ScanStats {
  cameraFrames: number
  checkedFrames: number
}

export interface CameraChoice {
  /** Empty for the browser's own pick of the back camera. */
  deviceId: string
  /** Accept a smaller image to get 60 frames per second. */
  isFast: boolean
}

export interface CameraInfo {
  deviceId: string
  width: number
  height: number
  frameRate: number
  /** False when the camera reports that it cannot reach 60 frames per second at any size. */
  canBeFast: boolean
  isFocusHeld: () => boolean
}

const requestCamera = async ({ deviceId, isFast }: CameraChoice): Promise<MediaStream> => {
  const facing: MediaTrackConstraints = { facingMode: 'environment' }
  const device: MediaTrackConstraints = deviceId ? { deviceId: { exact: deviceId } } : facing
  // iOS quietly delivers 30 fps unless exactly 60 is demanded, and only at a modest resolution
  const frameRate = { exact: 60 }
  const large = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } }
  const attempts: MediaTrackConstraints[] = [
    { ...device, width: { ideal: 1280 }, height: { min: 900, ideal: 960 }, frameRate },
    ...(isFast ? [{ ...device, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate }] : []),
    { ...device, ...large },
    // The chosen camera may have been unplugged
    ...(deviceId ? [{ ...facing, ...large }] : []),
  ]
  let failure: unknown
  for (const video of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia({ video })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotAllowedError') throw error
      failure = error
    }
  }
  throw failure
}

const openCamera = async (choice: CameraChoice): Promise<MediaStream> => {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('This browser does not give the page a camera. Open the page in Safari or Chrome.')
  }
  try {
    return await requestCamera(choice)
  } catch (error) {
    const name = error instanceof DOMException ? error.name : ''
    if (name === 'NotAllowedError') {
      throw new Error('Camera access is blocked. Allow it for this site in your browser settings, then try again.')
    }
    if (name === 'NotFoundError') throw new Error('No camera found on this device.')
    throw new Error('Could not open the camera. Close other apps that use it, then try again.')
  }
}

const nextVideoFrame = (video: HTMLVideoElement) =>
  new Promise<void>((resolve) => {
    // The timeout keeps the loop alive if the camera stops delivering frames
    const timer = window.setTimeout(resolve, 500)
    video.requestVideoFrameCallback(() => {
      window.clearTimeout(timer)
      resolve()
    })
  })

/**
 * Reads QR codes from the camera until the signal aborts. `onCode` runs for one code at a time and
 * returns how many codes the sender shows at once, or undefined if the code is not ours.
 */
export const scanQrCodes = async (
  video: HTMLVideoElement,
  choice: CameraChoice,
  onCamera: (info: CameraInfo) => void,
  onCode: (bytes: Uint8Array) => Promise<number | undefined>,
  stats: ScanStats,
  signal: AbortSignal,
): Promise<void> => {
  const stream = await openCamera(choice)
  let focus: ReturnType<typeof createFocusKeeper> | undefined
  try {
    if (signal.aborted) return
    video.srcObject = stream
    // A webcam facing the user is easier to aim when it acts like a mirror
    const [track] = stream.getVideoTracks()
    const keeper = createFocusKeeper(track)
    focus = keeper
    const { facingMode, deviceId = '', width = 0, height = 0, frameRate = 0 } = track.getSettings()
    const maxFrameRate = track.getCapabilities?.().frameRate?.max ?? 60
    onCamera({ deviceId, width, height, frameRate, canBeFast: maxFrameRate >= 59, isFocusHeld: keeper.isHeld })
    video.classList.toggle('mirrored', facingMode !== 'environment')
    await video.play()
    const decoders = await loadDecoders().catch(() => {
      throw new Error('Could not load the QR reader. Check your connection, then try again.')
    })

    let codesPerScreen = 4
    let region: (Box & { foundAt: number }) | undefined
    let failure: { error: unknown } | undefined
    let queue = Promise.resolve()

    const check = async (decoder: Decoder) => {
      // The preview shows the same centre square
      const square = Math.min(video.videoWidth, video.videoHeight)
      if (square === 0) return
      const squareLeft = (video.videoWidth - square) / 2
      const squareTop = (video.videoHeight - square) / 2
      const area =
        region && performance.now() - region.foundAt < REGION_LIFETIME_MS
          ? region
          : { left: 0, top: 0, right: square, bottom: square }
      const { left, top } = area
      decoder.isBusy = true
      const image = await createImageBitmap(
        video,
        squareLeft + left,
        squareTop + top,
        area.right - left,
        area.bottom - top,
      ).finally(() => (decoder.isBusy = false))
      const codes = await decoder.decode(image, codesPerScreen)
      stats.checkedFrames++
      keeper.addFrame(codes.length > 0)

      if (codes.length > 0 && codes.length === codesPerScreen) {
        const edges = {
          left: left + Math.min(...codes.map(({ box }) => box.left)),
          top: top + Math.min(...codes.map(({ box }) => box.top)),
          right: left + Math.max(...codes.map(({ box }) => box.right)),
          bottom: top + Math.max(...codes.map(({ box }) => box.bottom)),
        }
        const margin = Math.max(edges.right - edges.left, edges.bottom - edges.top) * REGION_MARGIN
        region = {
          left: Math.max(0, Math.floor(edges.left - margin)),
          top: Math.max(0, Math.floor(edges.top - margin)),
          right: Math.min(square, Math.ceil(edges.right + margin)),
          bottom: Math.min(square, Math.ceil(edges.bottom + margin)),
          foundAt: performance.now(),
        }
      }
      for (const { bytes } of codes) {
        queue = queue.then(async () => {
          if (signal.aborted || failure) return
          codesPerScreen = (await onCode(bytes)) ?? codesPerScreen
        })
      }
      await queue
    }

    while (!signal.aborted) {
      if (failure) throw failure.error
      await nextVideoFrame(video)
      stats.cameraFrames++
      const decoder = decoders.find(({ isBusy }) => !isBusy)
      if (decoder) {
        check(decoder).catch((error) => {
          failure ??= { error }
        })
      }
    }
  } catch (error) {
    // Leaving the page or stopping mid-start interrupts video.play()
    if (!signal.aborted) throw error
  } finally {
    focus?.stop()
    stream.getTracks().forEach((track) => track.stop())
    video.srcObject = null
  }
}

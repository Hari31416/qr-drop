import { loadDecoders, type Decoder } from './decoder.ts'
import { createFocusKeeper } from './focus.ts'
import { openFrames, type Area, type CameraFrame, type FrameReader } from './frames.ts'

/** How long to keep looking only where the codes last were before searching the whole square. */
const REGION_LIFETIME_MS = 400
const REGION_MARGIN = 0.12

export interface ScanStats {
  deliveredFrames: number
  pickedFrames: number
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
  isDirect: () => boolean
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
  let frames: FrameReader | undefined
  try {
    if (signal.aborted) return
    video.srcObject = stream
    // A webcam facing the user is easier to aim when it acts like a mirror
    const [track] = stream.getVideoTracks()
    const keeper = createFocusKeeper(track)
    focus = keeper
    const { facingMode, deviceId = '', width = 0, height = 0, frameRate = 0 } = track.getSettings()
    const maxFrameRate = track.getCapabilities?.().frameRate?.max ?? 60
    onCamera({
      deviceId,
      width,
      height,
      frameRate,
      canBeFast: maxFrameRate >= 59,
      isFocusHeld: keeper.isHeld,
      isDirect: () => frames?.isDirect ?? false,
    })
    video.classList.toggle('mirrored', facingMode !== 'environment')
    await video.play()
    const decoders = await loadDecoders().catch(() => {
      throw new Error('Could not load the QR reader. Check your connection, then try again.')
    })

    let codesPerScreen = 4
    let region: (Area & { foundAt: number }) | undefined
    let failure: { error: unknown } | undefined
    let queue = Promise.resolve()

    const check = async (decoder: Decoder, frame: CameraFrame) => {
      // The preview shows the same centre square
      const square = Math.min(frame.width, frame.height)
      const squareLeft = Math.floor((frame.width - square) / 2)
      const squareTop = Math.floor((frame.height - square) / 2)
      const area =
        region && performance.now() - region.foundAt < REGION_LIFETIME_MS
          ? region
          : { left: 0, top: 0, right: square, bottom: square }
      const { left, top } = area
      decoder.isBusy = true
      const source = await frame
        .toImage({
          left: squareLeft + left,
          top: squareTop + top,
          right: squareLeft + area.right,
          bottom: squareTop + area.bottom,
        })
        .finally(() => (decoder.isBusy = false))
      const codes = await decoder.decode({
        ...source,
        width: area.right - left,
        height: area.bottom - top,
        maxCodes: codesPerScreen,
      })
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

    frames = await openFrames(video, track)
    while (!signal.aborted) {
      if (failure) throw failure.error
      const frame = await frames.next()
      if (!frame) continue
      stats.deliveredFrames = frames.getDelivered()
      stats.pickedFrames++
      const decoder = decoders.find(({ isBusy }) => !isBusy)
      if (decoder && frame.width > 0 && !signal.aborted) {
        check(decoder, frame).catch((error) => {
          failure ??= { error }
        })
      } else {
        frame.close()
      }
    }
  } catch (error) {
    // Leaving the page or stopping mid-start interrupts video.play()
    if (!signal.aborted) throw error
  } finally {
    focus?.stop()
    frames?.stop()
    stream.getTracks().forEach((track) => track.stop())
    video.srcObject = null
  }
}

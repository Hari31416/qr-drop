import type { FrameWorkerMessage } from './frames.worker.ts'

export interface Area {
  left: number
  top: number
  right: number
  bottom: number
}

export interface CameraFrame {
  width: number
  height: number
  /** Gives an image to hand to a decoder, and where the area sits inside it. */
  toImage: (area: Area) => Promise<{ image: ImageBitmap | VideoFrame; left: number; top: number }>
  close: () => void
}

export interface FrameReader {
  /** Whether frames come straight from the camera instead of from the page's video element. */
  isDirect: boolean
  /** The next frame, or undefined if none came for a while. */
  next: () => Promise<CameraFrame | undefined>
  /** Frames the camera delivered so far, including the ones that were not picked up. */
  getDelivered: () => number
  stop: () => void
}

/** Missing from the TypeScript definitions. Chrome has it on the page, Safari only in workers. */
export interface TrackProcessor {
  readable: ReadableStream<VideoFrame>
}
export type TrackProcessorConstructor = new (options: { track: MediaStreamTrack }) => TrackProcessor

const FIRST_FRAME_MS = 1500
const NEXT_FRAME_MS = 500

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer = 0
  const timeout = new Promise<undefined>((resolve) => {
    timer = window.setTimeout(() => resolve(undefined), ms)
  })
  return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timer))
}

const fromVideoFrame = (frame: VideoFrame): CameraFrame => ({
  width: frame.displayWidth,
  height: frame.displayHeight,
  toImage: async ({ left, top }) => ({ image: frame, left, top }),
  close: () => frame.close(),
})

/** Keeps only the newest frame, so a slow reader never works through old ones. */
const createMailbox = () => {
  let latest: VideoFrame | undefined
  let wake: (() => void) | undefined
  let count = 0
  return {
    put: (frame: VideoFrame) => {
      latest?.close()
      latest = frame
      count++
      wake?.()
    },
    take: async (ms: number): Promise<VideoFrame | undefined> => {
      if (!latest) await withTimeout(new Promise<void>((resolve) => (wake = resolve)), ms)
      wake = undefined
      const frame = latest
      latest = undefined
      return frame
    },
    getCount: () => count,
    clear: () => {
      latest?.close()
      latest = undefined
    },
  }
}
type Mailbox = ReturnType<typeof createMailbox>

/** Chrome: read the camera track on the page. */
const readOnPage = (track: MediaStreamTrack, mailbox: Mailbox): (() => void) | undefined => {
  const Processor = (globalThis as { MediaStreamTrackProcessor?: TrackProcessorConstructor })
    .MediaStreamTrackProcessor
  if (!Processor) return undefined
  const reader = new Processor({ track }).readable.getReader()
  let isStopped = false
  const pump = async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      if (isStopped) value.close()
      else mailbox.put(value)
    }
  }
  pump().catch(() => undefined)
  return () => {
    isStopped = true
    reader.cancel().catch(() => undefined)
  }
}

/** Safari: hand a copy of the camera track to a worker, which sends the frames back. */
const readInWorker = (track: MediaStreamTrack, mailbox: Mailbox): (() => void) | undefined => {
  const copy = track.clone()
  const worker = new Worker(new URL('./frames.worker.ts', import.meta.url), { type: 'module' })
  let isStopped = false
  worker.onmessage = ({ data }: MessageEvent<FrameWorkerMessage>) => {
    if (isStopped) data.frame.close()
    else mailbox.put(data.frame)
  }
  try {
    worker.postMessage({ track: copy }, [copy as unknown as Transferable])
  } catch {
    copy.stop()
    worker.terminate()
    return undefined
  }
  return () => {
    isStopped = true
    // The worker owns the copy now and has to release the camera itself
    worker.postMessage('stop')
    window.setTimeout(() => worker.terminate(), 1000)
  }
}

/** Everywhere else: take what the video element shows, at most one frame per page update. */
const readFromVideo = (video: HTMLVideoElement): FrameReader => {
  let first: number | undefined
  let presented = 0
  return {
    isDirect: false,
    next: async () => {
      const arrived = await withTimeout(
        new Promise<true>((resolve) => {
          video.requestVideoFrameCallback((_, metadata) => {
            first ??= metadata.presentedFrames - 1
            presented = metadata.presentedFrames - first
            resolve(true)
          })
        }),
        NEXT_FRAME_MS,
      )
      if (!arrived) return undefined
      return {
        width: video.videoWidth,
        height: video.videoHeight,
        toImage: async ({ left, top, right, bottom }) => ({
          image: await createImageBitmap(video, left, top, right - left, bottom - top),
          left: 0,
          top: 0,
        }),
        close: () => undefined,
      }
    },
    getDelivered: () => presented,
    stop: () => undefined,
  }
}

export const openFrames = async (video: HTMLVideoElement, track: MediaStreamTrack): Promise<FrameReader> => {
  for (const read of [readOnPage, readInWorker]) {
    const mailbox = createMailbox()
    let stop: (() => void) | undefined
    try {
      stop = read(track, mailbox)
    } catch {
      continue
    }
    if (!stop) continue
    const first = await mailbox.take(FIRST_FRAME_MS)
    if (!first) {
      stop()
      continue
    }
    first.close()
    const halt = stop
    return {
      isDirect: true,
      next: async () => {
        const frame = await mailbox.take(NEXT_FRAME_MS)
        return frame && fromVideoFrame(frame)
      },
      getDelivered: mailbox.getCount,
      stop: () => {
        halt()
        mailbox.clear()
      },
    }
  }
  return readFromVideo(video)
}

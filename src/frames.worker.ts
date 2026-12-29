import type { TrackProcessorConstructor } from './frames.ts'

export interface FrameWorkerMessage {
  frame: VideoFrame
}

let track: MediaStreamTrack | undefined

const send = (message: FrameWorkerMessage, transfer: Transferable[]) => self.postMessage(message, { transfer })

self.onmessage = async ({ data }: MessageEvent<{ track: MediaStreamTrack } | 'stop'>) => {
  if (data === 'stop') {
    track?.stop()
    return
  }
  track = data.track
  const Processor = (globalThis as { MediaStreamTrackProcessor?: TrackProcessorConstructor })
    .MediaStreamTrackProcessor
  // Without it no frame ever arrives, and the page falls back to the video element
  if (!Processor) return
  const reader = new Processor({ track }).readable.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    send({ frame: value }, [value])
  }
}

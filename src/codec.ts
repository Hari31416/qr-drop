/**
 * Splits a payload into QR-sized frames with a fountain code. The first `blockCount` frames carry
 * the plain blocks. Every later frame is the XOR of a random half of them, so the receiver can miss
 * any frames and only needs about as many as there are blocks.
 *
 * Frame: magic (3) | flags (1) | payload id (8) | block count (2) | payload length (4) |
 * frame number (4) | codes shown at once (1) | padding (1) | block
 */
const MAGIC = [0x51, 0x54, 1]
const HEADER_SIZE = 24
const ID_SIZE = 8
const FLAG_GZIP = 1

/** Sizes minus the header are multiples of 4, so blocks can be XORed as 32-bit words. */
export const LAYOUTS = {
  easy: { frameSize: 520, codesPerScreen: 1 },
  normal: { frameSize: 1272, codesPerScreen: 1 },
  dense: { frameSize: 2300, codesPerScreen: 1 },
  'four-normal': { frameSize: 1272, codesPerScreen: 4 },
} as const

export interface Layout {
  frameSize: number
  /** A square number, because the receiver looks at a square. */
  codesPerScreen: number
}

export const MAX_CODES_PER_SCREEN = 9

export const MAX_PAYLOAD_SIZE = 5 * 1024 * 1024

export interface Payload {
  bytes: Uint8Array
  isGzipped: boolean
}

export interface FrameSource {
  blockCount: number
  getFrame: (frameNumber: number) => Uint8Array
}

export interface ReadProgress {
  received: number
  total: number
  /** Whether this frame added anything new. */
  isNew: boolean
  blockSize: number
  codesPerScreen: number
  payload?: Payload
}

const getId = async (bytes: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).subarray(0, ID_SIZE)

/** Bit set of the blocks mixed into a frame. Both sides derive it from the frame number. */
const getMix = (frameNumber: number, blockCount: number): Uint32Array => {
  const mix = new Uint32Array(Math.ceil(blockCount / 32))
  if (frameNumber < blockCount) {
    mix[frameNumber >>> 5] = 1 << (frameNumber & 31)
    return mix
  }
  let state = frameNumber
  for (let i = 0; i < mix.length; i++) {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    mix[i] = t ^ (t >>> 14)
  }
  if (blockCount & 31) mix[mix.length - 1] &= (1 << (blockCount & 31)) - 1
  if (mix.every((word) => word === 0)) mix[0] = 1
  return mix
}

const hasBit = (words: Uint32Array, bit: number) => (words[bit >>> 5] >>> (bit & 31)) & 1

export const createFrameSource = async (
  payload: Payload,
  frameSize: number,
  codesPerScreen = 1,
): Promise<FrameSource> => {
  const { bytes, isGzipped } = payload
  const blockSize = frameSize - HEADER_SIZE
  const blockWords = blockSize / 4
  const blockCount = Math.max(1, Math.ceil(bytes.length / blockSize))
  const blocks = new Uint32Array(blockCount * blockWords)
  new Uint8Array(blocks.buffer).set(bytes)

  const header = new Uint8Array(HEADER_SIZE)
  header.set(MAGIC)
  header[3] = isGzipped ? FLAG_GZIP : 0
  header.set(await getId(bytes), 4)
  const view = new DataView(header.buffer)
  view.setUint16(12, blockCount)
  view.setUint32(14, bytes.length)
  header[22] = codesPerScreen

  return {
    blockCount,
    getFrame: (frameNumber) => {
      const mix = getMix(frameNumber, blockCount)
      const block = new Uint32Array(blockWords)
      for (let b = 0; b < blockCount; b++) {
        if (!hasBit(mix, b)) continue
        const offset = b * blockWords
        for (let i = 0; i < blockWords; i++) block[i] ^= blocks[offset + i]
      }
      view.setUint32(18, frameNumber)
      const frame = new Uint8Array(frameSize)
      frame.set(header)
      frame.set(new Uint8Array(block.buffer), HEADER_SIZE)
      return frame
    },
  }
}

/** Collects frames in any order. Starts over by itself when a different payload shows up. */
export const createFrameReader = () => {
  let key = ''
  let received = 0
  let seen = new Set<number>()
  // rows[p] holds a mix whose lowest block is p: its bit set, followed by its data
  let rows: (Uint32Array | undefined)[] = []

  const solve = (mixWords: number, blockSize: number, length: number): Uint8Array => {
    const output = new Uint8Array(rows.length * blockSize)
    for (let p = rows.length - 1; p >= 0; p--) {
      const row = rows[p]!
      for (let q = p + 1; q < rows.length; q++) {
        if (!hasBit(row, q)) continue
        const other = rows[q]!
        for (let i = mixWords; i < row.length; i++) row[i] ^= other[i]
      }
      output.set(new Uint8Array(row.buffer, mixWords * 4), p * blockSize)
    }
    return output.slice(0, length)
  }

  const reset = () => {
    key = ''
    received = 0
    seen = new Set()
    rows = []
  }

  return {
    reset,
    /** Returns null for codes that are not ours. */
    add: async (frame: Uint8Array): Promise<ReadProgress | null> => {
      const blockSize = frame.length - HEADER_SIZE
      if (blockSize <= 0 || blockSize % 4 !== 0 || MAGIC.some((byte, i) => frame[i] !== byte)) return null
      const view = new DataView(frame.buffer, frame.byteOffset)
      const total = view.getUint16(12)
      const length = view.getUint32(14)
      const frameNumber = view.getUint32(18)
      const codesPerScreen = Math.min(MAX_CODES_PER_SCREEN, Math.max(1, frame[22]))
      if (length > MAX_PAYLOAD_SIZE || total !== Math.max(1, Math.ceil(length / blockSize))) return null

      const frameKey = `${frame.subarray(3, 18).join()}/${blockSize}`
      if (frameKey !== key) {
        reset()
        key = frameKey
        rows = new Array(total).fill(undefined)
      }
      if (seen.has(frameNumber)) return { received, total, isNew: false, blockSize, codesPerScreen }
      seen.add(frameNumber)

      const mix = getMix(frameNumber, total)
      const row = new Uint32Array(mix.length + blockSize / 4)
      row.set(mix)
      new Uint8Array(row.buffer).set(frame.subarray(HEADER_SIZE), mix.length * 4)

      let isNew = false
      for (let p = 0; p < total; p++) {
        if (!hasBit(row, p)) continue
        const pivot = rows[p]
        if (!pivot) {
          rows[p] = row
          received++
          isNew = true
          break
        }
        for (let i = p >>> 5; i < row.length; i++) row[i] ^= pivot[i]
      }
      if (received < total) return { received, total, isNew, blockSize, codesPerScreen }

      const bytes = solve(mix.length, blockSize, length)
      const expectedId = frame.slice(4, 4 + ID_SIZE)
      const isGzipped = (frame[3] & FLAG_GZIP) !== 0
      reset()
      if ((await getId(bytes)).some((byte, i) => byte !== expectedId[i])) {
        throw new Error('The transfer arrived damaged. Scan again.')
      }
      return { received: total, total, isNew, blockSize, codesPerScreen, payload: { bytes, isGzipped } }
    },
  }
}

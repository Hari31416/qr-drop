import type { Payload } from './codec.ts'

/** Payload before compression: manifest length (4) | manifest JSON | contents, one after another. */
export interface Item {
  name: string
  type: string
  isText: boolean
  data: Uint8Array
}

type ManifestEntry = Pick<Item, 'name' | 'type' | 'isText'> & { size: number }

export const MAX_UNPACKED_SIZE = 50 * 1024 * 1024

/** Runs bytes through a (de)compression stream, stopping if the result grows past the limit. */
const pipe = async (
  bytes: Uint8Array,
  transform: CompressionStream | DecompressionStream,
): Promise<Uint8Array> => {
  const reader = new Blob([bytes]).stream().pipeThrough(transform).getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > MAX_UNPACKED_SIZE + 1024 * 1024) {
      await reader.cancel()
      throw new Error('The transfer is too large to unpack.')
    }
    chunks.push(value)
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer())
}

export const pack = async (items: Item[]): Promise<Payload> => {
  const entries: ManifestEntry[] = items.map(({ name, type, isText, data }) => ({
    name,
    type,
    isText,
    size: data.length,
  }))
  const manifest = new TextEncoder().encode(JSON.stringify(entries))
  const length = new Uint8Array(4)
  new DataView(length.buffer).setUint32(0, manifest.length)
  const raw = new Uint8Array(await new Blob([length, manifest, ...items.map((i) => i.data)]).arrayBuffer())
  const gzipped = await pipe(raw, new CompressionStream('gzip'))
  return gzipped.length < raw.length ? { bytes: gzipped, isGzipped: true } : { bytes: raw, isGzipped: false }
}

export const unpack = async ({ bytes, isGzipped }: Payload): Promise<Item[]> => {
  const raw = isGzipped ? await pipe(bytes, new DecompressionStream('gzip')) : bytes
  const manifestEnd = 4 + new DataView(raw.buffer).getUint32(0)
  const entries: ManifestEntry[] = JSON.parse(new TextDecoder().decode(raw.subarray(4, manifestEnd)))
  let offset = manifestEnd
  return entries.map(({ name, type, isText, size }) => {
    const data = raw.slice(offset, offset + size)
    if (data.length !== size) throw new Error('The transfer is incomplete. Scan again.')
    offset += size
    return { name: String(name), type: String(type), isText: isText === true, data }
  })
}

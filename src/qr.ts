import { encode } from 'uqr'

const QUIET_ZONE = 4

/** Renders one code, or a square grid of them, at one pixel per module. */
export const renderQr = (codes: (string | Uint8Array)[], maskPattern?: number): ImageData => {
  const grids = codes.map(
    (code) => encode(typeof code === 'string' ? code : [...code], { ecc: 'L', border: 0, maskPattern }).data,
  )
  const columns = Math.ceil(Math.sqrt(codes.length))
  const step = grids[0].length + QUIET_ZONE
  const size = columns * step + QUIET_ZONE
  const image = new ImageData(size, size)
  const pixels = new Uint32Array(image.data.buffer).fill(0xffffffff)
  grids.forEach((modules, i) => {
    const left = QUIET_ZONE + (i % columns) * step
    const top = QUIET_ZONE + Math.floor(i / columns) * step
    modules.forEach((row, y) =>
      row.forEach((isDark, x) => {
        if (isDark) pixels[(top + y) * size + left + x] = 0xff000000
      }),
    )
  })
  return image
}

const moduleCanvas = document.createElement('canvas')

/** Draws with whole device pixels per module, so the edges stay sharp. Returns that number. */
export const drawQr = (canvas: HTMLCanvasElement, image: ImageData, cssSize: number): number => {
  const ratio = window.devicePixelRatio || 1
  const scale = Math.max(1, Math.floor((cssSize * ratio) / image.width))
  const pixels = image.width * scale
  if (canvas.width !== pixels) {
    canvas.width = canvas.height = pixels
    canvas.style.width = canvas.style.height = `${pixels / ratio}px`
  }
  moduleCanvas.width = moduleCanvas.height = image.width
  moduleCanvas.getContext('2d')!.putImageData(image, 0, 0)
  const context = canvas.getContext('2d')!
  context.imageSmoothingEnabled = false
  context.drawImage(moduleCanvas, 0, 0, pixels, pixels)
  return scale
}

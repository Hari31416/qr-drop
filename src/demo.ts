import { renderQr } from './qr.ts'

const COLUMNS = 12
const ROWS = 18
const TICK_MS = 180
const CELLS_PER_TICK = 9
const HOLD_TICKS = 12

/** A small landscape: sky, sun, two hills. */
const getColor = (x: number, y: number): string => {
  if (y >= 14 - Math.round(2.2 * Math.sin((x + 1) / 3.4))) return x % 5 === 2 && y % 3 === 0 ? '#1d6b45' : '#17573a'
  if (y >= 10 - Math.round(2.4 * Math.cos((x - 2) / 3))) return '#3f9a63'
  if ((x - 8) ** 2 + (y - 4) ** 2 < 5.5) return '#ffd34e'
  return ['#8fd0ea', '#a5daee', '#bde4f1', '#d6eef3'][Math.min(3, Math.floor(y / 3))]
}

const shuffle = <T>(values: T[]): T[] => {
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[values[i], values[j]] = [values[j], values[i]]
  }
  return values
}

/** Plays codes on one canvas while a picture fills in, piece by piece, on the other. */
export const startDemo = (qr: HTMLCanvasElement, picture: HTMLCanvasElement) => {
  picture.width = COLUMNS
  picture.height = ROWS
  const context = picture.getContext('2d')!
  const cells = Array.from({ length: COLUMNS * ROWS }, (_, i) => i)
  let next = 0
  let hold = 0

  const showCode = () => {
    const image = renderQr([crypto.getRandomValues(new Uint8Array(70))], 2)
    qr.width = qr.height = image.width
    qr.getContext('2d')!.putImageData(image, 0, 0)
  }
  const fill = (count: number) => {
    for (const cell of cells.slice(next, next + count)) {
      const x = cell % COLUMNS
      const y = Math.floor(cell / COLUMNS)
      context.fillStyle = getColor(x, y)
      context.fillRect(x, y, 1, 1)
    }
    next += count
  }

  shuffle(cells)
  showCode()
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    fill(cells.length)
    return
  }
  window.setInterval(() => {
    // Hidden while a transfer runs, when every bit of speed counts
    if (document.hidden || qr.offsetParent === null) return
    showCode()
    if (next < cells.length) {
      fill(CELLS_PER_TICK)
    } else if (++hold > HOLD_TICKS) {
      hold = next = 0
      shuffle(cells)
      context.clearRect(0, 0, COLUMNS, ROWS)
    }
  }, TICK_MS)
}

import { encode } from 'uqr'
import {
  createFrameReader,
  createFrameSource,
  LAYOUTS,
  MAX_PAYLOAD_SIZE,
  type FrameSource,
  type Layout,
  type Payload,
} from './codec.ts'
import { MAX_UNPACKED_SIZE, pack, unpack, type Item } from './payload.ts'
import { loadDecoders } from './decoder.ts'
import { scanQrCodes, type CameraInfo, type ScanStats } from './scanner.ts'
import { deleteItem, getItems, saveItems, type StoredItem } from './store.ts'
import './style.css'

const STALL_MS = 4000

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const getMessage = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong. Try again.')

const formatSize = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const formatSpeed = (bytesPerSecond: number) => `${(bytesPerSecond / 1024).toFixed(1)} KB/s`

const formatDuration = (seconds: number) => {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`
  return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`
}

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') => {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  return node
}

const button = (text: string, onClick: () => void) => {
  const node = element('button', text)
  node.type = 'button'
  node.addEventListener('click', onClick)
  return node
}

const QUIET_ZONE = 4

/** Renders one code, or a square grid of them, at one pixel per module. */
const renderQr = (codes: (string | Uint8Array)[], maskPattern?: number): ImageData => {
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
const drawQr = (canvas: HTMLCanvasElement, image: ImageData, cssSize: number): number => {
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

let wakeLock: WakeLockSentinel | undefined
const keepAwake = async (isOn: boolean) => {
  await wakeLock?.release().catch(() => undefined)
  wakeLock = isOn ? await navigator.wakeLock?.request('screen').catch(() => undefined) : undefined
}

// --- Send ---

const textInput = $<HTMLTextAreaElement>('text')
const fileInput = $<HTMLInputElement>('files')
const startButton = $<HTMLButtonElement>('start')
const layoutSelect = $<HTMLSelectElement>('layout')
const customSize = $<HTMLSelectElement>('custom-size')
const customCount = $<HTMLSelectElement>('custom-count')
const speedSelect = $<HTMLSelectElement>('speed')
const qrCanvas = $<HTMLCanvasElement>('qr')

let files: File[] = []
let payload: Payload | undefined
let source: FrameSource | undefined
let frameNumber = 0
let frameTimer = 0

const renderFiles = () => {
  $('file-list').replaceChildren(
    ...files.map((file) => {
      const row = element('li')
      const remove = button('Remove', () => {
        files = files.filter((other) => other !== file)
        renderFiles()
      })
      remove.setAttribute('aria-label', `Remove ${file.name}`)
      row.append(element('span', file.name, 'name'), element('span', formatSize(file.size), 'muted'), remove)
      return row
    }),
  )
  startButton.disabled = files.length === 0 && textInput.value === ''
}

const addFiles = (added: Iterable<File>) => {
  files.push(...added)
  $('send-error').textContent = ''
  renderFiles()
}

const getLayout = (): Layout =>
  layoutSelect.value === 'custom'
    ? { frameSize: Number(customSize.value), codesPerScreen: Number(customCount.value) }
    : LAYOUTS[layoutSelect.value as keyof typeof LAYOUTS]

const WARNING_CHECK_MS = 2000
let shownFrames = 0
let shownSince = 0

/** Says so when this device cannot show the chosen settings properly. */
const checkDisplay = (pixelsPerModule: number) => {
  shownFrames++
  const elapsed = performance.now() - shownSince
  if (elapsed < WARNING_CHECK_MS) return
  const rate = (shownFrames * 1000) / elapsed
  shownFrames = 0
  shownSince = performance.now()
  const warnings = []
  if (rate < Number(speedSelect.value) * 0.85) {
    warnings.push(`This device only manages ${Math.round(rate)} per second with these settings.`)
  }
  if (pixelsPerModule < 2) {
    warnings.push('The squares are only one pixel wide. Enlarge the code, or choose fewer or smaller codes.')
  }
  $('send-warning').textContent = warnings.join(' ')
}

const renderNextFrame = (from: FrameSource): ImageData => {
  const count = from.blockCount === 1 ? 1 : getLayout().codesPerScreen
  const frames = Array.from({ length: count }, (_, i) => from.getFrame(frameNumber + i))
  frameNumber += count
  // A fixed mask skips trying all eight for every frame. A single code has time to pick the best
  // one, which matters because short text is mostly padding and can turn into stripes.
  return renderQr(frames, from.blockCount === 1 ? undefined : 2)
}

/** Shows an image that is ready, then prepares the next one while this one is on screen. */
const showFrame = (image: ImageData, dueAt: number) => {
  if (!source) return
  const isEnlarged = document.body.classList.contains('enlarged')
  const controlsHeight = 190
  const size = isEnlarged
    ? Math.min(window.innerWidth, window.innerHeight)
    : Math.min($('sending').clientWidth, Math.max(240, window.innerHeight - controlsHeight))
  const pixelsPerModule = drawQr(qrCanvas, image, size)
  if (source.blockCount === 1) return
  checkDisplay(pixelsPerModule)
  const next = renderNextFrame(source)
  // Aim at a steady beat, but do not rush to catch up after a pause
  const nextDueAt = Math.max(dueAt + 1000 / Number(speedSelect.value), performance.now())
  frameTimer = window.setTimeout(() => showFrame(next, nextDueAt), nextDueAt - performance.now())
}

const describeTransfer = () => {
  if (!source || !payload) return
  const { blockCount } = source
  const seconds = blockCount / getLayout().codesPerScreen / Number(speedSelect.value)
  const size = formatSize(payload.bytes.length)
  $('send-status').textContent =
    blockCount === 1
      ? `${size}, one code. Scan it with the other device.`
      : `${size} in ${blockCount} codes, at least ${formatDuration(seconds)} at ${formatSpeed(payload.bytes.length / seconds)}. ` +
        'Keeps playing until you stop it. Tap the code to enlarge it, and again to go back.'
}

const startFrames = async () => {
  if (!payload) return
  const { frameSize, codesPerScreen } = getLayout()
  const next = await createFrameSource(payload, frameSize, codesPerScreen)
  if (!payload) return
  // With the same blocks the receiver keeps its progress, so carry on from here
  if (next.blockCount !== source?.blockCount) frameNumber = 0
  source = next
  describeTransfer()
  $('send-warning').textContent = ''
  shownFrames = 0
  shownSince = performance.now()
  window.clearTimeout(frameTimer)
  showFrame(renderNextFrame(source), performance.now())
}

const startSending = async () => {
  startButton.disabled = true
  try {
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_UNPACKED_SIZE) {
      throw new Error(`Too large. QR codes can carry up to ${formatSize(MAX_PAYLOAD_SIZE)} after compression.`)
    }
    const items: Item[] = await Promise.all(
      files.map(async (file) => ({
        name: file.name,
        type: file.type,
        isText: false,
        data: new Uint8Array(await file.arrayBuffer()),
      })),
    )
    if (textInput.value !== '') {
      const data = new TextEncoder().encode(textInput.value)
      items.unshift({ name: 'text.txt', type: 'text/plain', isText: true, data })
    }
    const packed = await pack(items)
    if (packed.bytes.length > MAX_PAYLOAD_SIZE) {
      const size = formatSize(packed.bytes.length)
      throw new Error(`This is ${size} after compression. The limit is ${formatSize(MAX_PAYLOAD_SIZE)}.`)
    }
    payload = packed
    $('send-error').textContent = ''
    $('compose').hidden = true
    $('sending').hidden = false
    await startFrames()
    void keepAwake(true)
  } catch (error) {
    $('send-error').textContent = getMessage(error)
  } finally {
    startButton.disabled = false
  }
}

const stopSending = () => {
  if (!payload) return
  window.clearTimeout(frameTimer)
  payload = source = undefined
  document.body.classList.remove('enlarged')
  $('compose').hidden = false
  $('sending').hidden = true
  void keepAwake(false)
}

textInput.addEventListener('input', renderFiles)
fileInput.addEventListener('change', () => {
  addFiles(fileInput.files ?? [])
  fileInput.value = ''
})
startButton.addEventListener('click', () => void startSending())
$('stop').addEventListener('click', stopSending)
layoutSelect.addEventListener('change', () => {
  $('custom').hidden = layoutSelect.value !== 'custom'
  void startFrames()
})
customSize.addEventListener('change', () => void startFrames())
customCount.addEventListener('change', () => void startFrames())
speedSelect.addEventListener('change', describeTransfer)
const redrawStill = () => {
  if (source?.blockCount === 1) showFrame(renderNextFrame(source), performance.now())
}
window.addEventListener('resize', redrawStill)
const setEnlarged = (isEnlarged: boolean) => {
  document.body.classList.toggle('enlarged', isEnlarged)
  redrawStill()
}
document.addEventListener('click', (event) => {
  // While enlarged, a click anywhere goes back
  if (document.body.classList.contains('enlarged')) setEnlarged(false)
  else if ($('enlarge').contains(event.target as Node)) setEnlarged(true)
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && document.body.classList.contains('enlarged')) setEnlarged(false)
})

// Dragged text is left alone, so it can still be dropped into the text box
const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false
document.addEventListener('dragover', (event) => {
  if (hasFiles(event)) event.preventDefault()
})
document.addEventListener('drop', (event) => {
  if (!hasFiles(event)) return
  event.preventDefault()
  if (!payload && event.dataTransfer?.files.length) {
    location.hash = 'send'
    addFiles(event.dataTransfer.files)
  }
})
document.addEventListener('paste', (event) => {
  if (!payload && !$('send').hidden && event.clipboardData?.files.length) {
    event.preventDefault()
    addFiles(event.clipboardData.files)
  }
})

$('page-link').addEventListener('toggle', () => {
  drawQr($<HTMLCanvasElement>('page-qr'), renderQr([`${location.href.split('#')[0]}#receive`]), 240)
})

// --- Receive ---

const scanButton = $<HTMLButtonElement>('scan')
const progressBar = $<HTMLProgressElement>('progress')
const reader = createFrameReader()
const cameraSelect = $<HTMLSelectElement>('camera-choice')
const fastCheckbox = $<HTMLInputElement>('fast')
const CAMERA_KEY = 'qr-drop-camera'
let scan: AbortController | undefined
let scanDone = Promise.resolve()
/** Items that could not be written to browser storage, for example in private browsing. */
let unsaved: StoredItem[] = []
let previewUrls: string[] = []

const download = (item: Item) => {
  // Pages on this host share an origin, so never hand the browser something it could open as a page
  const canRunScripts = /html|xml|svg|javascript/i.test(item.type)
  const type = canRunScripts || !item.type ? 'application/octet-stream' : item.type
  const url = URL.createObjectURL(new Blob([item.data], { type }))
  const link = element('a')
  link.href = url
  link.download = item.name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

const renderItem = (item: StoredItem) => {
  const row = element('li')
  const actions = element('div', '', 'actions')
  if (item.isText) {
    const text = new TextDecoder().decode(item.data)
    row.append(element('pre', text))
    const copy = button('Copy', () => {
      navigator.clipboard.writeText(text).then(
        () => (copy.textContent = 'Copied'),
        () => (copy.textContent = 'Copy failed'),
      )
    })
    actions.append(copy)
  } else {
    if (item.type.startsWith('image/')) {
      const image = element('img')
      image.src = URL.createObjectURL(new Blob([item.data], { type: item.type }))
      image.alt = ''
      image.addEventListener('error', () => image.remove())
      previewUrls.push(image.src)
      row.append(image)
    }
    row.append(element('span', item.name, 'name'))
  }
  const time = new Date(item.receivedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
  row.append(element('span', `${formatSize(item.data.length)}, ${time}`, 'muted'))
  actions.append(
    button('Download', () => download(item)),
    button('Delete', () => {
      unsaved = unsaved.filter((other) => other !== item)
      void (item.id < 0 ? Promise.resolve() : deleteItem(item.id)).then(renderItems, showReceiveError)
    }),
  )
  row.append(actions)
  return row
}

const renderItems = async () => {
  const saved = await getItems().catch(() => [])
  previewUrls.forEach((url) => URL.revokeObjectURL(url))
  previewUrls = []
  const items = [...unsaved, ...saved]
  $('received').hidden = items.length === 0
  $('items').replaceChildren(...items.map(renderItem))
}

const showReceiveError = (error: unknown) => {
  $('receive-error').textContent = getMessage(error)
}

const receive = async (items: Item[]) => {
  try {
    await saveItems(items)
  } catch {
    unsaved = [...items.map((item, i) => ({ ...item, id: -Date.now() - i, receivedAt: Date.now() })), ...unsaved]
    showReceiveError(new Error('This browser would not store the files. Download them before you close the page.'))
  }
  await renderItems()
}

const readSavedCamera = () => {
  try {
    return localStorage.getItem(CAMERA_KEY) ?? ''
  } catch {
    return ''
  }
}
let cameraId = readSavedCamera()

const showCameraOptions = async ({ deviceId, frameRate, canBeFast }: CameraInfo) => {
  // Offer the smaller image only when the larger one did not come with 60 fps
  $('fast-option').hidden = !fastCheckbox.checked && (frameRate > 50 || !canBeFast)
  // Browsers hide the camera names until access is granted, so this can only run now
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => [])
  const cameras = devices.filter((device) => device.kind === 'videoinput' && device.deviceId)
  cameraSelect.replaceChildren(
    ...cameras.map((camera, i) => new Option(camera.label || `Camera ${i + 1}`, camera.deviceId)),
  )
  cameraSelect.value = deviceId
  $('camera-option').hidden = cameras.length < 2
}

const runScan = async () => {
  const controller = new AbortController()
  scan = controller
  scanButton.hidden = true
  $('scanning').hidden = false
  $('receive-error').textContent = ''
  $('receive-summary').textContent = ''
  $('receive-stats').textContent = ''
  $('receive-status').textContent = 'Point the camera at the code. Fit the whole code in the square.'
  progressBar.hidden = true
  void keepAwake(true)

  let camera: CameraInfo | undefined
  let lastNewAt = Date.now()
  let hasStarted = false
  let firstCode: { at: number; received: number } | undefined
  const stats: ScanStats = { cameraFrames: 0, checkedFrames: 0 }
  let newCodes = 0
  let last = { at: Date.now(), ...stats, newCodes }
  const statusTimer = window.setInterval(() => {
    const now = { at: Date.now(), ...stats, newCodes }
    const perSecond = (key: 'cameraFrames' | 'checkedFrames' | 'newCodes') =>
      Math.round(((now[key] - last[key]) * 1000) / (now.at - last.at))
    $('receive-stats').textContent =
      `Each second: ${perSecond('cameraFrames')} camera frames, ${perSecond('checkedFrames')} checked, ` +
      `${perSecond('newCodes')} new codes`
    if (camera) {
      const { width, height, frameRate, isFocusHeld } = camera
      $('camera-info').textContent =
        `Camera: ${width} × ${height} at ${Math.round(frameRate)} fps` + (isFocusHeld() ? ', focus held' : '')
    }
    last = now
    if (Date.now() - lastNewAt < STALL_MS) return
    $('receive-status').textContent = hasStarted
      ? 'No new codes. Hold steady and fit the whole code in the square. What you have so far is kept.'
      : 'No code found yet. Move closer or further away, or choose Easy to scan on the sending device.'
  }, 1000)

  try {
    let items: Item[] | undefined
    await scanQrCodes(
      $<HTMLVideoElement>('camera'),
      { deviceId: cameraId, isFast: fastCheckbox.checked },
      (info) => {
        camera = info
        void showCameraOptions(info)
      },
      async (bytes) => {
        const progress = await reader.add(bytes)
        if (!progress?.isNew) return progress?.codesPerScreen
        newCodes++
        const { received, total, blockSize } = progress
        lastNewAt = Date.now()
        hasStarted = true
        if (!firstCode || firstCode.received > received) firstCode = { at: lastNewAt, received }
        progressBar.hidden = false
        progressBar.max = total
        progressBar.value = received
        const rate = (received - firstCode.received) / ((lastNewAt - firstCode.at) / 1000)
        const remaining = rate > 0 && received - firstCode.received > 4 ? (total - received) / rate : undefined
        $('receive-status').textContent =
          `${Math.floor((received / total) * 100)}% of ${formatSize(total * blockSize)}` +
          (remaining === undefined ? '' : `, ${formatSpeed(rate * blockSize)}, about ${formatDuration(remaining)} left`)
        if (progress.payload) {
          items = await unpack(progress.payload)
          const seconds = (lastNewAt - firstCode.at) / 1000
          if (seconds > 1 && firstCode.received === 1) {
            const size = progress.payload.bytes.length
            $('receive-summary').textContent =
              `Received ${formatSize(size)} in ${formatDuration(seconds)}, ${formatSpeed(size / seconds)}.`
          }
          controller.abort()
        }
        return progress.codesPerScreen
      },
      stats,
      controller.signal,
    )
    if (items) {
      await receive(items)
      navigator.vibrate?.(100)
      $('received').scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  } catch (error) {
    showReceiveError(error)
  } finally {
    window.clearInterval(statusTimer)
    if (scan === controller) {
      scan = undefined
      scanButton.hidden = false
      $('scanning').hidden = true
      void keepAwake(false)
    }
  }
}

const startScan = () => {
  scanDone = runScan()
}

const stopScan = () => scan?.abort()

/** Phones open one camera at a time, so the old one has to close first. Progress is kept. */
const restartScan = async () => {
  const previous = scan
  if (!previous) return
  // Leaves the panel open while the cameras swap
  scan = undefined
  previous.abort()
  await scanDone
  if (!scan && !$('receive').hidden && !document.hidden) startScan()
}

scanButton.addEventListener('click', startScan)
cameraSelect.addEventListener('change', () => {
  cameraId = cameraSelect.value
  try {
    localStorage.setItem(CAMERA_KEY, cameraId)
  } catch {
    // Private browsing: the choice lasts until the page closes
  }
  void restartScan()
})
fastCheckbox.addEventListener('change', () => void restartScan())
$('stop-scan').addEventListener('click', stopScan)

// --- Page ---

const showView = () => {
  const view = location.hash === '#receive' ? 'receive' : 'send'
  for (const name of ['send', 'receive']) {
    $(name).hidden = name !== view
    const link = document.querySelector(`nav a[href="#${name}"]`)!
    if (name === view) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  if (view === 'send') stopScan()
  else stopSending()
}

window.addEventListener('hashchange', showView)
document.addEventListener('visibilitychange', () => {
  // Phones cut the camera and the wake lock when the page goes to the background
  if (document.hidden) stopScan()
  else if (payload) void keepAwake(true)
})

showView()
renderFiles()
void renderItems()
window.setTimeout(() => void loadDecoders().catch(() => undefined), 500)

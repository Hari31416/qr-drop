import { encode } from 'uqr'
import {
  createFrameReader,
  createFrameSource,
  FRAME_SIZES,
  MAX_PAYLOAD_SIZE,
  type Density,
  type FrameSource,
  type Payload,
} from './codec.ts'
import { MAX_UNPACKED_SIZE, pack, unpack, type Item } from './payload.ts'
import { loadDecoder, scanQrCodes } from './scanner.ts'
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

/** Draws with whole device pixels per module, so the edges stay sharp. */
const drawQr = (canvas: HTMLCanvasElement, data: string | Uint8Array, cssSize: number, maskPattern?: number) => {
  const { data: modules, size } = encode(typeof data === 'string' ? data : [...data], {
    ecc: 'L',
    border: 4,
    maskPattern,
  })
  const ratio = window.devicePixelRatio || 1
  const scale = Math.max(1, Math.floor((cssSize * ratio) / size))
  const pixels = size * scale
  if (canvas.width !== pixels) {
    canvas.width = canvas.height = pixels
    canvas.style.width = canvas.style.height = `${pixels / ratio}px`
  }
  const context = canvas.getContext('2d')!
  context.fillStyle = '#fff'
  context.fillRect(0, 0, pixels, pixels)
  context.fillStyle = '#000'
  modules.forEach((row, y) =>
    row.forEach((isDark, x) => {
      if (isDark) context.fillRect(x * scale, y * scale, scale, scale)
    }),
  )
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
const densitySelect = $<HTMLSelectElement>('density')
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

const showFrame = () => {
  window.clearTimeout(frameTimer)
  if (!source) return
  const controlsHeight = 190
  const size = Math.min($('sending').clientWidth, Math.max(240, window.innerHeight - controlsHeight))
  // A fixed mask skips trying all eight for every frame
  drawQr(qrCanvas, source.getFrame(frameNumber), size, 2)
  if (source.blockCount === 1) return
  frameNumber++
  frameTimer = window.setTimeout(showFrame, 1000 / Number(speedSelect.value))
}

const describeTransfer = () => {
  if (!source || !payload) return
  const { blockCount } = source
  const seconds = blockCount / Number(speedSelect.value)
  const size = formatSize(payload.bytes.length)
  $('send-status').textContent =
    blockCount === 1
      ? `${size}, one code. Scan it with the other device.`
      : `${size} in ${blockCount} codes, at least ${formatDuration(seconds)} at ${formatSpeed(payload.bytes.length / seconds)}. ` +
        'Keeps playing until you stop it.'
}

const startFrames = async () => {
  if (!payload) return
  source = await createFrameSource(payload, FRAME_SIZES[densitySelect.value as Density])
  frameNumber = 0
  describeTransfer()
  showFrame()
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
densitySelect.addEventListener('change', () => void startFrames())
speedSelect.addEventListener('change', describeTransfer)
window.addEventListener('resize', () => {
  if (source?.blockCount === 1) showFrame()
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
  drawQr($<HTMLCanvasElement>('page-qr'), `${location.href.split('#')[0]}#receive`, 240)
})

// --- Receive ---

const scanButton = $<HTMLButtonElement>('scan')
const progressBar = $<HTMLProgressElement>('progress')
const reader = createFrameReader()
let scan: AbortController | undefined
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

const startScan = async () => {
  const controller = new AbortController()
  scan = controller
  scanButton.hidden = true
  $('scanning').hidden = false
  $('receive-error').textContent = ''
  $('receive-status').textContent = 'Point the camera at the code. Fit the whole code in the square.'
  progressBar.hidden = true
  void keepAwake(true)

  let lastNewAt = Date.now()
  let hasStarted = false
  let firstCode: { at: number; received: number } | undefined
  const stallTimer = window.setInterval(() => {
    if (Date.now() - lastNewAt < STALL_MS) return
    $('receive-status').textContent = hasStarted
      ? 'No new codes. Hold steady and fit the whole code in the square. What you have so far is kept.'
      : 'No code found yet. Move closer or further away, or choose Easy to scan on the sending device.'
  }, 1000)

  try {
    let items: Item[] | undefined
    await scanQrCodes(
      $<HTMLVideoElement>('camera'),
      async (bytes) => {
        const progress = await reader.add(bytes)
        if (!progress?.isNew) return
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
          controller.abort()
        }
      },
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
    window.clearInterval(stallTimer)
    if (scan === controller) {
      scan = undefined
      scanButton.hidden = false
      $('scanning').hidden = true
      void keepAwake(false)
    }
  }
}

const stopScan = () => scan?.abort()

scanButton.addEventListener('click', () => void startScan())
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
window.setTimeout(() => void loadDecoder().catch(() => undefined), 500)

/** The focus settings are missing from the TypeScript definitions. */
interface FocusSettings {
  focusMode?: string
  focusDistance?: number
}

const CHECK_MS = 1000
/** Share of checked frames that must contain a readable code before the focus is worth holding. */
const GOOD_SHARE = 0.3
/** A hold that turns bad this quickly was itself the problem. */
const TRIAL_MS = 3500
const COOLDOWN_MS = 3000

/**
 * Holds the focus while codes read well, and lets the camera refocus when they stop. Browsers differ
 * in how a hold behaves, so it moves on to another way if one makes reading worse, then gives up.
 */
export const createFocusKeeper = (track: MediaStreamTrack) => {
  const capabilities = (track.getCapabilities?.() ?? {}) as { focusMode?: string[] }
  const modes = capabilities.focusMode ?? []
  const apply = (settings: FocusSettings) =>
    track.applyConstraints({ advanced: [settings as MediaTrackConstraintSet] })
  const refocus = () => apply({ focusMode: 'continuous' }).catch(() => undefined)

  const holds: (() => FocusSettings | undefined)[] = []
  if (modes.includes('continuous') && modes.includes('manual')) {
    holds.push(
      () => {
        const { focusDistance } = track.getSettings() as FocusSettings
        return focusDistance ? { focusMode: 'manual', focusDistance } : undefined
      },
      () => ({ focusMode: 'manual' }),
    )
  }
  if (modes.includes('continuous') && modes.includes('single-shot')) {
    holds.push(() => ({ focusMode: 'single-shot' }))
  }
  if (modes.includes('continuous')) void refocus()

  let checked = 0
  let readable = 0
  let bestShare = 0
  let badChecks = 0
  let resumeAt = 0
  let held: { share: number; at: number } | undefined
  let isApplying = false

  const update = async () => {
    if (isApplying || track.readyState !== 'live' || checked < 5) return
    const share = readable / checked
    checked = readable = 0
    const now = performance.now()

    if (held) {
      badChecks = share < held.share / 2 ? badChecks + 1 : 0
      if (badChecks < 2) return
      if (now - held.at < TRIAL_MS) holds.shift()
      held = undefined
      badChecks = 0
      resumeAt = now + COOLDOWN_MS
      isApplying = true
      await refocus()
    } else {
      bestShare = Math.max(bestShare * 0.95, share)
      if (holds.length === 0 || now < resumeAt || share < GOOD_SHARE || share < bestShare * 0.8) return
      const settings = holds[0]()
      if (!settings) {
        holds.shift()
        return
      }
      isApplying = true
      try {
        await apply(settings)
        held = { share, at: performance.now() }
      } catch {
        holds.shift()
        await refocus()
      }
    }
    // Frames taken while the lens was moving say nothing about the new setting
    checked = readable = 0
    isApplying = false
  }
  const timer = window.setInterval(() => void update(), CHECK_MS)

  return {
    addFrame: (isReadable: boolean) => {
      checked++
      if (isReadable) readable++
    },
    isHeld: () => held !== undefined,
    stop: () => window.clearInterval(timer),
  }
}

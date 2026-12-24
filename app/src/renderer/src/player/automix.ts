import type { TrackSound } from '../api/types'

/** How one song gives way to the next. Times in seconds of each song. */
export interface MixPlan {
  /** Where the outgoing song starts to fade. */
  at: number
  /** Where the incoming song starts. */
  startAt: number
  seconds: number
  /** Speed of the incoming song during the mix, so that both beat together (1 = its own). */
  rate: number
  /** Seconds between beats of the outgoing song when they beat together, else 0. */
  beat: number
}

/** Beyond this the change of speed is noticeable. */
const MAX_STRETCH = 0.06
const MIN_MIX_S = 3
const MAX_MIX_S = 12
/** Songs that don't match cross quickly. */
const PLAIN_MIX_S = 2.5

/** Steps between two keys in the wheel DJs use ("8A"): 0 or 1 sound well together. */
export function keySteps(a: string, b: string): number {
  const [na, nb] = [parseInt(a, 10), parseInt(b, 10)]
  const around = Math.abs(na - nb) % 12
  return Math.min(around, 12 - around) + (a.at(-1) === b.at(-1) ? 0 : 1)
}

/** What `b` has to be sped up to beat with `a`; half and double time are the same beat. */
export function tempoRatio(a: number, b: number): number {
  const octave = Math.round(Math.log2(a / b))
  return a / (b * 2 ** octave)
}

/** null when it isn't known how they sound, or they are too short to overlap. */
export function planMix(a: TrackSound | undefined, b: TrackSound | undefined): MixPlan | null {
  if (!a || !b) return null
  const end = a.end / 1000
  const start = b.start / 1000
  if (end < 30 || b.end / 1000 - start < 30) return null
  const ending = end - a.outro / 1000

  if (a.bpm && b.bpm && a.beatOut !== undefined && b.beatIn !== undefined) {
    const rate = tempoRatio(a.bpm, b.bpm)
    const clash = a.key !== undefined && b.key !== undefined && keySteps(a.key, b.key) > 1
    if (Math.abs(rate - 1) <= MAX_STRETCH) {
      const beat = 60 / a.bpm
      // Long over an ending that fades by itself, short over one that is still singing or out of tune.
      let beats = clash ? 4 : ending >= 16 * beat ? 16 : ending >= 6 * beat ? 8 : 4
      while (beats * beat > MAX_MIX_S) beats /= 2
      while (beats * beat < MIN_MIX_S) beats *= 2
      const last = Math.min(a.beatOut / 1000, end)
      return { at: last - beats * beat, startAt: b.beatIn / 1000, seconds: beats * beat, rate, beat }
    }
  }
  const seconds = Math.min(PLAIN_MIX_S, Math.max(1, ending || PLAIN_MIX_S))
  return { at: end - seconds, startAt: start, seconds, rate: 1, beat: 0 }
}

/**
 * How far the incoming song is from beating with the outgoing one, in seconds of the incoming one: what it has to
 * gain (positive) or lose. `elapsed`: how long the outgoing song is into the mix.
 */
export function beatError(plan: MixPlan, elapsed: number, position: number): number {
  const beat = plan.beat * plan.rate
  if (!beat) return 0
  const off = (elapsed * plan.rate - (position - plan.startAt)) % beat
  return off > beat / 2 ? off - beat : off < -beat / 2 ? off + beat : off
}

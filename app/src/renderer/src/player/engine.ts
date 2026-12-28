/**
 * Dual-deck audio engine.
 *  - The standby deck preloads the next track so transitions are gapless.
 *  - Optional crossfade between decks.
 *  - Web Audio graph: decks -> master gain -> 10-band equalizer (bypassed when off) -> analyser -> output.
 *    The analyser drives the visualizer. Requires CORS on the stream (the Nocturne server sends it); if a
 *    server doesn't, we transparently fall back to plain playback (no equalizer, no visualizer).
 *  - iOS silences Web Audio when the screen locks or the app leaves the front, but not an <audio> of its own:
 *    in `direct` mode one element plays every track (iOS may not let another one start by itself) and the graph only
 *    exists while an equalizer curve or the stem mixer need it.
 */

import { t } from '../i18n'
import { DEFAULT_EQ, isFlat, type EqState } from '../lib/eq'
import { beatError, type MixPlan } from './automix'
import { EqGraph } from './eqGraph'

export interface EngineEvents {
  onTime?(current: number, duration: number): void
  onPlaying?(): void
  onPause?(): void
  onWaiting?(): void
  onEnded?(): void
  onError?(message: string): void
  onReactiveChange?(reactive: boolean): void
}

export interface EngineOptions {
  createAudio?: () => HTMLAudioElement
  AudioContextCtor?: typeof AudioContext | null
  /** Short fades on play/pause avoid clicks. */
  microFadeSec?: number
  /** Play straight from an <audio> element (iOS, browsers and app): sound with the screen locked, no crossfade or analyser. */
  direct?: boolean
}

interface Deck {
  el: HTMLAudioElement
  key: string | null
  url: string | null
  source: MediaElementAudioSourceNode | null
  gain: GainNode | null
  fade: number
  /** Brings the song to the common volume (linear). */
  level: number
  fadeTimer: ReturnType<typeof setInterval> | null
  ready: boolean
}

type DeckEvent = 'timeupdate' | 'durationchange' | 'playing' | 'pause' | 'waiting' | 'ended' | 'error' | 'canplay'
const DECK_EVENTS: DeckEvent[] = ['timeupdate', 'durationchange', 'playing', 'pause', 'waiting', 'ended', 'error', 'canplay']

function mediaErrorMessage(el: HTMLAudioElement): string {
  switch (el.error?.code) {
    case 2: return t('playerr.network')
    case 3: return t('playerr.decode')
    case 4: return t('playerr.unsupported')
    default: return t('playerr.failed')
  }
}

/** How long an output may take to wake up, and to show that it is sounding. */
const WAKE_MS = 1500
const STALL_MS = 3000
/** How much of the analyser's last reading stays in the next one, a sixtieth of a second later. */
const SMOOTHING = 0.78

function evenCurve(from: number, to: number): Float32Array {
  return Float32Array.from({ length: 33 }, (_, i) => {
    const angle = (i / 32) * (Math.PI / 2)
    return to > from ? from + (to - from) * Math.sin(angle) : to + (from - to) * Math.cos(angle)
  })
}

/** Whether a touch of the user is being handled; undefined when the browser does not say. */
function userGesture(): boolean | undefined {
  return (navigator as { userActivation?: { isActive: boolean } }).userActivation?.isActive
}

/** Tells iOS this is a music player, not page effects: Web Audio then ignores the silent switch. */
function declarePlayback(): void {
  const session = (navigator as { audioSession?: { type: string } }).audioSession
  if (session) session.type = 'playback'
}

export class AudioEngine {
  private decks: [Deck, Deck]
  private active = 0
  private ctx: AudioContext | null = null
  private master: GainNode | null = null
  /** Created on first use by the stem mixer: decks -> mainBus -> master, silenced while the mixer is the audible source. */
  private mainBus: GainNode | null = null
  /** Where the stem mixer comes in: at the level of the song it replaces. */
  private mixerBus: GainNode | null = null
  /** The context that has been seen to sound: if it stops answering, its output is broken. */
  private sounded: AudioContext | null = null
  private mainMuted = false
  private analyser: AnalyserNode | null = null
  private analysedAt = 0
  private eqGraph: EqGraph | null = null
  private eq: EqState = { ...DEFAULT_EQ, gains: [...DEFAULT_EQ.gains] }
  private volume = 1
  private reactiveMode: boolean
  private probingPlain = false
  private transitioning = false
  private playToken = 0
  private readonly createAudio: () => HTMLAudioElement
  private readonly Ctx: typeof AudioContext | null
  private readonly microFade: number
  private readonly direct: boolean
  /** The stem mixer joined the graph. */
  private mixing = false
  /** Direct mode: the next track, whose address is known but which is not loaded anywhere. */
  private upcoming: string | null = null
  private listeners = new Map<HTMLAudioElement, Array<[string, EventListener]>>()

  constructor(private readonly events: EngineEvents = {}, opts: EngineOptions = {}) {
    this.createAudio = opts.createAudio ?? (() => new Audio())
    this.Ctx = opts.AudioContextCtor === undefined
      ? ((globalThis as { AudioContext?: typeof AudioContext }).AudioContext ?? null)
      : opts.AudioContextCtor
    this.microFade = opts.microFadeSec ?? 0.12
    this.direct = opts.direct === true
    this.reactiveMode = this.Ctx !== null
    this.decks = [this.makeDeck(), this.makeDeck()]
    if (this.direct && typeof document !== 'undefined') {
      document.addEventListener('click', this.wake)
      document.addEventListener('visibilitychange', this.wake)
    }
  }

  get reactive(): boolean {
    return this.reactiveMode && this.analyser !== null
  }

  get currentTime(): number {
    return this.deck().el.currentTime || 0
  }

  get duration(): number {
    const d = this.deck().el.duration
    return Number.isFinite(d) ? d : 0
  }

  get paused(): boolean {
    return this.deck().el.paused
  }

  get currentKey(): string | null {
    return this.deck().key
  }

  get isTransitioning(): boolean {
    return this.transitioning
  }

  get canCrossfade(): boolean {
    return !this.direct
  }

  /** Playing from the bare element, where iOS ignores the volume: no fades. */
  private get bare(): boolean {
    return this.direct && !this.ctx
  }

  /** Something needs the graph (always, out of direct mode). The equalizer comes on but flat: that is not a reason. */
  private get wantsGraph(): boolean {
    const shaped = this.eq.enabled && (this.eq.preamp !== 0 || !isFlat(this.eq.gains))
    return !this.direct || shaped || this.mixing
  }

  private deck(i = this.active): Deck {
    return this.decks[i]!
  }

  private standbyIndex(): number {
    return this.active === 0 ? 1 : 0
  }

  private makeDeck(): Deck {
    const el = this.createAudio()
    el.preload = 'auto'
    if (this.reactiveMode) el.crossOrigin = 'anonymous'
    const deck: Deck = { el, key: null, url: null, source: null, gain: null, fade: 1, level: 1, fadeTimer: null, ready: false }
    const bound: Array<[string, EventListener]> = []
    for (const type of DECK_EVENTS) {
      const fn = (): void => this.handle(deck, type)
      el.addEventListener(type, fn)
      bound.push([type, fn])
    }
    this.listeners.set(el, bound)
    if (this.ctx) this.connect(deck)
    return deck
  }

  private disposeDeck(deck: Deck): void {
    if (deck.fadeTimer) clearInterval(deck.fadeTimer)
    for (const [type, fn] of this.listeners.get(deck.el) ?? []) deck.el.removeEventListener(type, fn)
    this.listeners.delete(deck.el)
    deck.el.pause()
    deck.el.removeAttribute('src')
    try {
      deck.el.load()
    } catch {
      /* jsdom */
    }
    deck.source?.disconnect()
    deck.gain?.disconnect()
  }

  /** Lazily creates the audio graph (must follow a user gesture in browsers). */
  private ensureGraph(): void {
    if (!this.reactiveMode || this.ctx || !this.Ctx) return
    // Without a gesture iOS would not start it, and an element that joins it goes silent: `wake` tries again.
    if (!this.wantsGraph || (this.direct && userGesture() === false)) return
    try {
      if (this.direct) declarePlayback()
      this.ctx = new this.Ctx({ latencyHint: 'playback' })
      this.master = this.ctx.createGain()
      this.master.gain.value = this.volume
      this.analyser = this.ctx.createAnalyser()
      this.analyser.fftSize = 2048
      this.analyser.smoothingTimeConstant = SMOOTHING
      this.analysedAt = 0
      this.analyser.connect(this.ctx.destination)
      for (const d of this.decks) this.connect(d)
      // master -> equalizer -> analyser (the equalizer wires itself around the filters while disabled).
      this.eqGraph = new EqGraph(this.ctx, this.master, this.analyser)
      this.eqGraph.apply(this.eq)
      this.events.onReactiveChange?.(true)
    } catch {
      this.ctx = null
      this.master = null
      this.mainBus = null
      this.analyser = null
      this.eqGraph = null
      this.reactiveMode = false
      // Without an analyser there is no reason to demand CORS from the stream.
      for (const d of this.decks) d.el.crossOrigin = null
    }
  }

  /** Direct mode: starts the graph if something needs it, also when iOS interrupted it. */
  private joinGraph(): void {
    if (!this.wantsGraph || !this.deck().url) return
    this.ensureGraph()
    if (this.ctx && this.ctx.state !== 'running') void this.ctx.resume().catch(() => undefined)
  }

  /**
   * Direct mode: leaves the graph once nothing needs it, going on where the track was. An element cannot be taken out
   * of a graph, so there is a new one, and iOS only lets it play from a gesture: without one the graph stays.
   */
  private leaveGraph(): void {
    if (!this.ctx || this.wantsGraph || userGesture() !== true) return
    const { key, url, el } = this.deck()
    const autoplay = !el.paused
    const startAt = el.currentTime
    this.closeGraph()
    this.rebuild(true)
    if (key && url) this.load(key, url, { autoplay, startAt })
  }

  /** Direct mode: a touch, or coming back to the page, is when iOS lets the graph be joined or left. */
  private readonly wake = (): void => {
    this.joinGraph()
    this.leaveGraph()
  }

  private connect(deck: Deck): void {
    if (!this.ctx || !this.master || deck.source) return
    deck.source = this.ctx.createMediaElementSource(deck.el)
    deck.gain = this.ctx.createGain()
    deck.gain.gain.value = deck.fade * deck.level
    deck.source.connect(deck.gain)
    deck.gain.connect(this.mainBus ?? this.master)
    deck.el.volume = 1
    deck.el.muted = false
  }

  private applyElementVolume(deck: Deck): void {
    if (deck.gain) return
    deck.el.volume = Math.min(1, Math.max(0, this.volume * deck.fade * deck.level))
    if (this.direct) deck.el.muted = this.volume === 0 // iOS ignores `volume`, but not this
  }

  /** `even`: keeps the power constant while another deck does the opposite, instead of dipping in the middle. */
  private setFade(deck: Deck, target: number, seconds: number, even = false): Promise<void> {
    if (deck.fadeTimer) {
      clearInterval(deck.fadeTimer)
      deck.fadeTimer = null
    }
    const from = deck.fade
    deck.fade = target
    if (seconds <= 0) {
      if (deck.gain && this.ctx) {
        deck.gain.gain.cancelScheduledValues(this.ctx.currentTime)
        deck.gain.gain.setValueAtTime(target * deck.level, this.ctx.currentTime)
      }
      this.applyElementVolume(deck)
      return Promise.resolve()
    }
    if (deck.gain && this.ctx) {
      const now = this.ctx.currentTime
      deck.gain.gain.cancelScheduledValues(now)
      if (even) {
        deck.gain.gain.setValueCurveAtTime(evenCurve(from * deck.level, target * deck.level), now, seconds)
      } else {
        deck.gain.gain.setValueAtTime(from * deck.level, now)
        deck.gain.gain.linearRampToValueAtTime(target * deck.level, now + seconds)
      }
      return new Promise((r) => setTimeout(r, seconds * 1000))
    }
    return new Promise((resolve) => {
      const start = performance.now()
      deck.fade = from
      deck.fadeTimer = setInterval(() => {
        const t = Math.min(1, (performance.now() - start) / (seconds * 1000))
        deck.fade = from + (target - from) * t
        this.applyElementVolume(deck)
        if (t >= 1) {
          clearInterval(deck.fadeTimer!)
          deck.fadeTimer = null
          resolve()
        }
      }, 40)
    })
  }

  private handle(deck: Deck, type: DeckEvent): void {
    const isActive = deck === this.deck()
    if (type === 'canplay') {
      deck.ready = true
      if (this.probingPlain && isActive) this.probingPlain = false
      return
    }
    if (type === 'error') {
      if (!deck.url) return
      if (!isActive) {
        // Preload failure: forget it, the track will be loaded normally later.
        deck.key = null
        deck.url = null
        return
      }
      this.handleActiveError(deck)
      return
    }
    if (!isActive) return
    switch (type) {
      case 'timeupdate':
      case 'durationchange':
        this.events.onTime?.(this.currentTime, this.duration)
        break
      case 'playing':
        this.events.onPlaying?.()
        break
      case 'pause':
        if (!deck.el.ended) this.events.onPause?.()
        break
      case 'waiting':
        this.events.onWaiting?.()
        break
      case 'ended':
        this.events.onEnded?.()
        break
    }
  }

  private handleActiveError(deck: Deck): void {
    // Not in direct mode: a new element could not start by itself with the screen locked.
    if (this.reactiveMode && !this.probingPlain && deck.el.crossOrigin && !this.direct) {
      // Likely missing CORS headers: retry without the analyser.
      const { key, url } = deck
      const resumeAt = deck.el.currentTime || 0
      this.probingPlain = true
      this.rebuild(false)
      if (key && url) this.load(key, url, { autoplay: true, startAt: resumeAt })
      return
    }
    if (this.probingPlain) {
      // Plain playback failed as well: it was not a CORS problem.
      this.probingPlain = false
      const canReact = this.Ctx !== null
      if (canReact) this.rebuild(true)
    }
    this.events.onError?.(mediaErrorMessage(deck.el))
  }

  private closeGraph(): void {
    void this.ctx?.close().catch(() => undefined)
    this.ctx = null
    this.master = null
    this.mainBus = null
    this.mixerBus = null
    this.analyser = null
    this.eqGraph = null
  }

  private rebuild(reactive: boolean): void {
    for (const d of this.decks) this.disposeDeck(d)
    if (!reactive) this.closeGraph()
    this.reactiveMode = reactive
    this.decks = [this.makeDeck(), this.makeDeck()]
    this.active = 0
    this.transitioning = false
    this.events.onReactiveChange?.(this.reactive)
  }

  /** Applies the level of a song to the deck that has it (it is already there, or about to be). */
  private setLevel(deck: Deck, gainDb: number): void {
    deck.level = this.levelFor(gainDb)
    if (deck.gain && this.ctx) deck.gain.gain.setTargetAtTime(deck.fade * deck.level, this.ctx.currentTime, 0.05)
    this.applyElementVolume(deck)
    this.mixerBus?.gain.setTargetAtTime(deck.level, this.ctx!.currentTime, 0.05)
  }

  /** iOS doesn't let a page set the volume: there every song sounds as it is, also through the graph. */
  private levelFor(gainDb = 0): number {
    return this.direct ? 1 : 10 ** (gainDb / 20)
  }

  /** The song that is sounding: levelling was turned on or off. */
  setGain(gainDb: number): void {
    if (!this.transitioning) this.setLevel(this.deck(), gainDb)
  }

  private assign(deck: Deck, key: string, url: string): void {
    this.settleRate(deck)
    deck.key = key
    deck.url = url
    deck.ready = false
    deck.el.src = url
    deck.el.load()
  }

  /** Loads and (optionally) plays a track on the active deck, reusing a preload if present. */
  load(key: string, url: string, opts: { autoplay?: boolean; startAt?: number; gain?: number } = {}): void {
    this.ensureGraph()
    this.upcoming = null
    const token = ++this.playToken
    this.transitioning = false
    const standby = this.deck(this.standbyIndex())
    const current = this.deck()
    if (standby.url && (standby.key === key || standby.url === url)) {
      current.el.pause()
      void this.setFade(current, 0, 0)
      this.active = this.standbyIndex()
      this.deck().key = key // may have been warmed under an intent key
    } else {
      current.el.pause()
      this.assign(current, key, url)
    }
    const deck = this.deck()
    deck.level = this.levelFor(opts.gain)
    void this.setFade(deck, 1, 0)
    if (opts.startAt && opts.startAt > 0) {
      const seekWhenReady = (): void => {
        deck.el.currentTime = opts.startAt!
      }
      if (deck.el.readyState >= 1) seekWhenReady()
      else deck.el.addEventListener('loadedmetadata', seekWhenReady, { once: true })
    } else if (deck.el.currentTime > 0) {
      deck.el.currentTime = 0
    }
    // Clean the other deck so it can take the next preload.
    const other = this.deck(this.standbyIndex())
    if (other.key !== null && other !== deck) {
      other.el.pause()
      other.key = null
      other.url = null
    }
    if (opts.autoplay !== false) void this.startPlayback(deck, token)
  }

  /** Preloads a track on the standby deck. */
  preload(key: string, url: string): void {
    if (this.direct) {
      this.upcoming = key
      return
    }
    const standby = this.deck(this.standbyIndex())
    if (standby.key === key || this.transitioning) return
    standby.el.pause()
    void this.setFade(standby, 1, 0)
    this.assign(standby, key, url)
  }

  hasPreloaded(key: string): boolean {
    if (this.direct) return this.upcoming === key
    const s = this.deck(this.standbyIndex())
    return s.key === key && s.url !== null
  }

  /** Starts the next track on the standby deck and fades between them; with a `plan`, both beat together. */
  crossfadeTo(key: string, url: string, seconds: number, opts: { gain?: number; plan?: MixPlan } = {}): void {
    if (this.transitioning) return
    this.ensureGraph()
    const outgoing = this.deck()
    const inIndex = this.standbyIndex()
    const incoming = this.deck(inIndex)
    if (incoming.key !== key) this.assign(incoming, key, url)
    this.transitioning = true
    const token = ++this.playToken
    incoming.level = this.levelFor(opts.gain)
    void this.setFade(incoming, 0, 0)
    this.active = inIndex
    const { plan } = opts
    const begun = outgoing.el.currentTime
    incoming.el.currentTime = plan?.startAt ?? 0
    if (plan) incoming.el.playbackRate = plan.rate
    void incoming.el.play().then(
      () => {
        if (token !== this.playToken) return
        if (plan?.beat) this.align(incoming, outgoing, plan, begun, token)
        void this.setFade(incoming, 1, seconds, plan !== undefined)
        void this.setFade(outgoing, 0, seconds, plan !== undefined).then(() => {
          if (plan && plan.rate !== 1) this.easeRate(incoming)
          if (token !== this.playToken) return
          outgoing.el.pause()
          outgoing.key = null
          outgoing.url = null
          this.transitioning = false
        })
      },
      () => {
        this.transitioning = false
        this.events.onError?.(t('playerr.blocked'))
      }
    )
  }

  /** Starting took an unknown while: catches up with the beat while the song is still barely heard. */
  private align(incoming: Deck, outgoing: Deck, plan: MixPlan, begun: number, token: number, again = true): void {
    const error = beatError(plan, outgoing.el.currentTime - begun, incoming.el.currentTime)
    if (Math.abs(error) < 0.01) return
    const seconds = Math.min(1, plan.seconds / 4)
    incoming.el.playbackRate = plan.rate * (1 + Math.max(-0.25, Math.min(0.25, error / seconds)))
    setTimeout(() => {
      if (token !== this.playToken) return
      incoming.el.playbackRate = plan.rate
      // The first moments of a song don't tell its position well: once more, for what was left.
      if (again) this.align(incoming, outgoing, plan, begun, token, false)
    }, seconds * 1000)
  }

  /** Back to the song's own speed, little by little. */
  private easeRate(deck: Deck): void {
    const from = deck.el.playbackRate
    const { key } = deck
    let step = 0
    const timer = setInterval(() => {
      step++
      if (deck.key !== key || step >= 20) {
        clearInterval(timer)
        this.settleRate(deck)
      } else deck.el.playbackRate = from + ((1 - from) * step) / 20
    }, 200)
  }

  private settleRate(deck: Deck): void {
    if (deck.el.playbackRate !== 1) deck.el.playbackRate = 1
  }

  /** False when the output does not start: the promise of a context whose device is gone may never settle. */
  private async wakeOutput(ctx: AudioContext): Promise<boolean> {
    if (ctx.state !== 'suspended') return true
    return Promise.race([
      ctx.resume().then(
        () => true,
        () => false
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), WAKE_MS))
    ])
  }

  /** An output can also die while it says it is running: then its clock stands still, and the song with it. */
  private watchOutput(ctx: AudioContext, deck: Deck, token: number): void {
    const from = ctx.currentTime
    setTimeout(() => {
      if (ctx !== this.ctx) return
      if (ctx.currentTime !== from) this.sounded = ctx
      else if (this.sounded === ctx && token === this.playToken && !deck.el.paused) this.renewOutput()
    }, STALL_MS)
  }

  /** The computer slept or its headphones changed and the output never came back: a new one, from where the song was. */
  private renewOutput(): void {
    const { key, url, el, level } = this.deck()
    const startAt = el.currentTime
    this.closeGraph()
    this.rebuild(true)
    if (key && url) this.load(key, url, { autoplay: true, startAt, gain: 20 * Math.log10(level) })
  }

  private async startPlayback(deck: Deck, token: number): Promise<void> {
    try {
      if (this.direct) this.joinGraph() // never waits: iOS leaves the promise pending while locked
      else if (this.ctx && !(await this.wakeOutput(this.ctx))) {
        if (token !== this.playToken) return
        if (this.sounded === this.ctx) return this.renewOutput()
      }
      if (token !== this.playToken) return
      if (this.ctx && !this.direct) this.watchOutput(this.ctx, deck, token)
      if (!this.bare) void this.setFade(deck, 0, 0)
      await deck.el.play()
      if (token !== this.playToken) return
      await this.setFade(deck, 1, this.bare ? 0 : this.microFade)
    } catch (err) {
      if (token !== this.playToken) return
      const name = (err as { name?: string })?.name
      if (name === 'AbortError') return
      if (name === 'NotAllowedError') this.events.onError?.(t('playerr.pressPlay'))
      // Other errors surface through the element's error event.
    }
  }

  async play(): Promise<void> {
    const deck = this.deck()
    if (!deck.url) return
    this.ensureGraph()
    await this.startPlayback(deck, ++this.playToken)
  }

  async pause(): Promise<void> {
    const deck = this.deck()
    const token = ++this.playToken
    if (deck.el.paused) return
    if (!this.bare) await this.setFade(deck, 0, this.microFade)
    if (token !== this.playToken) return
    deck.el.pause()
    // Abort any crossfade: silence the other deck too.
    if (this.transitioning) {
      const other = this.deck(this.standbyIndex())
      other.el.pause()
      other.key = null
      other.url = null
      this.transitioning = false
    }
  }

  seek(seconds: number): void {
    const deck = this.deck()
    const d = this.duration
    deck.el.currentTime = Math.max(0, d > 0 ? Math.min(seconds, d - 0.05) : seconds)
    this.events.onTime?.(this.currentTime, d)
  }

  /** Not during a mix, which has its own speeds, nor while the stem mixer follows this song. */
  get canSetRate(): boolean {
    return !this.transitioning && !this.mixing
  }

  /** A little faster or slower, to stay in time with others. */
  setRate(rate: number): void {
    const { el } = this.deck()
    if ((rate === 1 ? !this.transitioning : this.canSetRate) && el.playbackRate !== rate) el.playbackRate = rate
  }

  setVolume(v: number): void {
    if (!Number.isFinite(v)) return
    this.volume = Math.min(1, Math.max(0, v))
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.015)
    for (const d of this.decks) this.applyElementVolume(d)
  }

  stop(): void {
    ++this.playToken
    for (const d of this.decks) {
      d.el.pause()
      d.key = null
      d.url = null
      d.el.removeAttribute('src')
    }
    this.transitioning = false
  }

  /** Applies the equalizer. Remembered until the (lazily created) audio graph exists; a no-op without Web Audio. */
  setEq(state: EqState): void {
    this.eq = state
    this.eqGraph?.apply(state)
    if (this.direct) this.joinGraph()
  }

  /** True while the equalizer is actually in the signal path (Web Audio available and the EQ enabled). */
  get eqActive(): boolean {
    return this.eqGraph !== null && !this.eqGraph.isBypassed
  }

  /**
   * Web Audio entry point for the stem mixer: its output ends in `master` (so volume, equalizer and visualizer apply).
   * Creates the graph if needed; null when Web Audio is unavailable (plain mode).
   */
  getMixerOutput(): { ctx: AudioContext; node: AudioNode } | null {
    this.mixing = true
    this.ensureGraph()
    if (this.direct) this.joinGraph()
    if (this.ctx && this.master) {
      if (!this.mixerBus) {
        this.mixerBus = this.ctx.createGain()
        this.mixerBus.connect(this.master)
      }
      this.mixerBus.gain.value = this.deck().level
      return { ctx: this.ctx, node: this.mixerBus }
    }
    this.mixing = false
    return null
  }

  /** Silences (or restores) the normal decks while the stem mixer is the audible source; the decks keep running as the clock. */
  setMainMuted(muted: boolean): void {
    this.mainMuted = muted
    this.mixing = muted
    if (!this.ctx || !this.master) return
    if (!this.mainBus) {
      if (!muted) return
      const bus = this.ctx.createGain()
      bus.connect(this.master)
      for (const d of this.decks) {
        if (!d.gain) continue
        d.gain.disconnect(this.master)
        d.gain.connect(bus)
      }
      this.mainBus = bus
    }
    this.mainBus.gain.setTargetAtTime(muted ? 0 : 1, this.ctx.currentTime, 0.01)
  }

  /** Fills `out` with frequency data. Returns false when no analyser is available. */
  getFrequencyData(out: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyser) return false
    // The browser smooths once per read, not per unit of time: at 240 Hz the bars would move four times as fast.
    const now = this.ctx!.currentTime
    if (now > this.analysedAt) {
      this.analyser.smoothingTimeConstant = SMOOTHING ** ((now - this.analysedAt) * 60)
      this.analysedAt = now
    }
    this.analyser.getByteFrequencyData(out)
    return true
  }

  get frequencyBinCount(): number {
    return this.analyser?.frequencyBinCount ?? 1024
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 44100
  }

  destroy(): void {
    if (this.direct && typeof document !== 'undefined') {
      document.removeEventListener('click', this.wake)
      document.removeEventListener('visibilitychange', this.wake)
    }
    for (const d of this.decks) this.disposeDeck(d)
    this.eqGraph?.destroy()
    this.eqGraph = null
    void this.ctx?.close().catch(() => undefined)
    this.ctx = null
  }
}

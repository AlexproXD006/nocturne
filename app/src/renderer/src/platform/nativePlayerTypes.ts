/**
 * Contract between the player store and the Android Media3 service (ExoPlayer inside a
 * MediaLibraryService, also the Android Auto backend). The WebView is only a remote UI for it.
 * Times are in seconds.
 */

import type { TrackSound } from '../api/types'

export type NativeRepeat = 'off' | 'all' | 'one'

export interface NativeQueueItem {
  /** Queue entry id (unique inside the queue; becomes the ExoPlayer mediaId). */
  uid: string
  trackId: string
  title: string
  artist: string
  album: string
  artworkUrl: string
  duration: number
  /** For levelling and mixing; absent when it isn't known how the song sounds. */
  mix?: { sound: TrackSound; albumId?: string; trackNumber?: number; discNumber?: number }
  /** Queued by the user. */
  queued?: boolean
  /** Added by Autoplay. */
  autoplay?: boolean
  /** Place in the album or playlist before it was shuffled. */
  place?: number
}

/** What the queue plays from. */
export interface NativeContext {
  type: string
  id?: string
  name?: string
}

/** The native queue as seen by native (used to adopt a queue that Android Auto started). */
export interface NativeSnapshot {
  items: (NativeQueueItem & { track?: unknown })[]
  index: number
  position: number
  playing: boolean
  repeat: NativeRepeat
  shuffle: boolean
  contextName?: string
  context?: NativeContext
}

/** Equalizer state sent to the Media3 service (10 gains in dB, preamp in dB). */
export interface NativeEq {
  enabled: boolean
  preamp: number
  gains: number[]
}

/** Session handed to native secure storage so the service can call the API with no WebView. */
export interface NativeTokens {
  serverUrl: string
  accessToken: string
  refreshToken: string
  /** Epoch ms. */
  expiresAt: number
  userId: string
  /** The user as JSON, kept next to the keys so a lost profile can be rebuilt. */
  profile?: string
}

export type NativeRefresh = { tokens: NativeTokens } | { ended: string }   // `ended`: the server's reason

/** The keys as the native side holds them: it is the only one that refreshes them. */
export interface NativeAuth {
  /** Null when there is no session; rejects when the native side cannot be asked. */
  get(): Promise<NativeTokens | null>
  set(tokens: NativeTokens | null): Promise<void>
  /** One refresh for the whole app. Rejects with ApiError('network') when the server cannot be reached. */
  refresh(): Promise<NativeRefresh>
  on(listener: (e: { type: 'tokens'; tokens: NativeTokens } | { type: 'ended'; reason: string }) => void): () => void
}

/**
 * Remote-control mirror for the Media3 session while this phone controls another Connect device:
 * native then reports a REMOTE playback type so the hardware volume keys (and the lock-screen /
 * notification volume slider) drive the other device. `active:false` goes back to local.
 */
export type NativeRemoteControl =
  | { active: false }
  | {
      active: true
      deviceName: string
      /** 0..1 */
      volume: number
      muted: boolean
      status: 'idle' | 'buffering' | 'playing' | 'paused'
      /** Seconds. */
      position: number
      duration: number
      track: { id: string; title: string; artist: string; album: string; artworkUrl: string } | null
    }

/** The native player at a glance, without its queue. */
export interface NativeNow {
  uid: string
  /** Entries in the native queue. */
  count: number
  /** The queue changed there while this screen was away (another device, a widget). */
  changed?: boolean
  status: 'idle' | 'buffering' | 'playing' | 'paused' | 'ended'
  /** Seconds. */
  position: number
  duration: number
}

export type RemoteTransportAction = 'play' | 'pause' | 'next' | 'previous' | 'seek'

export type NativePlayerEvent =
  | { type: 'state'; status: 'idle' | 'buffering' | 'playing' | 'paused' | 'ended' }
  | { type: 'position'; position: number; duration: number }
  | { type: 'index'; uid: string }
  /** `waiting`: the server is out of reach and the service will try again by itself. */
  | { type: 'error'; message: string; waiting?: boolean }
  /** The queue was replaced from outside the WebView (Android Auto, voice search, Bluetooth). */
  | { type: 'queue'; snapshot: NativeSnapshot }
  | { type: 'liked'; trackId: string; liked: boolean }
  /** Buttons that need the WebView's queue model (Android Auto shuffle / repeat). */
  | { type: 'command'; kind: 'shuffle' | 'repeat' }
  /** Something for this phone from Nocturne Connect, as the server sends it. */
  | { type: 'connect'; event: unknown }
  /** Hardware / system volume change while remote-controlling (0..1). */
  | { type: 'remoteVolume'; volume: number }
  | { type: 'remoteMuted'; muted: boolean }
  /** Notification / lock-screen transport buttons while remote-controlling. */
  | { type: 'remoteTransport'; action: RemoteTransportAction; position: number }

export interface SetQueueOptions {
  /** Start/stop playing; undefined keeps the current play intent. */
  play?: boolean
  /** Position to start the target item at. */
  startAt?: number
  /** Restart the target item even if it is already the current one. */
  reset?: boolean
  context?: NativeContext | null
}

/**
 * This phone in Nocturne Connect. The connection is native, because Android freezes the WebView in the
 * background and destroys it when the app is closed; meanwhile the player itself obeys the other devices.
 */
export interface NativeConnect {
  /** The session kept open natively (`id` empty: none), with the volume if another device changed it meanwhile. */
  session(): Promise<{ id: string; volume?: number; muted?: boolean }>
  /** This screen is up to date and answers the commands from now on, until it leaves the front. */
  attach(session: { id: string; name: string; platform: string }): Promise<void>
  detach(): Promise<void>
  setVolume(volume: number, muted: boolean): void
}

export interface NativePlayer {
  readonly auth: NativeAuth
  readonly connect?: NativeConnect
  /** Replaces/aligns the native queue. Keeps the current item playing when it is still in `items`. */
  setQueue(items: NativeQueueItem[], index: number, opts?: SetQueueOptions): void
  play(): void
  pause(): void
  seek(seconds: number): void
  setVolume(volume: number): void
  /** Karaoke on: the player ignores audio focus (the WebView plays the instrumental and takes it). */
  setKaraoke?(on: boolean): void
  setRepeat(mode: NativeRepeat): void
  /** Display flag for the shuffle button (the WebView owns the shuffled order). */
  setShuffle(on: boolean): void
  /** Pause when the current track ends (sleep timer "end of track"). */
  setPauseAtEnd(on: boolean): void
  stop(): void
  /** Mirrors the heart state of a track so the car/notification button matches. */
  setLiked(trackId: string, liked: boolean): void
  setLyricsInCar(enabled: boolean): void
  /** Equalizer state for the ExoPlayer audio processor; the service also persists it and applies it with the app closed. */
  setEq(state: NativeEq): void
  /** "Same volume for every song" and "Automatic mix"; persisted natively too. */
  setSound(state: { levelling: boolean; automix: boolean }): void
  /** Tells native the app's theme + accent ("#rrggbb", null = follows the cover) so home-screen widgets can follow it. */
  setAppTheme(theme: { theme: string; accent: string | null }): void
  /** Mirrors the controlled Connect device into the media session (volume keys, notification). */
  setRemoteControl(state: NativeRemoteControl): void
  getSnapshot(): Promise<NativeSnapshot | null>
  /** What is sounding right now; also makes sure this WebView is the one receiving the events. */
  resync(): Promise<NativeNow | null>
  on(listener: (e: NativePlayerEvent) => void): () => void
}

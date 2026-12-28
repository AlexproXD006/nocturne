/** Messages of friends with the app closed: what each platform has to give. */

/** `denied`: the system does not let the app show them. `unsupported`: it cannot be here (see `reason`). */
export type PushStatus = 'on' | 'off' | 'denied' | 'unsupported'

/** Why it cannot be: an iPhone's browser before adding the page to the Home Screen, its app, or this browser or phone. */
export type PushReason = 'homeScreen' | 'iosApp' | 'desktopApp' | 'here'

/** Where the server has to send them (a Web Push subscription). Everything in base64url. */
export interface PushTarget {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

export class PushError extends Error {
  constructor(readonly code: 'denied' | 'unavailable') {
    super(code)
    this.name = 'PushError'
  }
}

export interface PushAdapter {
  status(): Promise<PushStatus>
  /** Turning it on has to come from a touch the first time, because the browser asks. */
  readonly asks: boolean
  /**
   * Turns it on for the server with this key, or renews it. Rejects with a PushError. The key is asked for once the
   * person has said yes: a browser does not let a page ask long after the touch.
   */
  enable(key: () => Promise<string>): Promise<PushTarget>
  /** Takes away what is shown too. Resolves with the address there was; never rejects. */
  disable(): Promise<string | null>
  /** That conversation has been opened: what is shown of it goes away. */
  clear(from: string): void
  /** Somebody touched one, also before this was called. */
  onTapped(fn: (from: string) => void): () => void
  /** There is another address, that nobody asked for. */
  onChanged(fn: (target: PushTarget) => void): () => void
}

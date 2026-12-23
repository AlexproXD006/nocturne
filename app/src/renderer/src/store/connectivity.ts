import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { classify, computeOnline, isNetworkFailure } from '../lib/offline/connectivity'

export interface ConnectivityState {
  browser: boolean
  native: boolean | null
  /** Unmetered (Wi-Fi) network; null when unknown. */
  unmetered: boolean | null
  apiReachable: boolean
  sessionUsable: boolean
  online: boolean
  setBrowser(online: boolean): void
  setNative(online: boolean, unmetered: boolean): void
  setSessionUsable(usable: boolean): void
  /** Call with the outcome of an API request: `null` = success, anything else = the thrown error. */
  report(err: unknown | null): void
  /** Asks the server now (used while offline, to notice that it is back). */
  probe(): Promise<void>
}

export interface ConnectivityDeps {
  browserOnline(): boolean
  /** Resolves when Nocturne answers; rejects otherwise. */
  ping(): Promise<void>
  /** Milliseconds between probes while the server is unreachable, once the first quick ones are spent. */
  probeEveryMs?: number
}

/** The first probes after losing the server come sooner. */
const QUICK_PROBES_MS = [2000, 4000, 8000]

export function createConnectivityStore(deps: ConnectivityDeps): UseBoundStore<StoreApi<ConnectivityState>> {
  let timer: ReturnType<typeof setTimeout> | null = null
  let attempt = 0
  let probing: Promise<void> | null = null
  const every = deps.probeEveryMs ?? 15_000

  const store = create<ConnectivityState>((set, get) => {
    const schedule = (): void => {
      const mine = setTimeout(() => {
        void get().probe().then(() => {
          if (timer === mine) schedule()
        })
      }, Math.min(QUICK_PROBES_MS[attempt++] ?? every, every))
      timer = mine
    }
    const apply = (patch: Partial<Pick<ConnectivityState, 'browser' | 'native' | 'unmetered' | 'apiReachable' | 'sessionUsable'>>): void => {
      const next = { ...get(), ...patch }
      set({ ...patch, online: computeOnline(next) })
      const lost = !next.apiReachable && next.sessionUsable && (next.native ?? next.browser)
      if (lost && !timer) {
        schedule()
      } else if (!lost && timer) {
        clearTimeout(timer)
        timer = null
        attempt = 0
      }
    }
    const reached = (yes: boolean): void => {
      if (get().apiReachable !== yes) apply({ apiReachable: yes })
    }
    const browser = deps.browserOnline()
    return {
      browser,
      native: null,
      unmetered: null,
      apiReachable: true,
      sessionUsable: true,
      online: browser,
      setBrowser: (online) => apply({ browser: online }),
      setNative: (online, unmetered) => apply({ native: online, unmetered }),
      setSessionUsable: (usable) => {
        if (get().sessionUsable !== usable) apply({ sessionUsable: usable })
      },
      report(err) {
        const reach = classify(err)
        if (reach === 'reached') reached(true)
        else if (reach === 'unreached' && get().apiReachable) {
          // One odd answer is not enough to go offline (no flicker): ask again first.
          if (isNetworkFailure(err)) reached(false)
          else void get().probe()
        }
      },
      probe() {
        if (!get().sessionUsable) return Promise.resolve()
        probing ??= deps
          .ping()
          .then(
            () => reached(true),
            (e: unknown) => {
              const reach = classify(e)
              if (reach !== 'unknown') reached(reach === 'reached')
            }
          )
          .finally(() => {
            probing = null
          })
        return probing
      }
    }
  })
  return store
}

import { create, type StoreApi, type UseBoundStore } from 'zustand'
import type { ApiClient } from '../api/client'
import { describeError } from '../api/errors'
import { t } from '../i18n'
import { readJson, writeJson } from '../lib/storage'
import { PushError, type PushAdapter, type PushReason, type PushStatus, type PushTarget } from '../platform/push'

const KEY = 'nocturne.push.v1'
/** Signing out does not wait longer for the server: it stops sending by itself once the session is over. */
const LEAVE_MS = 3000

/** What each account chose on this device. `later`: they were asked and said not now. */
type Choice = 'on' | 'off' | 'later'

export interface PushDeps {
  api: Pick<ApiClient, 'pushKey' | 'subscribePush' | 'unsubscribePush'>
  /** Null where there is nothing to turn on. */
  push: PushAdapter | null
  reason: PushReason
}

export interface PushStore {
  /** Null until it is known, and with a server or an account that has none. */
  status: PushStatus | null
  reason: PushReason
  busy: boolean
  /** The last attempt failed: why. */
  error: string | null
  /** Whether to offer it in the chat: it is off, it can be on, and this account has never been asked. */
  offer: boolean
  /** Somebody signed in to a server that has it: goes on as they left it. */
  start(user: string): Promise<void>
  /** Before the session is lost, so that the server can still be told. */
  leave(): Promise<void>
  turnOn(): Promise<void>
  turnOff(): Promise<void>
  /** "Not now": it is not offered again. */
  notNow(): void
  /** It may have changed in the settings of the system. */
  refresh(): Promise<void>
}

export function createPushStore({ api, push, reason }: PushDeps): UseBoundStore<StoreApi<PushStore>> {
  let user: string | null = null
  /** One thing at a time: turning it off must not be overtaken by a renewal that was on its way. */
  let last: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const next = last.then(run, run)
    last = next.catch(() => undefined)
    return next
  }

  const choices = (): Record<string, Choice> => readJson<Record<string, Choice>>(KEY, {}, (v): v is Record<string, Choice> => typeof v === 'object' && v !== null && !Array.isArray(v))
  const choice = (): Choice | undefined => (user ? choices()[user] : undefined)
  const choose = (value: Choice): void => {
    if (user) writeJson(KEY, { ...choices(), [user]: value })
  }

  const store = create<PushStore>((set) => {
    const show = (status: PushStatus): void => set({ status, offer: push?.asks === true && status === 'off' && choice() === undefined })

    /** Has the system give an address and the server know it. */
    const subscribe = async (who: string): Promise<void> => {
      const target = await push!.enable(async () => (await api.pushKey()).key)
      if (user !== who) return
      await api.subscribePush(target)
    }

    return {
      status: null,
      reason,
      busy: false,
      error: null,
      offer: false,

      start: (who) =>
        inTurn(async () => {
          user = who
          if (!push) return set({ status: 'unsupported' })
          const status = await push.status()
          if (user !== who) return
          // On a phone that already lets the app notify nobody has to ask; in a browser only whoever had it on.
          const wanted = status === 'on' || (status === 'off' && (push.asks ? choice() === 'on' : choice() !== 'off'))
          if (!wanted) return show(status)
          try {
            await subscribe(who)
            if (user === who) show('on')
          } catch {
            // Without a connection it goes on as it was; the next start tries again.
            if (user === who) show(await push.status())
          }
        }),

      leave: async () => {
        user = null
        set({ status: null, offer: false, error: null, busy: false })
        if (!push) return
        const done = inTurn(async () => {
          const endpoint = await push.disable()
          if (endpoint) await api.unsubscribePush(endpoint)
        }).catch(() => undefined)
        await Promise.race([done, new Promise((r) => setTimeout(r, LEAVE_MS))])
      },

      turnOn: () =>
        inTurn(async () => {
          const who = user
          if (!push || !who) return
          set({ busy: true, error: null })
          try {
            await subscribe(who)
            if (user !== who) return
            choose('on')
            show('on')
          } catch (err) {
            if (user !== who) return
            show(await push.status())
            set({ error: err instanceof PushError ? (err.code === 'denied' ? null : t('push.failed')) : describeError(err) })
          } finally {
            set({ busy: false })
          }
        }),

      turnOff: () =>
        inTurn(async () => {
          const who = user
          if (!push || !who) return
          set({ busy: true, error: null })
          choose('off')
          try {
            const endpoint = await push.disable()
            if (user === who) show('off')
            // If the server cannot be told, the service that carries them says the address is gone.
            if (endpoint) await api.unsubscribePush(endpoint)
          } catch {
            /* it is off here */
          } finally {
            set({ busy: false })
          }
        }),

      notNow() {
        choose('later')
        set({ offer: false })
      },

      refresh: () =>
        inTurn(async () => {
          const who = user
          if (!push || !who) return
          const status = await push.status()
          if (user !== who) return
          show(status)
          // Allowed since, in the settings of the phone: nobody has to ask again.
          if (status === 'off' && !push.asks && choice() !== 'off') {
            await subscribe(who)
            if (user === who) show('on')
          }
        }).catch(() => undefined)
    }
  })

  push?.onChanged((target: PushTarget) => {
    const who = user
    if (who) void inTurn(async () => user === who && (await api.subscribePush(target))).catch(() => undefined)
  })
  return store
}

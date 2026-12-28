/**
 * JS side of the app-local Capacitor plugin `NocturneDiag`
 * (android/app/src/main/java/es/alexcloudweb/nocturne/diag/NocturneDiagPlugin.java): native crash reports kept
 * on disk by the uncaught-exception handler, JS errors recorded into the same store, and the scrubbed log ring.
 * Every method is fail-safe (never throws).
 */
export interface CrashReport {
  /** Stored file name (native only). */
  id?: string
  kind: 'native' | 'js'
  version: string
  android: string
  device: string
  /** Epoch ms. */
  at: number
  trace: string
}

export interface DiagnosticsPlugin {
  recordJsError(options: { message: string; stack: string }): Promise<void>
  pending(): Promise<{ reports?: CrashReport[] }>
  discard(): Promise<void>
  logSnapshot(): Promise<{ log?: string; device?: { version?: string; android?: string; device?: string } }>
}

export interface LogSnapshot {
  log: string
  version: string
  android: string
  device: string
}

export interface NativeDiagnostics {
  recordJsError(message: string, stack: string): Promise<void>
  pending(): Promise<CrashReport[]>
  discard(): Promise<void>
  logSnapshot(): Promise<LogSnapshot | null>
}

export function createNativeDiagnostics(box: Promise<{ plugin: DiagnosticsPlugin }>): NativeDiagnostics {
  return {
    async recordJsError(message, stack) {
      try {
        await (await box).plugin.recordJsError({ message: message.slice(0, 2000), stack: stack.slice(0, 8000) })
      } catch {
        /* ignore */
      }
    },
    async pending() {
      try {
        const res = await (await box).plugin.pending()
        return Array.isArray(res?.reports) ? res.reports.filter((r) => r && typeof r.trace === 'string') : []
      } catch {
        return []
      }
    },
    async discard() {
      try {
        await (await box).plugin.discard()
      } catch {
        /* ignore */
      }
    },
    async logSnapshot() {
      try {
        const r = await (await box).plugin.logSnapshot()
        return {
          log: typeof r?.log === 'string' ? r.log : '',
          version: r?.device?.version ?? '',
          android: r?.device?.android ?? '',
          device: r?.device?.device ?? ''
        }
      } catch {
        return null
      }
    }
  }
}

/** Where there is no native store (computers, iPhone, browsers): the last few errors, kept by the browser. */
export function createWebDiagnostics(about: { version: string; os: string; device: string }, storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = localStorage): NativeDiagnostics {
  const KEY = 'nocturne.problems.v1'
  const read = (): CrashReport[] => {
    try {
      const saved: unknown = JSON.parse(storage.getItem(KEY) ?? '[]')
      return Array.isArray(saved) ? saved.filter((r) => r && typeof (r as CrashReport).trace === 'string') : []
    } catch {
      return []
    }
  }
  return {
    async recordJsError(message, stack) {
      try {
        const trace = `${message.slice(0, 2000)}\n${stack.slice(0, 8000)}`.trim()
        const kept = read().filter((r) => r.trace !== trace)
        kept.push({ kind: 'js', version: about.version, android: about.os, device: about.device, at: Date.now(), trace })
        storage.setItem(KEY, JSON.stringify(kept.slice(-5)))
      } catch {
        /* ignore */
      }
    },
    pending: async () => read(),
    async discard() {
      try {
        storage.removeItem(KEY)
      } catch {
        /* ignore */
      }
    },
    logSnapshot: async () => null
  }
}

/** Server payload of one crash report (the server scrubs it again). */
export function crashPayload(r: CrashReport): Record<string, unknown> {
  return { source: 'crash', kind: r.kind === 'js' ? 'js' : 'native', version: r.version, android: r.android, device: r.device, at: r.at, trace: r.trace.slice(0, 48_000) }
}

/** What is not a fault of the app: no connection, something cancelled, a browser that wants a tap before it plays. */
const NOT_A_PROBLEM = /ResizeObserver loop|^Script error\.?$|Failed to fetch|Load failed|NetworkError|dynamically imported module|Importing a module script failed/i
const EXPECTED = ['ApiError', 'AbortError', 'NotAllowedError', 'NetworkError', 'TimeoutError']

const listeners = new Set<() => void>()

/** Called after each problem is written down. */
export function onProblem(fn: () => void): () => void {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}

export async function recordProblem(diag: Pick<NativeDiagnostics, 'recordJsError'>, message: string, stack: string): Promise<void> {
  await diag.recordJsError(message, stack)
  listeners.forEach((fn) => fn())
}

/** window.onerror / unhandledrejection -> the native store; at most one report every 5 s. Returns an uninstall function. */
export function installJsErrorHooks(diag: Pick<NativeDiagnostics, 'recordJsError'>, target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  let last = 0
  const record = (message: string, stack: string, name?: unknown): void => {
    if (NOT_A_PROBLEM.test(message.replace(/^unhandledrejection: /, '')) || EXPECTED.includes(String(name))) return
    const now = Date.now()
    if (now - last < 5000) return
    last = now
    void recordProblem(diag, message, stack)
  }
  const onError = (e: Event): void => {
    const ev = e as ErrorEvent
    const err = ev.error as { name?: unknown; stack?: unknown } | undefined
    record(String(ev.message ?? 'error'), typeof err?.stack === 'string' ? err.stack : `${ev.filename ?? ''}:${ev.lineno ?? 0}:${ev.colno ?? 0}`, err?.name)
  }
  const onRejection = (e: Event): void => {
    const reason = (e as PromiseRejectionEvent).reason as { name?: unknown; message?: unknown; stack?: unknown } | string | undefined
    if (typeof reason === 'string') record(`unhandledrejection: ${reason}`, '')
    else record(`unhandledrejection: ${String(reason?.message ?? 'rejected')}`, typeof reason?.stack === 'string' ? reason.stack : '', reason?.name)
  }
  target.addEventListener('error', onError)
  target.addEventListener('unhandledrejection', onRejection)
  return () => {
    target.removeEventListener('error', onError)
    target.removeEventListener('unhandledrejection', onRejection)
  }
}

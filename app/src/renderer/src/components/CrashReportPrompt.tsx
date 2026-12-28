import { useEffect, useState, type ReactNode } from 'react'
import { api, platform } from '../services'
import { crashPayload, onProblem, type CrashReport } from '../platform/diagnostics'
import { useFeedbackEnabled } from '../hooks/useMailbox'
import { readJson, writeJson } from '../lib/storage'
import { useSettings } from '../store/settings'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { ConfirmDialog } from './ConfirmDialog'

const ASKED = 'nocturne.problems-asked.v1'
const DAY_MS = 24 * 60 * 60_000

async function send(reports: CrashReport[]): Promise<void> {
  for (const r of reports) await api.sendDiagnostic(crashPayload(r))
  await platform.diagnostics?.discard()
}

/**
 * What went wrong and was written down (platform/diagnostics.ts): the app closed by itself, or an error nobody handled.
 * With Settings → "send errors" on, it goes to the administrators as it happens. Otherwise it asks, when the app
 * starts; for errors that did not close it, once a day at most.
 */
export function CrashReportPrompt(): ReactNode {
  const tr = useT()
  const always = useSettings((s) => s.errorReports)
  // A server without a mailbox keeps every repeated error apart: only what Android has always sent goes there.
  const mailbox = useFeedbackEnabled()
  const [reports, setReports] = useState<CrashReport[]>([])
  const [remember, setRemember] = useState(false)

  useEffect(() => {
    const diag = platform.diagnostics
    if (!diag) return
    let alive = true
    let sending = false
    const look = async (starting: boolean): Promise<void> => {
      const found = (await diag.pending()).filter((r) => mailbox || r.kind === 'native' || platform.kind === 'android')
      if (!alive || found.length === 0) return
      if (always && mailbox) {
        if (sending) return
        sending = true
        // Those that cannot go now stay for the next time.
        await send(found).catch(() => undefined)
        sending = false
        return
      }
      if (!starting) return
      const closed = found.some((r) => r.kind === 'native')
      if (!closed && Date.now() - readJson<number>(ASKED, 0) < DAY_MS) return
      if (!closed) writeJson(ASKED, Date.now())
      setReports(found)
    }
    void look(true)
    const off = onProblem(() => void look(false))
    return () => {
      alive = false
      off()
    }
  }, [always, mailbox])

  if (reports.length === 0) return null
  const closed = reports.some((r) => r.kind === 'native')
  const close = (): void => {
    void platform.diagnostics?.discard()
    setReports([])
  }
  return (
    <ConfirmDialog
      title={tr(closed ? 'crash.title' : 'crash.titleError')}
      message={
        <>
          {tr(closed ? 'crash.message' : 'crash.messageError')}
          {mailbox && (
            <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3 text-sm text-fg">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="check" />
              {tr('crash.always')}
            </label>
          )}
        </>
      }
      confirmLabel={tr('crash.send')}
      cancelLabel={tr('crash.discard')}
      onConfirm={async () => {
        await send(reports)
        if (remember) useSettings.getState().update({ errorReports: true })
        useUi.getState().toast(tr('crash.sent'))
      }}
      onClose={close}
    />
  )
}

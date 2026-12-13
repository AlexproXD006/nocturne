import { useEffect, useId, useState, type ReactNode } from 'react'
import { api, useSession } from '../../services'
import { describeError } from '../../api/errors'
import { useUi } from '../../store/ui'
import { InlineError, Card } from './ui'
import { useT } from '../../i18n'

/** Admin switch for the optional YouTube streaming (off by default; per-user permission is in Users). */
export function YoutubeSettings(): ReactNode {
  const tr = useT()
  const id = useId()
  const supported = useSession((s) => s.server?.capabilities?.youtubeStreaming !== undefined)
  const [on, setOn] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!supported) return
    const ctrl = new AbortController()
    api.adminSettings(ctrl.signal).then((s) => setOn(s.youtubeStreaming), (e: unknown) => !ctrl.signal.aborted && setError(describeError(e)))
    return () => ctrl.abort()
  }, [supported])

  if (!supported) return null

  const toggle = async (value: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const res = await api.adminUpdateSettings({ youtubeStreaming: value })
      setOn(res.youtubeStreaming)
      // The capability in /v1/info follows the setting: refresh it so Search shows / hides the YouTube tab.
      useSession.setState((s) => (s.server ? { server: { ...s.server, capabilities: { ...s.server.capabilities, youtubeStreaming: res.youtubeStreaming } } } : s))
      useUi.getState().toast(tr('yt.admin.saved'))
    } catch (err) {
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card id="youtube-title" title={tr('yt.admin.title')}>
      <div className="flex items-center justify-between gap-4">
        <div>
          <label htmlFor={id} className="block text-sm font-medium">{tr('yt.admin.toggle')}</label>
          <p className="text-xs text-fg-muted">{tr('yt.admin.hint')}</p>
        </div>
        <input
          id={id}
          type="checkbox"
          role="switch"
          checked={on === true}
          disabled={on === null || busy}
          onChange={(e) => void toggle(e.target.checked)}
          className="h-5 w-5 shrink-0 accent-[var(--color-accent)] disabled:opacity-40"
        />
      </div>
      <p className="mt-3 text-[13px] text-fg-muted" data-testid="yt-legal">{tr('yt.admin.legal')}</p>
      <InlineError message={error} />
    </Card>
  )
}

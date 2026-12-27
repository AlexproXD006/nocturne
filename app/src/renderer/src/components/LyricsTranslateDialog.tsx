import { useEffect, useState, type ReactNode } from 'react'
import { Check } from 'lucide-react'
import type { LyricsTranslationLanguages } from '../api/types'
import { api } from '../services'
import { useT } from '../i18n'
import { Modal } from './Modal'
import { Spinner, cx } from './common'

/** "Translate to…": pick the target language of the lyrics translation (null = automatic). */
export function LyricsTranslateDialog({
  current,
  onPick,
  onClose
}: {
  current: string | null
  onPick: (lang: string | null) => void
  onClose: () => void
}): ReactNode {
  const tr = useT()
  const [langs, setLangs] = useState<LyricsTranslationLanguages['languages'] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const ctrl = new AbortController()
    api.lyricsTranslationLanguages(ctrl.signal).then(
      (r) => setLangs(r.languages),
      () => {
        if (!ctrl.signal.aborted) setFailed(true)
      }
    )
    return () => ctrl.abort()
  }, [])

  const row = (key: string, label: string, value: string | null): ReactNode => (
    <li key={key}>
      <button
        type="button"
        data-testid={`ltr-lang-${key}`}
        aria-pressed={current === value}
        onClick={() => onPick(value)}
        className={cx(
          'flex w-full items-center justify-between rounded-[14px] px-3 py-2 text-left text-sm hover:bg-white/10',
          current === value ? 'font-semibold text-fg' : 'text-fg-muted'
        )}
      >
        {label}
        {current === value && <Check className="h-4 w-4" aria-hidden />}
      </button>
    </li>
  )

  return (
    <Modal title={tr('ltr.pickTitle')} onClose={onClose}>
      {failed ? (
        <p role="alert" className="text-sm text-fg-muted">
          {tr('ltr.pickFailed')}
        </p>
      ) : !langs ? (
        <p role="status" className="flex items-center gap-2 text-sm text-fg-muted">
          <Spinner className="h-4 w-4" /> {tr('ltr.pickLoading')}
        </p>
      ) : (
        <ul className="max-h-[50vh] overflow-y-auto">
          {row('auto', tr('ltr.pickAuto'), null)}
          {langs.map((l) => row(l.code, l.name, l.code))}
        </ul>
      )}
    </Modal>
  )
}

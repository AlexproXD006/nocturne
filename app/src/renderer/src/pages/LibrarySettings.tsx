import type { ReactNode } from 'react'
import { CirclePlus } from 'lucide-react'
import type { LibraryPrefs } from '../api/types'
import { describeError } from '../api/errors'
import { api } from '../services'
import { useResource } from '../hooks/useResource'
import { resources } from '../lib/resource'
import { useNav } from '../store/nav'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { Row, Toggle } from './SettingsControls'

const KEY = 'me:library'

/** Settings → Account: whose library gets what I add (capabilities.songScope). */
export function LibrarySettingsRows(): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const prefs = useResource<LibraryPrefs>(KEY, (signal) => api.libraryPrefs(signal))

  const save = async (shareNew: boolean): Promise<void> => {
    resources.mutate<LibraryPrefs>(KEY, () => ({ shareNew }))
    try {
      const saved = await api.saveLibraryPrefs({ shareNew })
      resources.mutate<LibraryPrefs>(KEY, () => saved)
    } catch (err) {
      resources.mutate<LibraryPrefs>(KEY, () => ({ shareNew: !shareNew }))
      useUi.getState().toast(describeError(err), 'error')
    }
  }

  return (
    <>
      <Row label={tr('set.shareNew')} hint={prefs.data ? tr('set.shareNewHint') : (prefs.error ?? tr('set.shareNewHint'))}>
        <Toggle label={tr('set.shareNew')} checked={prefs.data?.shareNew === true} disabled={!prefs.data} onChange={(on) => void save(on)} />
      </Row>
      <Row label={tr('added.title')} hint={tr('set.addedHint')}>
        <button type="button" onClick={() => go({ name: 'added' })} className="btn btn-quiet">
          <CirclePlus /> {tr('set.addedOpen')}
        </button>
      </Row>
    </>
  )
}

import type { ReactNode } from 'react'
import { useT, type MessageKey } from '../i18n'
import { useUi } from '../store/ui'
import { Modal } from './Modal'

/** What hooks/useShortcuts.ts answers to. */
const SHORTCUTS: [MessageKey | string, MessageKey][] = [
  ['sc.space', 'sc.playPause'],
  ['← / →', 'sc.seek'],
  ['Shift + ← / →', 'sc.prevNext'],
  ['0 – 9', 'sc.jump'],
  ['↑ / ↓', 'sc.volume'],
  ['M', 'sc.mute'],
  ['S', 'sc.shuffle'],
  ['R', 'sc.repeat'],
  ['G', 'sc.like'],
  ['A', 'sc.addToPlaylist'],
  ['L', 'sc.lyrics'],
  ['Q', 'sc.queue'],
  ['D', 'sc.devices'],
  ['F', 'sc.fullscreen'],
  ['Esc', 'sc.esc'],
  ['sc.searchKeys', 'sc.search'],
  ['Alt + ← / →', 'sc.pages'],
  ['Ctrl + ,', 'sc.settings'],
  ['?', 'sc.list']
]

export function ShortcutList(): ReactNode {
  const tr = useT()
  return (
    <dl className="grid grid-cols-1 gap-x-10 gap-y-2.5 sm:grid-cols-2">
      {SHORTCUTS.map(([keys, action]) => (
        <div key={keys} className="flex items-center justify-between gap-4 text-sm">
          <dt className="text-fg-muted">{tr(action)}</dt>
          <dd className="shrink-0">
            <kbd className="rounded-md border border-line bg-white/[0.06] px-2 py-0.5 font-mono text-xs text-fg">{keys.startsWith('sc.') ? tr(keys as MessageKey) : keys}</kbd>
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** The same list over any page, with the ? key. */
export function ShortcutsHost(): ReactNode {
  const tr = useT()
  const open = useUi((s) => s.shortcuts)
  const setOpen = useUi((s) => s.setShortcuts)
  if (!open) return null
  return (
    <Modal title={tr('set.shortcuts')} size="lg" onClose={() => setOpen(false)}>
      <ShortcutList />
    </Modal>
  )
}

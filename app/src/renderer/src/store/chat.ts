import { create } from 'zustand'
import type { Track } from '../api/types'
import { useNav } from './nav'
import { useUi } from './ui'

/** A message on its way. */
export interface Outgoing {
  key: string
  text: string
  track?: Track
  at: string
}

interface OutboxState {
  /** What is written and not sent, by friend: it is still there on coming back to the page. */
  drafts: Record<string, string>
  sending: Record<string, Outgoing[]>
  write(friend: string, text: string): void
  /** Another account, or none: nothing of this one stays. */
  reset(): void
}

export const useOutbox = create<OutboxState>((set) => ({
  drafts: {},
  sending: {},
  write: (friend, text) => set((s) => ({ drafts: { ...s.drafts, [friend]: text } })),
  reset: () => set({ drafts: {}, sending: {} })
}))

/** Whether the conversation with somebody is what is being looked at: open, and with nothing over it. */
export function chatOnScreen(friend: string): boolean {
  const { route } = useNav.getState()
  const { fullscreen, videoFull } = useUi.getState()
  return route.name === 'chat' && route.id === friend && !fullscreen && !videoFull && document.visibilityState === 'visible'
}

/** Goes to a conversation from anywhere, also from the full screen player. */
export function openChat(friend: string): void {
  useUi.getState().setFullscreen(false)
  useNav.getState().go({ name: 'chat', id: friend })
}

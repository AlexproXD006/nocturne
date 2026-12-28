import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ApiError, describeError, isAbort } from '../api/errors'
import type { Chat, ChatMessage, ChatPage, FriendsOverview, Track } from '../api/types'
import { t } from '../i18n'
import { resources } from '../lib/resource'
import { api, platform, useConnectivity } from '../services'
import { useOutbox, type Outgoing } from '../store/chat'
import { useUi } from '../store/ui'
import { FRIENDS, useChatEnabled } from './useFriends'
import { useResource, type ResourceState } from './useResource'

export const CHATS = `${FRIENDS}chats`
export const chatKey = (friend: string): string => `${FRIENDS}chat:${friend}`

const PAGE = 50
/** What the server gives at most in one answer. */
const PAGE_MAX = 100
/** The events say when there is something new; this is for those lost with the connection. */
const LIVE_MS = 30_000

const isGone = (err: unknown): boolean => err instanceof ApiError && err.code === 'not_found'

/** Whether something of `a` comes before `b`. Both times are the server's, in the same format. */
const older = (a: ChatMessage, b: ChatMessage): boolean => a.at < b.at

/**
 * The latest messages, and with them all those already on screen again: any of them may have been deleted, read or
 * heard. What was added here meanwhile (older ones, or one of mine) stays.
 */
async function loadChat(friend: string, signal: AbortSignal): Promise<ChatPage> {
  const held = resources.peek<ChatPage>(chatKey(friend))?.items ?? []
  const page = await api.chatMessages(friend, { limit: Math.min(PAGE_MAX, Math.max(PAGE, held.length)), signal })
  let { items, more } = page
  while (more && items[0] && held[0] && older(held[0], items[0])) {
    const before = await api.chatMessages(friend, { before: items[0].id, limit: PAGE_MAX, signal })
    if (before.items.length === 0) break // the one it was asked from has just been deleted: another change is on its way
    items = [...before.items, ...items]
    more = before.more
  }
  const now = resources.peek<ChatPage>(chatKey(friend))
  const known = new Set([...held, ...items].map((m) => m.id))
  const added = (now?.items ?? []).filter((m) => !known.has(m.id))
  if (added.length === 0) return { person: page.person, items, more }
  const first = items[0]
  const back = first ? added.filter((m) => older(m, first)) : []
  return { person: page.person, items: [...back, ...items, ...added.filter((m) => !back.includes(m))], more: back.length > 0 ? now!.more : more }
}

/** The messages before the ones there are. */
export async function loadOlder(friend: string): Promise<void> {
  const key = chatKey(friend)
  const first = resources.peek<ChatPage>(key)?.items[0]
  if (!first) return
  const page = await api.chatMessages(friend, { before: first.id, limit: PAGE })
  resources.mutate<ChatPage>(key, (chat) => {
    if (chat.items[0]?.id !== first.id) return chat
    // Nothing, when there was more: `first` has just been deleted, and the change that says so is on its way.
    return page.items.length === 0 ? chat : { ...chat, items: [...page.items, ...chat.items], more: page.more }
  })
}

export interface ChatState extends ResourceState<ChatPage> {
  /** There is no such conversation: they are not friends and wrote nothing to each other. */
  missing: boolean
}

export function useChat(friend: string): ChatState {
  const key = chatKey(friend)
  const [missing, setMissing] = useState(false)
  // Opened again: what is kept is shown at once, and always asked for again.
  useLayoutEffect(() => resources.invalidate(key), [key])
  const res = useResource<ChatPage>(key, async (signal) => {
    try {
      return await loadChat(friend, signal)
    } catch (err) {
      if (isGone(err)) setMissing(true)
      throw err
    }
  })
  const online = useConnectivity((s) => s.online)
  const { reload } = res
  useEffect(() => {
    if (!online) return
    const look = (): void => {
      if (document.visibilityState === 'visible') reload()
    }
    const id = setInterval(look, LIVE_MS)
    document.addEventListener('visibilitychange', look)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', look)
    }
  }, [online, reload])
  return { ...res, missing }
}

/** Every conversation, the latest first; nothing with a server that has none. */
export function useChats(): ResourceState<Chat[]> {
  const on = useChatEnabled()
  return useResource<Chat[]>(on ? CHATS : null, (signal) => api.chats(signal))
}

/** The conversation is on screen. `messages`: a new value each time they are loaded, so what failed is tried again. */
export function useMarkRead(friend: string, chat: ChatPage | undefined, shown: boolean): void {
  const marked = useRef<string>(undefined)
  const last = chat?.person.gone ? undefined : chat?.items.filter((m) => !m.mine).at(-1)?.id
  useEffect(() => {
    if (!shown || !last || last === marked.current) return
    marked.current = last
    platform.push?.clear(friend)
    platform.clearMessage?.(friend)
    api.markChatRead(friend).then(
      () => {
        if (resources.peek<FriendsOverview>(`${FRIENDS}overview`)?.unreadMessages) {
          resources.invalidate(`${FRIENDS}overview`)
          resources.invalidate(CHATS)
        }
      },
      () => {
        if (marked.current === last) marked.current = undefined
      }
    )
  }, [friend, chat, last, shown])
}

let lastKey = 0
/** One after another, so that they arrive in the order they were written. */
const queues = new Map<string, Promise<void>>()
const isWaiting = (friend: string, key: string): boolean => (useOutbox.getState().sending[friend] ?? []).some((m) => m.key === key)
const setSending = (friend: string, items: Outgoing[]): void => useOutbox.setState((s) => ({ sending: { ...s.sending, [friend]: items } }))

/** Shown at once as on its way. If it cannot be sent, what was written goes back to the box. */
export function send(friend: string, text: string, track?: Track): void {
  const message: Outgoing = { key: `out-${++lastKey}`, text, track, at: new Date().toISOString() }
  const before = useOutbox.getState().sending[friend] ?? []
  setSending(friend, [...before, message])
  // With none on its way there is nothing to wait for: what may be left in the queue is of another account.
  const done = ((before.length > 0 && queues.get(friend)) || Promise.resolve()).then(() => deliver(friend, message))
  queues.set(friend, done)
  void done.then(() => queues.get(friend) === done && queues.delete(friend))
}

async function deliver(friend: string, message: Outgoing): Promise<void> {
  // One before it failed and took this one back too, or there is another account.
  if (!isWaiting(friend, message.key)) return
  try {
    const sent = await api.sendMessage(friend, { ...(message.text && { text: message.text }), ...(message.track && { trackId: message.track.id }) })
    if (!isWaiting(friend, message.key)) return
    resources.mutate<ChatPage>(chatKey(friend), (chat) => ({ ...chat, items: [...chat.items.filter((m) => m.id !== sent.id), sent] }))
    setSending(friend, (useOutbox.getState().sending[friend] ?? []).filter((m) => m.key !== message.key))
  } catch (err) {
    if (!isWaiting(friend, message.key)) return
    // Those behind it come back too: sent now, they would arrive without the one before.
    const { sending, drafts, write } = useOutbox.getState()
    const back = sending[friend] ?? []
    setSending(friend, [])
    write(friend, [...back.map((m) => m.text), drafts[friend]].filter(Boolean).join('\n'))
    const songs = back.flatMap((m) => (m.track ? [m.track.title] : []))
    const why = isAbort(err) ? t('err.generic') : describeError(err)
    useUi.getState().toast(songs.length > 0 ? `${t('chat.songNotSent', { title: songs.join(', ') })} ${why}` : `${t('chat.notSent')} ${why}`, 'error')
  }
  resources.invalidate(chatKey(friend))
  resources.invalidate(CHATS)
}

/** Takes one of mine away, for both. */
export function useDeleteMessage(friend: string): (message: ChatMessage) => Promise<void> {
  return useCallback(
    async (message) => {
      try {
        await api.deleteMessage(message.id)
      } catch (err) {
        if (!isGone(err)) throw err // it was already deleted, from another device
      }
      resources.mutate<ChatPage>(chatKey(friend), (chat) => ({ ...chat, items: chat.items.filter((m) => m.id !== message.id) }))
      resources.invalidate(chatKey(friend))
      resources.invalidate(CHATS)
    },
    [friend]
  )
}

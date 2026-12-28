// What a push message says, and where touching it goes. Without the worker's own things, so that it can be tested.

export interface PushNote {
  from: string
  title: string
  body: string
  tag: string
}

/** To the page: a notification was touched / the browser gave another address. */
export const TAPPED = 'nocturne:chat'
export const CHANGED = 'nocturne:push-changed'

const ID = /^[A-Za-z0-9_-]{1,64}$/

export const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)
export const chatTag = (from: string): string => `chat:${from}`

/** Null for what this version does not know how to show. */
export function readNote(text: string | undefined): PushNote | null {
  try {
    const o = JSON.parse(text ?? '') as Record<string, unknown> | null
    if (o?.['type'] !== 'message' || !isId(o['from']) || typeof o['title'] !== 'string' || typeof o['body'] !== 'string') return null
    return { from: o['from'], title: o['title'], body: o['body'], tag: chatTag(o['from']) }
  } catch {
    return null
  }
}

/** The address that opens a conversation in a new window (see lib/pageLink.ts). */
export function chatAddress(from: string, scope: string): string {
  const url = new URL(scope)
  url.searchParams.set('chat', from)
  return url.href
}

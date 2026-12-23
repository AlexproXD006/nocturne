import { LruCache } from './lru'

/** Scroll position of each history entry (see `entryId` in the nav store). */
export const scrollMemory = new LruCache<number, number>(50)

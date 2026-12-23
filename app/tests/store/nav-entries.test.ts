import { beforeEach, describe, expect, it } from 'vitest'
import { useNav } from '@/store/nav'

const s = (): ReturnType<typeof useNav.getState> => useNav.getState()

beforeEach(() => s().reset())

describe('history entry ids', () => {
  it('go creates one; back, forward and replace keep it', () => {
    const home = s().entryId
    s().go({ name: 'liked' })
    const liked = s().entryId
    expect(liked).toBeGreaterThan(home)
    expect(s().ids).toEqual([home, liked])
    s().back()
    expect(s().entryId).toBe(home)
    s().forward()
    s().replace({ name: 'settings' })
    expect(s().entryId).toBe(liked)
    s().back()
    s().go({ name: 'liked' })
    expect(s().entryId).toBeGreaterThan(liked)
    expect(s().ids).toHaveLength(2)
  })

  it('stays parallel to the trimmed stack', () => {
    for (let i = 0; i < 60; i++) s().go({ name: 'album', id: String(i) })
    expect(s().ids).toHaveLength(s().stack.length)
    expect(s().entryId).toBe(s().ids.at(-1))
  })
})

import { describe, expect, it } from 'vitest'
import { countLines, isTimed, previewLines, resultLrc, resultText } from '@/lyrics/online'

const r = (lines: Array<[string, number | null]>) => ({ source: 'genius' as const, title: 't', artist: 'a', lines: lines.map(([text, start]) => ({ text, start })) })

describe('online lyrics helpers', () => {
  it('counts non-empty lines, builds text and LRC', () => {
    const x = r([['a', 1.5], ['', 3], ['b', 61.05]])
    expect(countLines(x)).toBe(2)
    expect(isTimed(x)).toBe(true)
    expect(resultText(x)).toBe('a\n\nb')
    expect(resultLrc(x)).toBe('[00:01.50] a\n[00:03.00]\n[01:01.05] b')
    expect(isTimed(r([['a', null]]))).toBe(false)
  })
  it('previews the first 20 lines and reports the rest', () => {
    const x = r(Array.from({ length: 25 }, (_, i) => [`l${i}`, null] as [string, null]))
    const p = previewLines(x)
    expect(p.shown).toHaveLength(20)
    expect(p.more).toBe(5)
  })
})

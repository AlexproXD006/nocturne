import { describe, expect, it } from 'vitest'
import { parseLrc, parsePlain } from '@/lyrics/lrc'

describe('translation glued to every line', () => {
  const texts = (s: string): string[] => parseLrc(s).lines.map((l) => l.text)

  it('keeps the original and its timing', () => {
    const p = parseLrc("[00:01.00]Hoy te vi^I saw you\n[00:02.00]Baby\n[00:03.00]No debo^I shouldn't\n[00:05.00]Tú y yo^You and I")
    expect(p.lines.map((l) => [l.time, l.text])).toEqual([[1000, 'Hoy te vi'], [2000, 'Baby'], [3000, 'No debo'], [5000, 'Tú y yo']])
    expect(parsePlain('a^b\nc^d\ne^f').lines.map((l) => l.text)).toEqual(['a', 'c', 'e'])
  })

  it('leaves a song that just uses the character alone', () => {
    expect(texts('[00:01.00]x^2 = 4\n[00:02.00]uno\n[00:03.00]^^')).toEqual(['x^2 = 4', 'uno', '^^'])
  })
})

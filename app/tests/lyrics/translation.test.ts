import { describe, expect, it } from 'vitest'
import { alignTranslation, badgeParts, fallbackTarget, isHumanTranslation, isSameLanguageError, languageName, parseSnippet, pickTarget } from '@/lyrics/translation'

describe('alignTranslation', () => {
  const orig = [
    { time: 1000, text: 'one' },
    { time: 2000, text: '' },
    { time: 3000, text: 'three' }
  ]
  it('maps by index when the lengths match and leaves empty lines untranslated', () => {
    expect(alignTranslation(orig, [{ text: 'uno' }, { text: 'x' }, { text: 'tres' }])).toEqual(['uno', null, 'tres'])
  })
  it('matches by start time (seconds) when the lengths differ', () => {
    const out = alignTranslation(orig, [{ text: 'uno', start: 1.1 }, { text: 'tres', start: 2.9 }])
    expect(out).toEqual(['uno', null, 'tres'])
    expect(alignTranslation(orig, [{ text: 'tres', start: 30 }])).toEqual([null, null, null])
  })
  it('pairs non-empty lines in order for plain lyrics', () => {
    const plain = [{ time: 0, text: 'a' }, { time: 0, text: '' }, { time: 0, text: 'b' }, { time: 0, text: 'c' }]
    expect(alignTranslation(plain, [{ text: 'A' }, { text: '' }, { text: 'B' }])).toEqual(['A', null, 'B', null])
  })
  it('classifies the source', () => {
    expect(isHumanTranslation('Genius')).toBe(true)
    expect(isHumanTranslation('machine')).toBe(false)
  })
})

describe('parseSnippet', () => {
  it('splits «…» marks into text parts', () => {
    expect(parseSnippet('say «hello» world')).toEqual([
      { text: 'say ', hit: false },
      { text: 'hello', hit: true },
      { text: ' world', hit: false }
    ])
  })
  it('tolerates unbalanced marks and never produces HTML', () => {
    expect(parseSnippet('«a <b>x</b>')).toEqual([{ text: 'a <b>x</b>', hit: true }])
    expect(parseSnippet('x» y')).toEqual([{ text: 'x', hit: false }, { text: ' y', hit: false }])
    expect(parseSnippet('')).toEqual([])
  })
})

describe('default translation target', () => {
  it('uses the app language, an explicit choice, or the fallback when the lyrics are in the app language', () => {
    expect(pickTarget({ app: 'es' })).toBe('es')
    expect(pickTarget({ app: 'es', detected: 'en' })).toBe('es')
    expect(pickTarget({ app: 'es', detected: 'es' })).toBe('en')
    expect(pickTarget({ app: 'en', detected: 'en' })).toBe('es')
    expect(pickTarget({ app: 'es', detected: 'es', chosen: 'fr' })).toBe('fr')
    expect(fallbackTarget('es')).toBe('en')
    expect(fallbackTarget('en')).toBe('es')
  })
  it('recognises the same_language error and builds the badge parts', () => {
    expect(isSameLanguageError(Object.assign(new Error('x'), { serverCode: 'same_language' }))).toBe(true)
    expect(isSameLanguageError(new Error('x'))).toBe(false)
    expect(languageName('es', 'es').toLowerCase()).toBe('español')
    expect(badgeParts({ source: 'nllb', lang: 'en', detected: 'es' }, 'es')).toEqual({ from: 'español', to: 'inglés', human: false })
    expect(badgeParts({ source: 'genius', lang: 'en', detected: null }, 'en')).toEqual({ from: undefined, to: 'English', human: true })
  })
})

import { describe, expect, it } from 'vitest'
import { passwordRules, passwordStrength, passwordValid } from '@/lib/password'

describe('password policy', () => {
  it('accepts a distinct, matching, long-enough password', () => {
    expect(passwordValid('temp-pass-1', 'Brand-new-77', 'Brand-new-77')).toBe(true)
  })

  it('rejects short, common, same-as-current, mismatched and empty-current', () => {
    expect(passwordRules('t', 'short1', 'short1').length).toBe(false)
    expect(passwordRules('t', 'x'.repeat(257), 'x'.repeat(257)).length).toBe(false)
    expect(passwordRules('t', 'Password123', 'Password123').notCommon).toBe(false)
    expect(passwordRules('t', 'aaaaaaaaaa', 'aaaaaaaaaa').notCommon).toBe(false)
    expect(passwordRules('same-pass-1', 'same-pass-1', 'same-pass-1').differs).toBe(false)
    expect(passwordRules('t', 'Brand-new-77', 'other').matches).toBe(false)
    expect(passwordValid('', 'Brand-new-77', 'Brand-new-77')).toBe(false)
    expect(passwordValid('temp', 'Password123', 'Password123')).toBe(false)
  })

  it('scores strength from 0 (empty) to 4 and caps policy failures', () => {
    expect(passwordStrength('')).toBe(0)
    expect(passwordStrength('short')).toBe(1)
    expect(passwordStrength('password123')).toBe(1)
    expect(passwordStrength('abcdefghij')).toBe(2)
    expect(passwordStrength('Abcdefghij1234')).toBeGreaterThanOrEqual(3)
    expect(passwordStrength('C0rrect-Horse-Battery!')).toBe(4)
  })
})

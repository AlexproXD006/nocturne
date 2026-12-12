/** Client-side mirror of the server's self-service password policy (POST /v1/me/password). */
export const PW_MIN = 8
export const PW_MAX = 256

const COMMON = new Set([
  'password', 'password1', 'password12', 'password123', 'passw0rd', 'p@ssw0rd', '12345678', '123456789',
  '1234567890', '11111111', '00000000', 'qwertyui', 'qwerty123', 'qwertyuiop', '1q2w3e4r', '1qaz2wsx',
  'abc12345', 'abcd1234', 'iloveyou', 'admin123', 'administrator', 'welcome1', 'welcome123', 'letmein1',
  'changeme', 'changeme123', 'contrasena', 'contrasena1', 'contraseña', 'contraseña1', 'contraseña123',
  'nocturne', 'nocturne123', 'hola1234', 'holamundo', '123123123', '987654321', 'asdfghjk', 'asdf1234'
])

export interface PasswordRules {
  length: boolean
  notCommon: boolean
  differs: boolean
  matches: boolean
}

export function passwordRules(current: string, next: string, confirm: string): PasswordRules {
  return {
    length: next.length >= PW_MIN && next.length <= PW_MAX,
    notCommon: next.length > 0 && !COMMON.has(next.toLowerCase()) && new Set(next).size >= 3,
    differs: next.length > 0 && next !== current,
    matches: next.length > 0 && next === confirm
  }
}

/** Every rule satisfied and the current password is filled in. */
export function passwordValid(current: string, next: string, confirm: string): boolean {
  const r = passwordRules(current, next, confirm)
  return current.length > 0 && r.length && r.notCommon && r.differs && r.matches
}

/** 0 (empty/very weak) .. 4 (strong). Length plus character variety; policy failures cap the score. */
export function passwordStrength(pw: string): 0 | 1 | 2 | 3 | 4 {
  if (!pw) return 0
  if (pw.length < PW_MIN || COMMON.has(pw.toLowerCase()) || new Set(pw).size < 3) return 1
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(pw)).length
  let score = 1
  if (pw.length >= 10) score++
  if (pw.length >= 14 && classes >= 2) score++
  if (classes >= 3 && pw.length >= 12) score++
  return Math.min(4, score) as 1 | 2 | 3 | 4
}

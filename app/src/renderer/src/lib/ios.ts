/**
 * An iPhone or iPad, in a browser or in the app: both run on WebKit, which silences Web Audio with the screen
 * locked and ignores the volume of an <audio>.
 */
export function onIos(): boolean {
  if (typeof navigator === 'undefined') return false
  // An iPad says it is a Mac, but Macs have no touch screen.
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
}

/** How long the keyboard takes to go away. */
const KEYBOARD_MS = 400

/**
 * The app on iOS: what scrolls is inside the page, which never moves itself. iOS does move it to make room for the
 * keyboard and may leave it there, so it is put back once nothing is being typed.
 */
export function keepPageInPlace(): () => void {
  document.documentElement.dataset['app'] = 'ios'
  let timer: ReturnType<typeof setTimeout> | undefined
  const settle = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (!document.activeElement?.matches('input, textarea, select, [contenteditable]')) window.scrollTo(0, 0)
    }, KEYBOARD_MS)
  }
  document.addEventListener('focusout', settle)
  document.addEventListener('visibilitychange', settle)
  window.visualViewport?.addEventListener('resize', settle)
  return () => {
    clearTimeout(timer)
    document.removeEventListener('focusout', settle)
    document.removeEventListener('visibilitychange', settle)
    window.visualViewport?.removeEventListener('resize', settle)
  }
}

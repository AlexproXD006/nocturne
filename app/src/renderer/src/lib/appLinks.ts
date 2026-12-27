export * from '../../../shared/appLinks'

/** How long an installed app has to come up before the page takes it for missing. */
export const APP_WAIT_MS = 1500

/**
 * Hands a link to the installed app. A browser does not say whether there is one, but the page loses the focus or is
 * hidden when it opens: `missing(true)` when neither happens, `missing(false)` if the app comes up after all.
 * Returns the function that stops watching.
 */
export function openInApp(
  url: string,
  missing: (yes: boolean) => void,
  go: (url: string) => void = (to) => {
    window.location.href = to
  }
): () => void {
  const timer = setTimeout(() => {
    window.removeEventListener('blur', taken)
    missing(true)
  }, APP_WAIT_MS)
  const taken = (): void => {
    clearTimeout(timer)
    missing(false)
  }
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') taken()
  }
  window.addEventListener('blur', taken)
  document.addEventListener('visibilitychange', onVisibility)
  go(url)
  return () => {
    clearTimeout(timer)
    window.removeEventListener('blur', taken)
    document.removeEventListener('visibilitychange', onVisibility)
  }
}

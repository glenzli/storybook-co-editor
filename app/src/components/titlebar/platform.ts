/** The desktop macOS window has native controls overlaid on the WebView. */
export function isMacOSDesktop(): boolean {
  return typeof navigator !== 'undefined' && /^Mac/i.test(navigator.platform);
}

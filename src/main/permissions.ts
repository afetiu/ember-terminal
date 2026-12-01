import { session, type WebContents } from 'electron'

/**
 * What web content in Ember may ask for.
 *
 * The microphone goes to the app's own page only, audio only, for Assistant mode
 * (renderer/assistant). The app's own page (file://) may read the clipboard for Ctrl+V.
 * Nothing loaded from the bridge gets either, because panel documents carry model-authored
 * markup. The page also has to be a top-level window's: a panel <webview> cannot be
 * file:// today (main rewrites its src), but if one ever were, it would still be model
 * content and still get nothing — and a frame inside the page gets nothing either.
 */
export function registerPermissions(): void {
  // The dev server's page is the app's own page too (electron-vite dev).
  const dev = process.env['ELECTRON_RENDERER_URL'] ?? ''
  const ownPage = (url: string) => url.startsWith('file://') || (!!dev && url.startsWith(dev))
  const ownWindow = (wc: WebContents | null) => !!wc && wc.getType() === 'window'
  const clipboard = (permission: string) => permission === 'clipboard-read' || permission === 'clipboard-sanitized-write'
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const own = ownWindow(wc) && details.isMainFrame !== false && ownPage(details?.requestingUrl ?? '')
    if (permission === 'media') {
      const types = (details as { mediaTypes?: string[] }).mediaTypes ?? []
      callback(own && types.length > 0 && types.every((t) => t === 'audio'))
      return
    }
    callback(clipboard(permission) && own)
  })
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin, details) => {
    const own = ownWindow(wc) && details.isMainFrame !== false && ownPage(origin)
    if (permission === 'media') return own && (details as { mediaType?: string }).mediaType !== 'video'
    return clipboard(permission) && own
  })
}

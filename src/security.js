'use strict'

// Navigation + permission hardening for the Harness window.
// Only local Harness (http://127.0.0.1|localhost) and file: URLs are trusted
// inside the app window; everything else opens in the system browser.

const { shell } = require('electron')

function isHarnessUrl(rawUrl) {
  try {
    const url = new URL(rawUrl)
    return (
      url.protocol === 'http:' &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
    )
  } catch {
    return false
  }
}

function isTrustedAppUrl(rawUrl) {
  try {
    if (new URL(rawUrl).protocol === 'file:') return true
  } catch {
    return false
  }
  return isHarnessUrl(rawUrl)
}

function canGrantPermission(permission, requestingUrl, isMainFrame) {
  // Web UI only needs sanitized clipboard writes from its own main frame.
  return (
    permission === 'clipboard-sanitized-write' &&
    isMainFrame === true &&
    typeof requestingUrl === 'string' &&
    isHarnessUrl(requestingUrl)
  )
}

function secureWindow(window) {
  const openExternal = (url) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url)
    }
  }

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isTrustedAppUrl(url)) return { action: 'allow' }
    openExternal(url)
    return { action: 'deny' }
  })

  window.webContents.on('will-navigate', (event, url) => {
    if (isTrustedAppUrl(url)) return
    event.preventDefault()
    openExternal(url)
  })

  window.webContents.on('will-attach-webview', (event) => event.preventDefault())

  window.webContents.session.setPermissionCheckHandler(
    (_wc, permission, requestingOrigin, details) =>
      canGrantPermission(permission, details?.requestingUrl ?? requestingOrigin, details?.isMainFrame ?? false)
  )
  window.webContents.session.setPermissionRequestHandler(
    (_wc, permission, callback, details) => {
      callback(canGrantPermission(permission, details?.requestingUrl, details?.isMainFrame ?? false))
    }
  )
}

module.exports = { isHarnessUrl, isTrustedAppUrl, canGrantPermission, secureWindow }

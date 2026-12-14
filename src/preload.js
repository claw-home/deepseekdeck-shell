'use strict'

// Runs with contextIsolation + sandbox. Exposes a tiny, frozen bridge so the
// loading screen (and, if ever needed, the Harness UI) can talk to the main
// process without Node privileges in the renderer.

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld(
  'harnessDeck',
  Object.freeze({
    // Loading screen -> main
    getStatus: () => ipcRenderer.invoke('runtime:status'),
    retry: () => ipcRenderer.invoke('runtime:retry'),
    quit: () => ipcRenderer.invoke('app:quit'),
    openLog: () => ipcRenderer.invoke('runtime:open-log'),
    onStatus: (handler) => {
      if (typeof handler !== 'function') return () => {}
      const listener = (_event, snapshot) => handler(snapshot)
      ipcRenderer.on('runtime:status-changed', listener)
      return () => ipcRenderer.removeListener('runtime:status-changed', listener)
    }
  })
)

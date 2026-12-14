import { contextBridge, ipcRenderer } from 'electron'

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== window.location.origin ||
      event.data !== 'start-orpc-client' || event.ports.length !== 1) return
  ipcRenderer.postMessage('start-orpc-server', null, [event.ports[0]])
})

contextBridge.exposeInMainWorld('electronAPI', {
  minimize: () => ipcRenderer.invoke('window:minimize'),
  maximizeToggle: () => ipcRenderer.invoke('window:maximize-toggle'),
  quit: () => ipcRenderer.invoke('window:quit'),
})

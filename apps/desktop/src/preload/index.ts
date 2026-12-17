import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== window.location.origin ||
      event.data !== 'start-orpc-client' || event.ports.length !== 1) return
  ipcRenderer.postMessage('start-orpc-server', null, [event.ports[0]])
})

contextBridge.exposeInMainWorld('electronAPI', {
  minimize: () => ipcRenderer.invoke('window:minimize'),
  maximizeToggle: () => ipcRenderer.invoke('window:maximize-toggle'),
  quit: () => ipcRenderer.invoke('window:quit'),
  getUpdateState: () => ipcRenderer.invoke('update:get-state'),
  checkForUpdate: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  restartToUpdate: () => ipcRenderer.invoke('update:restart'),
  onUpdateState: (callback: (state: UpdateState) => void) => {
    const listener = (_event: IpcRendererEvent, state: UpdateState) => callback(state)
    ipcRenderer.on('update:state', listener)
    return () => ipcRenderer.removeListener('update:state', listener)
  },
})

type UpdateState = {
  enabled: boolean
  status: 'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'unavailable' | 'error'
  version?: string
  currentVersion?: string
  percent?: number
  message?: string
}

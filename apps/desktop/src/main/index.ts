import { app, BrowserWindow, Menu, shell, ipcMain, session, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'path'
import { RPCHandler } from '@orpc/server/message-port'
import { onError } from '@orpc/server'
import { createRouter } from '@electron-template/api'
import { backupDatabase, initDatabase, closeSqlite, runMigrations } from '@electron-template/db'
import { store as settingsStore } from './settings.js'
import { closeProject } from './projects.js'
import { autoUpdater } from 'electron-updater'
import { updateTarget } from './update-target.js'

// Set in update-target.ts only after configuring this generated app's own public GitHub
// repository and signed release workflow. Development builds stay disabled.
const updatesEnabled = updateTarget.enabled
const updateOwner = updateTarget.owner
const updateRepo = updateTarget.repo
// Reserved for CI-prepared test builds; the committed default leaves it unset. It must be an
// http loopback feed on 127.0.0.1. Any other value fails closed, and the signed GitHub feed is never replaced.
const previewFeedUrl = updateTarget.feedUrl ?? ''

function updateFeed(): { provider: 'github'; owner: string; repo: string } | { provider: 'generic'; url: string } | null {
  if (previewFeedUrl !== '') {
    try {
      const url = new URL(previewFeedUrl)
      if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.username === '' && url.password === '') {
        return { provider: 'generic', url: url.href }
      }
    } catch {
      // Malformed preview feed: updates stay disabled.
    }
    return null
  }
  if (!/^[a-z0-9-]+$/i.test(updateOwner) || !/^[a-z0-9-]+$/i.test(updateRepo)) return null
  return { provider: 'github', owner: updateOwner, repo: updateRepo }
}

const mainDirectory = dirname(fileURLToPath(import.meta.url))
const dataPath = join(app.getPath('userData'), 'data')
const handle = initDatabase({ dataPath })

const router = createRouter(handle.db, settingsStore)
const handler = new RPCHandler(router, {
  interceptors: [
    onError((error) => {
      console.error('[RPCHandler error]', error)
    })
  ]
})

function getDevOrigin(): string {
  const rendererUrl = process.env.ELECTRON_RENDERER_URL
  if (!rendererUrl) {
    throw new Error('Electron development server did not provide ELECTRON_RENDERER_URL')
  }

  // The dev server binds 127.0.0.1 on whichever port Vite actually got, so only the
  // loopback origin shape is checked here; the port is whatever the server reports.
  const url = new URL(rendererUrl)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port === '' ||
      url.username || url.password || url.pathname !== '/') {
    throw new Error(`Refusing untrusted Electron renderer URL: ${rendererUrl}`)
  }
  return url.origin
}

const devOrigin = app.isPackaged ? undefined : getDevOrigin()
const devWebSocketOrigin = devOrigin?.replace(/^http:/, 'ws:')
const rendererPath = join(mainDirectory, '../renderer/index.html')
const windows = new Set<BrowserWindow>()
let updateState: UpdateState = { enabled: updatesEnabled, status: 'disabled' }
let updateDownloadStarted = false
let quitForUpdate = false
let dataStoresClosed = false

type UpdateState = {
  enabled: boolean
  status: 'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'unavailable' | 'error'
  version?: string
  currentVersion?: string
  percent?: number
  message?: string
}

function closeDataStores() {
  if (dataStoresClosed) return
  dataStoresClosed = true
  closeProject()
  closeSqlite(handle)
}

function currentUpdateState(): UpdateState {
  return { ...updateState, currentVersion: app.getVersion() }
}

function sendUpdateState() {
  for (const window of windows) window.webContents.send('update:state', currentUpdateState())
}

async function checkForUpdates(): Promise<UpdateState> {
  if (!updateState.enabled || updateState.status === 'checking' || updateState.status === 'downloading') return updateState
  updateState = { enabled: true, status: 'checking' }
  sendUpdateState()
  try {
    await autoUpdater.checkForUpdates()
  } catch {
    updateState = { enabled: true, status: 'error', message: 'Update check failed. Try again later.' }
    sendUpdateState()
  }
  return updateState
}

function startUpdater() {
  const feed = updateFeed()
  if (!updatesEnabled || !app.isPackaged || process.platform !== 'win32' || process.arch !== 'x64' || feed === null) return

  autoUpdater.setFeedURL(feed)
  // Only the explicit unsigned test-prerelease build sets allowPrerelease; every other build keeps the updater default.
  if (updateTarget.allowPrerelease === true) autoUpdater.allowPrerelease = true
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  updateState = { enabled: true, status: 'idle' }
  autoUpdater.on('update-available', info => {
    updateState = { enabled: true, status: 'available', version: info.version }
    sendUpdateState()
  })
  autoUpdater.on('update-not-available', () => {
    updateState = { enabled: true, status: 'unavailable' }
    sendUpdateState()
  })
  autoUpdater.on('download-progress', progress => {
    updateState = { enabled: true, status: 'downloading', percent: Math.max(0, Math.min(100, progress.percent)) }
    sendUpdateState()
  })
  autoUpdater.on('update-downloaded', info => {
    updateState = { enabled: true, status: 'downloaded', version: info.version, percent: 100 }
    sendUpdateState()
  })
  autoUpdater.on('error', () => {
    updateState = { enabled: true, status: 'error', message: 'Update check or download failed. Try again later.' }
    updateDownloadStarted = false
    sendUpdateState()
  })
  updateState = { enabled: true, status: 'idle' }
  sendUpdateState()
  // Discover releases on launch; downloads and restarts still require user action.
  void checkForUpdates()
}

function trustedDocument(url: string): boolean {
  const location = new URL(url)
  if (!app.isPackaged) return location.origin === devOrigin
  location.hash = ''
  return location.href === pathToFileURL(rendererPath).href
}

function senderWindow(event: IpcMainEvent | IpcMainInvokeEvent) {
  const window = BrowserWindow.fromWebContents(event.sender)
  const frame = event.senderFrame
  if (!window || !windows.has(window) || !frame || frame !== event.sender.mainFrame ||
      !trustedDocument(frame.url)) throw new Error('Unexpected IPC sender')
  return window
}

function createWindow(): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    autoHideMenuBar: true,
    frame: false,              // removes native chrome
    titleBarStyle: 'hidden',   // macOS: hides traffic lights
    webPreferences: {
      preload: join(mainDirectory, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  windows.add(mainWindow)
  mainWindow.once('closed', () => windows.delete(mainWindow))
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!trustedDocument(url)) event.preventDefault()
  })
  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (new URL(details.url).protocol === 'https:') void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('console-message', (event) => {
    const { level, message, lineNumber, sourceId } = event
    console.log(`[renderer ${level.toUpperCase()}] ${message} (${sourceId}:${lineNumber})`)
  })

  if (app.isPackaged) void mainWindow.loadFile(rendererPath)
  else void mainWindow.loadURL(devOrigin!)
  return mainWindow
}

app.whenReady().then(async () => {
  // Use SQLite's online backup API so WAL contents are included before schema changes.
  await backupDatabase(handle, dataPath, app.getVersion())
  runMigrations(handle.db)
  Menu.setApplicationMenu(null)

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const csp = app.isPackaged
      ? // Prod: no inline scripts (bundled), inline styles allowed (Tailwind/shadcn inject <style> tags).
        "default-src 'self' file:; " +
        "script-src 'self' file:; " +
        "style-src 'self' file: 'unsafe-inline'; " +
        "img-src 'self' file: data:; " +
        "connect-src 'self' file:; " +
        "font-src 'self' file: data:; " +
        "object-src 'none'; " +
        "base-uri 'none'; " +
        "form-action 'none'; " +
        "frame-ancestors 'none';"
      : // Dev: Vite HMR needs inline scripts + WebSocket to the dev server.
        `default-src 'self' ${devOrigin}; ` +
        `script-src 'self' ${devOrigin} 'unsafe-inline'; ` +
        `style-src 'self' ${devOrigin} 'unsafe-inline'; ` +
        "img-src 'self' data:; " +
        `connect-src 'self' ${devWebSocketOrigin} ${devOrigin}; ` +
        "font-src 'self' data:; " +
        "object-src 'none'; " +
        "base-uri 'none';"

    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    })
  })

  ipcMain.on('start-orpc-server', async (event) => {
    try {
      senderWindow(event)
    } catch {
      for (const port of event.ports) port.close()
      return
    }
    if (event.ports.length !== 1) {
      for (const port of event.ports) port.close()
      return
    }
    const [serverPort] = event.ports
    handler.upgrade(serverPort)
    serverPort.start()
  })

  ipcMain.handle('window:minimize', event => senderWindow(event).minimize())
  ipcMain.handle('window:maximize-toggle', event => {
    const window = senderWindow(event)
    if (window.isMaximized()) window.unmaximize()
    else window.maximize()
  })
  ipcMain.handle('window:quit', event => {
    senderWindow(event)
    app.quit()
  })
  ipcMain.handle('update:get-state', event => {
    senderWindow(event)
    return currentUpdateState()
  })
  ipcMain.handle('update:check', async event => {
    senderWindow(event)
    return checkForUpdates()
  })
  ipcMain.handle('update:download', async event => {
    senderWindow(event)
    if (updateState.status !== 'available' || updateDownloadStarted) return updateState
    updateDownloadStarted = true
    updateState = { ...updateState, status: 'downloading', percent: 0 }
    sendUpdateState()
    try {
      await autoUpdater.downloadUpdate()
    } catch {
      updateDownloadStarted = false
      updateState = { enabled: true, status: 'error', message: 'Update download failed. Try again later.' }
      sendUpdateState()
    }
    return updateState
  })
  ipcMain.handle('update:restart', event => {
    senderWindow(event)
    if (updateState.status !== 'downloaded' || quitForUpdate) return
    quitForUpdate = true
    closeDataStores()
    autoUpdater.quitAndInstall(false, true)
  })
  createWindow()
  startUpdater()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })
}).catch(error => {
  console.error('[startup] Failed to back up or migrate the application database.', error)
  closeDataStores()
  app.quit()
})

app.on('before-quit', () => {
  if (quitForUpdate) return
  closeDataStores()
})

// Electron's default SIGINT handling exits the process directly. On Windows,
// Ctrl+C from the dev console must go through app.quit() so before-quit can
// close SQLite and the project database before electron-vite tears down Vite.
if (process.platform === 'win32') {
  process.on('SIGINT', () => app.quit())
}

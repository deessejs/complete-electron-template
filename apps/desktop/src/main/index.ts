import { app, BrowserWindow, Menu, shell, ipcMain, session, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'path'
import { RPCHandler } from '@orpc/server/message-port'
import { onError } from '@orpc/server'
import { createRouter } from '@electron-template/api'
import { initDatabase, closeSqlite, runMigrations } from '@electron-template/db'
import { store as settingsStore } from './settings.js'
import { closeProject } from './projects.js'

const mainDirectory = dirname(fileURLToPath(import.meta.url))
const dataPath = join(app.getPath('userData'), 'data')
const handle = initDatabase({ dataPath, backup: true })
runMigrations(handle.db)

const router = createRouter(handle.db, settingsStore)
const handler = new RPCHandler(router, {
  interceptors: [
    onError((error) => {
      console.error('[RPCHandler error]', error)
    })
  ]
})

const devOrigin = 'http://127.0.0.1:5173'
const rendererPath = join(mainDirectory, '../renderer/index.html')
const windows = new Set<BrowserWindow>()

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
  else void mainWindow.loadURL(devOrigin)
  return mainWindow
}

app.whenReady().then(async () => {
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
        "default-src 'self' http://127.0.0.1:5173; " +
        "script-src 'self' http://127.0.0.1:5173 'unsafe-inline'; " +
        "style-src 'self' http://127.0.0.1:5173 'unsafe-inline'; " +
        "img-src 'self' data:; " +
        "connect-src 'self' ws://127.0.0.1:5173 http://127.0.0.1:5173; " +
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
  createWindow()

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
})

app.on('before-quit', () => {
  closeProject()
  closeSqlite(handle)
})

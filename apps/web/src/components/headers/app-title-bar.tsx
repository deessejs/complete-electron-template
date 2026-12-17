import { useEffect, useState } from "react"
import { Download, Minus, RotateCw, Square, X } from "lucide-react"
import { Button } from "@electron-template/ui/components/button"

// Type declaration for the preload-exposed API.
// Must stay in sync with apps/desktop/src/preload/index.ts
declare global {
  interface Window {
    electronAPI?: {
      minimize: () => Promise<void>
      maximizeToggle: () => Promise<void>
      quit: () => Promise<void>
      getUpdateState: () => Promise<UpdateState>
      checkForUpdate: () => Promise<UpdateState>
      downloadUpdate: () => Promise<UpdateState>
      restartToUpdate: () => Promise<void>
      onUpdateState: (callback: (state: UpdateState) => void) => () => void
    }
  }
  interface UpdateState {
    enabled: boolean
    status:
      | "disabled"
      | "idle"
      | "checking"
      | "available"
      | "downloading"
      | "downloaded"
      | "unavailable"
      | "error"
    version?: string
    currentVersion?: string
    percent?: number
    message?: string
  }
}

export function AppTitleBar() {
  const [update, setUpdate] = useState<UpdateState | null>(null)
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    const api = window.electronAPI
    if (!api) return
    void api.getUpdateState().then(setUpdate)
    return api.onUpdateState(setUpdate)
  }, [])

  const updateControl =
    update?.enabled && !dismissed ? (
      <div
        className="mr-2 flex items-center gap-2 text-xs"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
      >
        {update.currentVersion ? (
          <span>Installed version {update.currentVersion}</span>
        ) : null}
        {update.status === "idle" ||
        update.status === "unavailable" ||
        update.status === "error" ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void window.electronAPI?.checkForUpdate()}
          >
            <RotateCw className="mr-1 size-3.5" /> Check for updates
          </Button>
        ) : null}
        {update.status === "checking" ? (
          <span>Checking for updates…</span>
        ) : null}
        {update.status === "available" ? (
          <>
            <span>Version {update.version} is available</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void window.electronAPI?.downloadUpdate()}
            >
              <Download className="mr-1 size-3.5" /> Download
            </Button>
          </>
        ) : null}
        {update.status === "downloading" ? (
          <span>Downloading update: {Math.floor(update.percent ?? 0)}%</span>
        ) : null}
        {update.status === "downloaded" ? (
          <>
            <span>Version {update.version} is ready</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void window.electronAPI?.restartToUpdate()}
            >
              Restart to update
            </Button>
          </>
        ) : null}
        {update.status === "error" ? (
          <span role="status">{update.message}</span>
        ) : null}
        {update.status === "unavailable" ? (
          <span role="status">You’re up to date</span>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => setDismissed(true)}>
          Later
        </Button>
      </div>
    ) : null

  return (
    <header
      className="sticky top-0 z-50 flex h-8 items-center justify-end gap-1 border-b border-border bg-background px-2"
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
      onDoubleClick={() => window.electronAPI?.maximizeToggle()}
    >
      <div className="flex-1" />
      {updateControl}
      <div
        className="flex items-center gap-1"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
      >
        <Button
          variant="ghost"
          size="icon"
          onClick={() => window.electronAPI?.minimize()}
          aria-label="Minimize"
        >
          <Minus className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => window.electronAPI?.maximizeToggle()}
          aria-label="Maximize"
        >
          <Square className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => window.electronAPI?.quit()}
          aria-label="Quit"
        >
          <X className="size-3.5" />
        </Button>
      </div>
    </header>
  )
}

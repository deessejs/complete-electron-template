# CI regression proof for Ctrl+C propagation through the documented direct dev command.
# It targets the shared runner console and owns the only Electron/Vite launch in that console.
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ConsoleControl {
  [DllImport("Kernel32.dll", SetLastError = true)]
  public static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint processGroupId);

  public static void IgnoreCancelKeyPress(object sender, ConsoleCancelEventArgs args) {
    args.Cancel = true;
  }

  public static void InstallCancelHandler() {
    Console.CancelKeyPress += IgnoreCancelKeyPress;
  }

  public static void RemoveCancelHandler() {
    Console.CancelKeyPress -= IgnoreCancelKeyPress;
  }
}
'@

[ConsoleControl]::InstallCancelHandler()

function Get-PortOwner([int]$Port) {
  $connection = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($connection) { return [int]$connection.OwningProcess }
  return $null
}

function Get-DescendantProcessIds([int]$RootId) {
  $all = Get-CimInstance Win32_Process
  $ids = [System.Collections.Generic.HashSet[int]]::new()
  [void]$ids.Add($RootId)
  do {
    $changed = $false
    foreach ($process in $all) {
      if ($ids.Contains([int]$process.ParentProcessId) -and $ids.Add([int]$process.ProcessId)) { $changed = $true }
    }
  } while ($changed)
  return $ids
}

function Invoke-DevLaunch([int]$Attempt) {
  $port = 5173
  if (Get-PortOwner $port) { throw "Port $port was occupied before attempt $Attempt; refusing to inspect or stop another process." }

  $pnpm = (Get-Command pnpm.cmd).Source
  $logPath = Join-Path $env:RUNNER_TEMP "dev-ctrlc-$Attempt.log"
  $process = Start-Process -FilePath $pnpm -ArgumentList @('--filter', 'desktop', 'dev') -WorkingDirectory $env:GITHUB_WORKSPACE -PassThru -NoNewWindow -RedirectStandardOutput $logPath
  try {
    $deadline = (Get-Date).AddMinutes(3)
    $portOwner = $null
    while ((Get-Date) -lt $deadline) {
      $process.Refresh()
      if ($process.HasExited) { throw "Dev launcher exited early with code $($process.ExitCode). Log: $logPath" }
      $portOwner = Get-PortOwner $port
      if ($portOwner) { break }
      Start-Sleep -Milliseconds 500
    }
    if (-not $portOwner) { throw "Vite did not listen on 127.0.0.1:$port. Log: $logPath" }
    $electron = $null
    $ownedBeforeInterrupt = $null
    $electronDeadline = (Get-Date).AddSeconds(30)
    do {
      $ownedBeforeInterrupt = Get-DescendantProcessIds $process.Id
      $processes = Get-CimInstance Win32_Process | Where-Object {
        $ownedBeforeInterrupt.Contains([int]$_.ProcessId)
      }
      $electron = $processes | Where-Object { $_.Name -ieq 'electron.exe' } | Select-Object -First 1
      if ($electron) { break }
      $process.Refresh()
      if ($process.HasExited) { throw "Dev launcher exited before Electron started with code $($process.ExitCode). Log: $logPath" }
      Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $electronDeadline)
    if (-not $electron) {
      $details = ($processes | ForEach-Object { "$($_.ProcessId) $($_.Name) $($_.CommandLine)" }) -join [Environment]::NewLine
      throw "Electron was not found in the direct dev launcher's process tree. Processes: $details. Log: $logPath"
    }
    if (-not $ownedBeforeInterrupt.Contains($portOwner)) {
      throw "Port $port is owned by PID $portOwner, outside the direct dev launcher's process tree."
    }

    # CTRL_C_EVENT (0) is the Win32 console interrupt used by Ctrl+C. It is not a forced kill.
    if (-not [ConsoleControl]::GenerateConsoleCtrlEvent(0, 0)) {
      $errorCode = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
      throw "GenerateConsoleCtrlEvent(Ctrl+C) failed with Win32 error $errorCode."
    }

    if (-not $process.WaitForExit(30000)) {
      throw "The pnpm dev launcher did not return after Ctrl+C. Log: $logPath"
    }
    $process.Refresh()
    if ($process.ExitCode -eq 0) { Write-Output "attempt ${Attempt}: Ctrl+C returned the launcher successfully" }
    else { Write-Output "attempt ${Attempt}: Ctrl+C returned launcher exit code $($process.ExitCode)" }

    $deadline = (Get-Date).AddSeconds(30)
    do {
      $listener = Get-PortOwner $port
      $remaining = @($ownedBeforeInterrupt | Where-Object { $_ -ne $process.Id -and (Get-Process -Id $_ -ErrorAction SilentlyContinue) })
      if (-not $listener -and $remaining.Count -eq 0) { break }
      Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)

    if (Get-PortOwner $port) { throw "Vite port $port remained occupied after Ctrl+C." }
    $remaining = @($ownedBeforeInterrupt | Where-Object { $_ -ne $process.Id -and (Get-Process -Id $_ -ErrorAction SilentlyContinue) })
    if ($remaining.Count) { throw "Processes from the owned launch remain after Ctrl+C: $($remaining -join ', ')" }
    Write-Output "attempt ${Attempt}: owned process descendants exited and port $port is free"
  }
  finally {
    $process.Refresh()
    if (-not $process.HasExited) {
      # Failure cleanup is limited to this launcher's process tree.
      & taskkill.exe /PID $process.Id /T /F | Out-Null
      $process.WaitForExit(15000) | Out-Null
    }
  }
}

try {
  Invoke-DevLaunch 1
  Invoke-DevLaunch 2
  Write-Output 'Windows Ctrl+C dev shutdown proof passed: two direct launches started, interrupted, and released the Vite port.'
}
finally {
  [ConsoleControl]::RemoveCancelHandler()
}

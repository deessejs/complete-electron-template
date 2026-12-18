# Windows-native helper for the CI harnesses (scripts/windows-installer-smoke.mjs, scripts/windows-update-proof.mjs,
# scripts/test-windows-registry-enumeration.mjs). Runs only on the Windows runner.
#
# Reads one JSON request from stdin, writes one JSON result to stdout, and exits 1 with the message on stderr when an
# operation cannot be completed. Nothing reads a registry value as a command: values are returned as text and parsed
# by the Node harness. Every operation is read-only except the two fixture operations, which can only create and
# delete keys under the CI fixture name pattern below.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ProofNative {
  [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("shell32.dll")] public static extern int SHGetKnownFolderPath(ref Guid rfid, uint dwFlags, IntPtr hToken, out IntPtr ppszPath);
  [DllImport("ole32.dll")] public static extern void CoTaskMemFree(IntPtr pv);
  public static string KnownFolder(string id) {
    Guid g = new Guid(id);
    IntPtr p;
    int hr = SHGetKnownFolderPath(ref g, 0, IntPtr.Zero, out p);
    if (hr != 0) throw new System.ComponentModel.Win32Exception(hr);
    try { return Marshal.PtrToStringUni(p); } finally { CoTaskMemFree(p); }
  }
}
'@

$UninstallPath = 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'
$FixturePattern = '^SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ci-fixture-[a-z-]+-[0-9a-f]{32}$'
$Root = [System.Windows.Automation.AutomationElement]::RootElement
$ControlWalker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$ButtonName = 'ControlType.Button'

# One raw-view descendants query per element: IUIAutomationElement.FindAll(TreeScope_Descendants, TrueCondition), the
# same call the known-good desktop-automation harness on main made. The control-view walker used before this change
# listed only the render host pane for the packaged renderer, with no children.
function Get-Descendants($Element) {
  $found = New-Object System.Collections.Generic.List[System.Windows.Automation.AutomationElement]
  $all = $Element.FindAll(
    [System.Windows.Automation.TreeScope]::Descendants,
    [System.Windows.Automation.Condition]::TrueCondition)
  for ($i = 0; $i -lt $all.Count; $i++) { $found.Add($all[$i]) }
  return ,$found
}

function Get-AppWindow([object[]]$ProcessIds) {
  $child = $ControlWalker.GetFirstChild($Root)
  while ($null -ne $child) {
    if ($ProcessIds -contains $child.Current.ProcessId) { return $child }
    $child = $ControlWalker.GetNextSibling($child)
  }
  return $null
}

function Get-TopLevelWindows([object[]]$ProcessIds) {
  $list = @()
  $child = $ControlWalker.GetFirstChild($Root)
  while ($null -ne $child) {
    if ($ProcessIds -contains $child.Current.ProcessId) {
      $list += [pscustomobject]@{
        title = [string]$child.Current.Name
        class = [string]$child.Current.ClassName
        pid = [int]$child.Current.ProcessId
      }
    }
    $child = $ControlWalker.GetNextSibling($child)
  }
  return ,$list
}

function Get-StringValue($Key, [string]$Name) {
  $value = $Key.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($value -is [string]) { return $value }
  return $null
}

function Click-Center($Element) {
  $rect = $Element.Current.BoundingRectangle
  [void][ProofNative]::SetCursorPos([int]($rect.X + $rect.Width / 2), [int]($rect.Y + $rect.Height / 2))
  [ProofNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  [ProofNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
}

function Normalize-Text([string]$Text) {
  return (($Text -replace '\s+', ' ').Trim())
}

function Op-KnownFolder($Request) {
  @{ path = [ProofNative]::KnownFolder([string]$Request.guid) }
}

function Op-UninstallEntries($Request) {
  $views = @(
    @{ view = 'current-user'; hive = [Microsoft.Win32.RegistryHive]::CurrentUser; registryView = [Microsoft.Win32.RegistryView]::Default },
    @{ view = 'machine-64'; hive = [Microsoft.Win32.RegistryHive]::LocalMachine; registryView = [Microsoft.Win32.RegistryView]::Registry64 },
    @{ view = 'machine-32'; hive = [Microsoft.Win32.RegistryHive]::LocalMachine; registryView = [Microsoft.Win32.RegistryView]::Registry32 }
  )
  $entries = @()
  foreach ($item in $views) {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($item.hive, $item.registryView)
    try {
      $root = $base.OpenSubKey($UninstallPath, $false)
      if ($null -eq $root) { continue }
      try {
        foreach ($name in $root.GetSubKeyNames()) {
          $child = $root.OpenSubKey($name, $false)
          if ($null -eq $child) { throw "Cannot read the $($item.view) uninstall entry $name" }
          try {
            $entries += [pscustomobject]@{
              view = $item.view
              key = $name
              DisplayName = (Get-StringValue $child 'DisplayName')
              DisplayVersion = (Get-StringValue $child 'DisplayVersion')
              InstallLocation = (Get-StringValue $child 'InstallLocation')
              DisplayIcon = (Get-StringValue $child 'DisplayIcon')
              UninstallString = (Get-StringValue $child 'UninstallString')
            }
          } finally { $child.Close() }
        }
      } finally { $root.Close() }
    } finally { $base.Close() }
  }
  @{ entries = @($entries) }
}

function Op-FileVersion($Request) {
  try {
    $version = (Get-Item -LiteralPath ([string]$Request.path) -ErrorAction Stop).VersionInfo.ProductVersion
    @{ version = [string]$version }
  } catch {
    @{ version = $null }
  }
}

function Op-Signature($Request) {
  $signature = Get-AuthenticodeSignature -LiteralPath ([string]$Request.path)
  $subject = $null
  if ($signature.SignerCertificate) { $subject = [string]$signature.SignerCertificate.Subject }
  @{ Status = [string]$signature.Status; Subject = $subject }
}

function Op-ProcessesUnder($Request) {
  $dir = [string]$Request.dir
  # An empty folder would match every process path; refuse rather than match the whole machine.
  if ([string]::IsNullOrWhiteSpace($dir)) { throw 'refusing to match processes with an empty install folder' }
  @{ processes = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($dir, 'OrdinalIgnoreCase') } | Select-Object Id, ProcessName) }
}

function Op-ProcessesInstaller($Request) {
  $stem = [string]$Request.stem
  $programsRoot = [string]$Request.programsRoot
  @{ processes = @(Get-Process | Where-Object { ($_.ProcessName -eq $stem) -or ($_.Path -and $_.Path.StartsWith($programsRoot, 'OrdinalIgnoreCase')) } | Select-Object Id, ProcessName) }
}

function Op-ProcessesNamed($Request) {
  @{ processes = @(Get-Process -Name ([string]$Request.name) -ErrorAction SilentlyContinue | Select-Object Id, ProcessName) }
}

function Op-WindowState($Request) {
  $pids = @($Request.pids)
  if ($pids.Count -eq 0) { return @{ found = $false; windows = @(); names = @() } }
  $windows = Get-TopLevelWindows $pids
  $window = Get-AppWindow $pids
  if ($null -eq $window) { return @{ found = $false; windows = $windows; names = @() } }
  $names = @()
  foreach ($element in Get-Descendants $window) { $names += [string]$element.Current.Name }
  $handle = [IntPtr]::new([int64]$window.Current.NativeWindowHandle)
  @{
    found = $true
    handle = [int64]$window.Current.NativeWindowHandle
    hung = [ProofNative]::IsHungAppWindow($handle)
    names = @($names)
    windows = $windows
  }
}

# Failure evidence only: a PNG of the app window as it is on screen, and the UI Automation elements the helper can see.
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ProofMsaa {
  [DllImport("oleacc.dll")] public static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint dwObjectID, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppvObject);
}
"@
# Visual path: the app window read as pixels. Windows OCR (Windows.Media.Ocr, built into Windows 10 and later) reads
# the words of a screenshot of the window; clicks are real mouse input at a position relative to the window, taken from
# that screenshot. Nothing inside the app is read or called.
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$script:AsTaskOperation = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1

function Await-WinRt($Operation, [Type]$ResultType) {
  $task = $script:AsTaskOperation.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
  $task.Wait()
  return $task.Result
}

function Save-WindowPng($Rect, [string]$Path) {
  $width = [int]$Rect.Width
  $height = [int]$Rect.Height
  $bitmap = New-Object System.Drawing.Bitmap -ArgumentList $width, $height
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.CopyFromScreen([int]$Rect.X, [int]$Rect.Y, 0, 0, $bitmap.Size)
    $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $graphics.Dispose()
    $bitmap.Dispose()
  }
}

function Read-WindowWords([string]$Path) {
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Storage.FileAccessMode, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
  $file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
  $stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  if ($bitmap.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8) {
    $bitmap = $bitmap.Convert([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)
  }
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $engine) { throw 'Windows OCR has no engine for the user profile languages' }
  $result = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $lines = @()
  foreach ($line in $result.Lines) {
    $words = @()
    foreach ($word in $line.Words) {
      $r = $word.BoundingRect
      $words += [pscustomobject]@{ text = [string]$word.Text; x = [double]$r.X; y = [double]$r.Y; w = [double]$r.Width; h = [double]$r.Height }
    }
    # The line's box is the union of its words' boxes.
    if ($words.Count -gt 0) {
      $x0 = ($words | Measure-Object -Property x -Minimum).Minimum
      $y0 = ($words | Measure-Object -Property y -Minimum).Minimum
      $x1 = ($words | ForEach-Object { $_.x + $_.w } | Measure-Object -Maximum).Maximum
      $y1 = ($words | ForEach-Object { $_.y + $_.h } | Measure-Object -Maximum).Maximum
      $lines += [pscustomobject]@{ text = [string]$line.Text; x = $x0; y = $y0; w = ($x1 - $x0); h = ($y1 - $y0); words = @($words) }
    }
  }
  return ,$lines
}

function Normalize-Phrase([string]$Text) {
  $lower = $Text.ToLowerInvariant().Replace('i', '1').Replace('l', '1')
  return ($lower -replace '[^a-z0-9]', '')
}

# Waits until a word with exactly this text is read from the window's screenshot. minX/maxX bound the word's x position
# relative to the window's left edge (for example, the sidebar or the content area).
function Op-VisualFind($Request) {
  $text = [string]$Request.text
  $mode = if ([string]$Request.mode -eq 'line') { 'line' } else { 'word' }
  $minX = [double]$Request.minX
  $maxX = [double]::MaxValue
  if ([double]$Request.maxX -gt 0) { $maxX = [double]$Request.maxX }
  $deadline = (Get-Date).AddSeconds([double]$Request.timeoutSeconds)
  $observed = @()
  $lastError = $null
  while ($true) {
    try {
      $state = Get-AppStateByDirectory ([string]$Request.dir)
      if ($null -ne $state -and $null -ne $state.window) {
        Save-WindowPng $state.window.Current.BoundingRectangle ([string]$Request.path)
        $lines = Read-WindowWords ([string]$Request.path)
        $observed = @($lines | ForEach-Object { $_.text } | Select-Object -First 150)
        if ($mode -eq 'line') {
          # A message: the line contains the phrase after normalization. OCR reads "0.1.0" as "01.0" and "1" as "l" or
          # "i", so punctuation and spaces are dropped and those letters are read as "1" on both sides before comparing.
          $wanted = Normalize-Phrase $text
          foreach ($l in $lines) {
            if ((Normalize-Phrase $l.text).Contains($wanted) -and $l.x -ge $minX -and $l.x -le $maxX) {
              return @{ found = $true; relX = $l.x + $l.w / 2; relY = $l.y + $l.h / 2 }
            }
          }
        } else {
          # A control label: one word with exactly this text (case-sensitive).
          foreach ($l in $lines) {
            foreach ($w in $l.words) {
              if ($w.text -ceq $text -and $w.x -ge $minX -and $w.x -le $maxX) {
                return @{ found = $true; relX = $w.x + $w.w / 2; relY = $w.y + $w.h / 2 }
              }
            }
          }
        }
      }
      $lastError = $null
    } catch {
      $lastError = "$($_.Exception.GetType().Name): $($_.Exception.Message)"
    }
    if ((Get-Date) -ge $deadline) { break }
    Start-Sleep -Seconds 2
  }
  @{ found = $false; observed = $observed; lastError = $lastError }
}

# Brings the app window forward and clicks with real mouse input at a point relative to the window's current position.
function Op-ClickAt($Request) {
  $state = Get-AppStateByDirectory ([string]$Request.dir)
  if ($null -eq $state -or $null -eq $state.window) { throw 'no app window to click in' }
  $window = $state.window
  Set-AppForeground $window
  $rect = $window.Current.BoundingRectangle
  $x = [int]($rect.X + [double]$Request.relX)
  $y = [int]($rect.Y + [double]$Request.relY)
  if (-not [ProofNative]::SetCursorPos($x, $y)) { throw 'could not move the pointer' }
  Start-Sleep -Milliseconds 100
  [ProofNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  [ProofNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  @{ clicked = $true; x = $x; y = $y }
}

function Op-Observe($Request) {
  $state = Get-AppStateByDirectory ([string]$Request.dir)
  if ($null -eq $state -or $null -eq $state.window) { return @{ found = $false } }
  $rect = $state.window.Current.BoundingRectangle
  $width = [int]$rect.Width
  $height = [int]$rect.Height
  $bitmap = New-Object System.Drawing.Bitmap -ArgumentList $width, $height
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.CopyFromScreen([int]$rect.X, [int]$rect.Y, 0, 0, $bitmap.Size)
    $bitmap.Save([string]$Request.path, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $graphics.Dispose()
    $bitmap.Dispose()
  }
  $elements = @()
  $renderHandles = @()
  foreach ($element in Get-Descendants $state.window) {
    if ($elements.Count -ge 400) { break }
    $elements += [pscustomobject]@{
      type = [string]$element.Current.ControlType.ProgrammaticName
      name = [string]$element.Current.Name
      class = [string]$element.Current.ClassName
    }
    if ([string]$element.Current.ClassName -eq 'Chrome_RenderWidgetHostHWND') {
      $renderHandles += [int64]$element.Current.NativeWindowHandle
    }
  }
  # The same window's content through the older accessibility interface (MSAA, oleacc.dll). Read-only, failure path only.
  $msaa = @()
  foreach ($handle in $renderHandles) {
    try {
      $acc = $null
      $iid = [Guid]'618736E0-3C3D-11CF-810C-00AA00389B71'
      # OBJID_CLIENT is 0xFFFFFFFC, an unsigned value: write it as [uint32] so PowerShell does not read it as -4.
      $objIdClient = [uint32]4294967292
      $hr = [ProofMsaa]::AccessibleObjectFromWindow([IntPtr]::new($handle), $objIdClient, [ref]$iid, [ref]$acc)
      if ($hr -ne 0 -or $null -eq $acc) { $msaa += @{ handle = $handle; error = "AccessibleObjectFromWindow hr=$hr" }; continue }
      $budget = @{ left = 300 }
      $nodes = Read-MsaaNode $acc 0 $budget
      $msaa += @{ handle = $handle; root = [string]$acc.accName(0); nodes = @($nodes) }
    } catch {
      $msaa += @{ handle = $handle; error = "$($_.Exception.GetType().Name): $($_.Exception.Message)" }
    }
  }
  @{ found = $true; width = $width; height = $height; elements = @($elements); msaa = @($msaa) }
}

function Read-MsaaNode($Acc, [int]$Depth, $Budget) {
  $nodes = @()
  if ($Depth -gt 6) { return ,$nodes }
  $count = 0
  try { $count = [int]$Acc.accChildCount } catch { return ,$nodes }
  for ($i = 1; $i -le $count -and $Budget.left -gt 0; $i++) {
    $Budget.left--
    $name = ''
    $role = 0
    $child = $null
    try { $name = [string]$Acc.accName($i) } catch {}
    try { $role = [int]$Acc.accRole($i) } catch {}
    try { $child = $Acc.accChild($i) } catch {}
    $nodes += [pscustomobject]@{ depth = $Depth; name = $name; role = $role }
    if ($null -ne $child -and -not ($child -is [int])) {
      $nodes += Read-MsaaNode $child ($Depth + 1) $Budget
    }
  }
  return ,$nodes
}

function Op-Hung($Request) {
  @{ hung = [ProofNative]::IsHungAppWindow([IntPtr]::new([int64]$Request.handle)) }
}

function Op-ClickButton($Request) {
  $window = Get-AppWindow @($Request.pids)
  if ($null -eq $window) { return @{ clicked = $false } }
  $name = [string]$Request.name
  foreach ($element in Get-Descendants $window) {
    if ($element.Current.ControlType.ProgrammaticName -eq $ButtonName -and $element.Current.Name -eq $name) {
      $element.SetFocus()
      Click-Center $element
      return @{ clicked = $true }
    }
  }
  @{ clicked = $false }
}

# Brings the app's own window to the foreground and checks it actually is there before any input is sent. Input is never
# sent to another application: if the foreground window does not belong to the app's process, this throws.
function Set-AppForeground($Window) {
  $handle = [IntPtr]::new([int64]$Window.Current.NativeWindowHandle)
  $appPid = [uint32]$Window.Current.ProcessId
  $foregroundPid = [uint32]0
  for ($attempt = 0; $attempt -lt 10; $attempt++) {
    [void][ProofNative]::SetForegroundWindow($handle)
    Start-Sleep -Milliseconds 200
    $foreground = [ProofNative]::GetForegroundWindow()
    $foregroundPid = [uint32]0
    [void][ProofNative]::GetWindowThreadProcessId($foreground, [ref]$foregroundPid)
    if ($foreground -ne [IntPtr]::Zero -and $foregroundPid -eq $appPid) { return }
  }
  throw "the app window is not the foreground window (foreground process id $foregroundPid, app process id $appPid); no input was sent"
}

function Op-CloseWindow($Request) {
  $window = Get-AppWindow @($Request.pids)
  if ($null -eq $window) { throw 'no app window was found to close' }
  # A user closes the window: its Close caption control when UI Automation exposes one, otherwise Alt+F4 sent to the
  # focused app window. A close request sent to the process was observed not to close this window.
  $closeControl = $null
  foreach ($element in Get-Descendants $window) {
    if ($element.Current.ControlType.ProgrammaticName -eq $ButtonName -and $element.Current.Name -eq 'Close') { $closeControl = $element; break }
  }
  if ($null -ne $closeControl) {
    Set-AppForeground $window
    Click-Center $closeControl
    return @{ method = 'close control' }
  }
  # The window itself cannot take UI Automation focus here (the run failed on SetFocus with "Target element cannot
  # receive focus"); the verified foreground window is enough for the keyboard close.
  Set-AppForeground $window
  [System.Windows.Forms.SendKeys]::SendWait('%{F4}')
  @{ method = 'alt-f4 on the focused app window' }
}

# The UI Automation client must stay connected while Chromium builds the app's accessibility tree, so every wait for
# UI text or a button runs inside one helper process: a fresh client per poll never sees the page content.
function Get-AppStateByDirectory([string]$Directory) {
  if ([string]::IsNullOrWhiteSpace($Directory)) { throw 'refusing to match processes with an empty install folder' }
  $pids = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($Directory, 'OrdinalIgnoreCase') } | ForEach-Object { [int]$_.Id })
  if ($pids.Count -eq 0) { return $null }
  $window = Get-AppWindow $pids
  if ($null -eq $window) { return $null }
  $names = @()
  foreach ($element in Get-Descendants $window) { $names += [string]$element.Current.Name }
  return [pscustomobject]@{ window = $window; names = @($names) }
}

function Op-WaitText($Request) {
  $text = [string]$Request.text
  $wanted = Normalize-Text $text
  $byName = ([string]$Request.match -eq 'name')
  $deadline = (Get-Date).AddSeconds([double]$Request.timeoutSeconds)
  $observed = ''
  $lastError = $null
  while ($true) {
    try {
      $state = Get-AppStateByDirectory ([string]$Request.dir)
      if ($null -ne $state) {
        $observed = Normalize-Text (($state.names | Where-Object { $_ }) -join ' ')
        if ($byName) {
          $matched = @($state.names | Where-Object { $_ -ceq $text }).Count -gt 0
        } else {
          $matched = $observed.Contains($wanted)
        }
        if ($matched) { return @{ found = $true } }
      }
      $lastError = $null
    } catch {
      $lastError = "$($_.Exception.GetType().Name): $($_.Exception.Message)"
    }
    if ((Get-Date) -ge $deadline) { break }
    Start-Sleep -Seconds 2
  }
  @{ found = $false; observed = $observed; lastError = $lastError }
}

function Op-WaitClick($Request) {
  $name = [string]$Request.name
  $deadline = (Get-Date).AddSeconds([double]$Request.timeoutSeconds)
  $lastError = $null
  while ($true) {
    try {
      $state = Get-AppStateByDirectory ([string]$Request.dir)
      if ($null -ne $state) {
        foreach ($element in Get-Descendants $state.window) {
          if ($element.Current.ControlType.ProgrammaticName -eq $ButtonName -and $element.Current.Name -eq $name) {
            $element.SetFocus()
            Click-Center $element
            return @{ clicked = $true }
          }
        }
      }
      $lastError = $null
    } catch {
      $lastError = "$($_.Exception.GetType().Name): $($_.Exception.Message)"
    }
    if ((Get-Date) -ge $deadline) { break }
    Start-Sleep -Seconds 2
  }
  @{ clicked = $false; lastError = $lastError }
}

function Op-FixtureCreate($Request) {
  if ([string]$Request.key -notmatch $FixturePattern) { throw 'refusing to write outside the CI fixture namespace' }
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey([string]$Request.key)
  try {
    foreach ($property in $Request.values.PSObject.Properties) {
      $key.SetValue($property.Name, [string]$property.Value, [Microsoft.Win32.RegistryValueKind]::String)
    }
  } finally { $key.Close() }
  @{ created = $true }
}

function Op-FixtureDelete($Request) {
  $path = [string]$Request.key
  if ($path -notmatch $FixturePattern) { throw 'refusing to delete outside the CI fixture namespace' }
  $separator = $path.LastIndexOf('\')
  $parentPath = $path.Substring(0, $separator)
  $leaf = $path.Substring($separator + 1)
  $parent = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($parentPath, $true)
  if ($null -eq $parent) { throw 'fixture parent key is missing' }
  try {
    if ($parent.GetSubKeyNames() -contains $leaf) { $parent.DeleteSubKey($leaf) }
    if ($null -ne $parent.OpenSubKey($leaf, $false)) { throw 'a fixture key was not removed' }
  } finally { $parent.Close() }
  @{ deleted = $true }
}

try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $result = switch ([string]$request.op) {
    'known-folder' { Op-KnownFolder $request }
    'uninstall-entries' { Op-UninstallEntries $request }
    'file-version' { Op-FileVersion $request }
    'signature' { Op-Signature $request }
    'processes-under' { Op-ProcessesUnder $request }
    'processes-installer' { Op-ProcessesInstaller $request }
    'processes-named' { Op-ProcessesNamed $request }
    'window-state' { Op-WindowState $request }
    'hung' { Op-Hung $request }
    'observe' { Op-Observe $request }
    'visual-find' { Op-VisualFind $request }
    'click-at' { Op-ClickAt $request }
    'click-button' { Op-ClickButton $request }
    'wait-text' { Op-WaitText $request }
    'wait-click' { Op-WaitClick $request }
    'close-window' { Op-CloseWindow $request }
    'fixture-create' { Op-FixtureCreate $request }
    'fixture-delete' { Op-FixtureDelete $request }
    default { throw "unknown operation: $($request.op)" }
  }
  ConvertTo-Json -InputObject $result -Depth 8 -Compress
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}

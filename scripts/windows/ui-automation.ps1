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
  [DllImport("shell32.dll")] public static extern int SHGetKnownFolderPath(ref Guid rfid, uint dwFlags, IntPtr hToken, out IntPtr ppszPath);
  [DllImport("ole32.dll")] public static extern void CoTaskMemFree(IntPtr pv);
  [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW", SetLastError = true)] public static extern bool SpiGetBool(uint action, uint param, ref int pv, uint winIni);
  [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW", SetLastError = true)] public static extern bool SpiSetFlag(uint action, uint param, IntPtr pv, uint winIni);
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

# Tree walking follows the control view one element at a time, as the earlier harness did. A FindAll over the raw view
# did not expose the app's web content.
function Get-Descendants($Element) {
  $found = New-Object System.Collections.Generic.List[System.Windows.Automation.AutomationElement]
  $stack = New-Object System.Collections.Generic.Stack[System.Windows.Automation.AutomationElement]
  $stack.Push($Element)
  while ($stack.Count -gt 0) {
    $current = $stack.Pop()
    $child = $ControlWalker.GetFirstChild($current)
    while ($null -ne $child) {
      $found.Add($child)
      $stack.Push($child)
      $child = $ControlWalker.GetNextSibling($child)
    }
  }
  return ,$found
}

# Registers a UI Automation event handler on the desktop. Chromium builds its accessibility tree only for clients that
# listen for UI Automation events, so every wait process registers one before it looks for content.
$ProbeHandler = $null
function Register-UiaListener {
  if ($null -ne $script:ProbeHandler) { return }
  $script:ProbeHandler = [System.Windows.Automation.AutomationEventHandler]{ param($sender, $eventArgs) }
  [System.Windows.Automation.Automation]::AddAutomationEventHandler(
    [System.Windows.Automation.WindowPattern]::WindowOpenedEvent, $Root,
    [System.Windows.Automation.TreeScope]::Subtree, $script:ProbeHandler)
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

# The screen-reader flag tells Chromium that an assistive technology is present, which makes it expose web content to
# UI Automation. Only this flag changes, and only for the duration of the CI run; the caller restores the previous value.
function Op-ScreenReader($Request) {
  if ([string]$Request.action -eq 'get') {
    $value = 0
    if (-not [ProofNative]::SpiGetBool(0x0046, 0, [ref]$value, 0)) { throw 'could not read the screen-reader flag' }
    return @{ enabled = ($value -ne 0) }
  }
  $flag = 0
  if ($Request.enabled) { $flag = 1 }
  # SPIF_SENDCHANGE (0x2) only: the change applies now and is not written to the user profile.
  if (-not [ProofNative]::SpiSetFlag(0x0047, [uint32]$flag, [IntPtr]::Zero, 0x0002)) { throw 'could not set the screen-reader flag' }
  @{ set = $true }
}

# Failure evidence only: a PNG of the app window as it is on screen, and the UI Automation elements the helper can see.
Add-Type -AssemblyName System.Drawing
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
  foreach ($element in Get-Descendants $state.window) {
    if ($elements.Count -ge 400) { break }
    $elements += [pscustomobject]@{
      type = [string]$element.Current.ControlType.ProgrammaticName
      name = [string]$element.Current.Name
      class = [string]$element.Current.ClassName
    }
  }
  @{ found = $true; width = $width; height = $height; elements = @($elements) }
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
    Click-Center $closeControl
    return @{ method = 'close control' }
  }
  [void][ProofNative]::SetForegroundWindow([IntPtr]::new([int64]$window.Current.NativeWindowHandle))
  $window.SetFocus()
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
  Register-UiaListener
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
  Register-UiaListener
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
    'screen-reader' { Op-ScreenReader $request }
    'observe' { Op-Observe $request }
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

"""Windows update proof for the template app. Runs only from the manually dispatched proof workflow.

Steps (every wait is condition-based with a fixed timeout; nothing sleeps for a guessed interval):

1. Silently installs the real v1 installer (NSIS /S /D=) and identifies the installed copy from the uninstall
   registration created by that install. The registration must be new, in the current-user view, carry the exact
   product name or the product name plus the version, and carry the version. Its location must agree with every
   location the registration names, and the folder must hold exactly one application executable whose ProductVersion
   is the version. The executable's Authenticode signature is checked against the owner-supplied publisher.
2. Drives the app only through Windows UI Automation (pywinauto, backend "uia"). The app is started with no
   extra switches: no remote-debugging port and no new listener.
3. Starts v1. Readiness is the app's own visible page, which the app shows only after its migrations.
   The database location is discovered by diffing the app-data folder across that first launch: exactly one
   new "<app>/data/database.sqlite" must appear. The app's name is not assumed.
4. Records a distinct row while no app process is running.
5. Starts v1 again, uses the app's own "Download" and "Restart to update" controls, and waits for it to quit.
6. Waits for the NSIS updater to finish and the app to be relaunched by its own updater. The v2 identification
   requires the same registration key as v1, the v2 version, and the same signature checks. Nothing is killed.
7. Waits for the v2 page, then checks the v2 pre-migration backup (integrity ok and containing the recorded row),
   the same database file, and the same row.
8. Closes the app in order: a close request to its process tree (taskkill without /F), then a wait for exit.

Failures: diagnostics are captured first. They never include the database file, credentials, or row contents,
and logs are redacted and capped. Only after that is anything forcibly stopped, and the stop is recorded.
"""
import ctypes
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import time
import uuid
import winreg
from ctypes import wintypes
from datetime import datetime, timezone
from pathlib import Path

from pywinauto import Desktop

RUNNER_TEMP = Path(os.environ["RUNNER_TEMP"])
INSTALL_DIR = RUNNER_TEMP / "update-proof-app"
DIAG_DIR = RUNNER_TEMP / "update-proof-diagnostics"
# Electron resolves userData from the Windows Roaming shell folder, not from the APPDATA variable, so the app-data
# root is read from the shell. The CI runner is disposable; nothing here is redirected.
APP_DATA = None  # set in main() from known_folder("roaming")
MARKER = f"UPDATE-PROOF-{os.environ.get('GITHUB_RUN_ID', 'local')}"
# Credentials must never reach the app or the harness environment.
SECRET_ENV_NAMES = ("GH_TOKEN", "GITHUB_TOKEN")
TIMEOUTS = {"window": 180, "installer": 900, "update_ready": 900, "app_exit": 120, "registration": 120}
LOG_TAIL_CHARACTERS = 200_000
REDACTIONS = [
    (re.compile(r"\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}"), "[REDACTED]"),
    (re.compile(r"(?i)\bbearer\s+[^\s\"']+"), "Bearer [REDACTED]"),
    (re.compile(r"(?i)((?:token|secret|password|passwd|authorization|api[_-]?key)[\"']?\s*[:=]\s*[\"']?)[^\s\"',;]+"), r"\1[REDACTED]"),
]


def log(message):
    print(f"[update-proof] {message}", flush=True)


def now():
    return datetime.now(timezone.utc).isoformat()


def event(evidence, name, **details):
    evidence.setdefault("timeline", []).append({"at": now(), "event": name, **details})
    log(name)


def product_name():
    # The electron-builder productName is the configured identity the installer is built with.
    config = json.loads(Path("apps/desktop/electron-builder.json").read_text(encoding="utf-8"))
    name = config.get("productName")
    if not name:
        raise RuntimeError("apps/desktop/electron-builder.json must name productName")
    return name


PRODUCT = product_name()


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def normalize(text):
    return re.sub(r"\s+", " ", text).strip()


def run_ps(command):
    return subprocess.check_output(["powershell", "-NoProfile", "-NonInteractive", "-Command", command], text=True)


def ps_json(command):
    output = run_ps(command).strip()
    if not output:
        return []
    data = json.loads(output)
    return data if isinstance(data, list) else [data]


def when(condition):
    return True if condition else None


def wait_for(predicate, timeout, description, interval=2):
    """Polls until the predicate returns a value that is not None, or fails at the deadline with the last error."""
    deadline = time.monotonic() + timeout
    last_error = None
    while True:
        try:
            value = predicate()
            if value is not None:
                return value
        except Exception as error:  # transient UI Automation errors are retried until the deadline
            last_error = f"{type(error).__name__}: {error}"
        if time.monotonic() >= deadline:
            detail = f" (last error: {last_error})" if last_error else ""
            raise RuntimeError(f"Timed out after {timeout}s waiting for {description}{detail}")
        time.sleep(interval)


def app_processes():
    # Every process whose executable lives under the proof install directory.
    # Always an array, even when empty, and always a zero exit status: a query that matches nothing is not an error.
    command = (
        "$p = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith('" + str(INSTALL_DIR) + "', 'OrdinalIgnoreCase') } "
        "| Select-Object Id, ProcessName, Path); ConvertTo-Json -InputObject $p -Compress"
    )
    return ps_json(command)


def assert_no_app_running(context):
    running = app_processes()
    if running:
        raise RuntimeError(f"Refusing {context}: app processes are still running: {running}")


def safe_file_version(exe):
    try:
        return run_ps(f"(Get-Item -LiteralPath '{exe}').VersionInfo.ProductVersion").strip()
    except (subprocess.CalledProcessError, OSError):
        return None


# ---- Uninstall registrations: read explicitly from each view; values are read as text and never executed ----

UNINSTALL_PATH = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
# Each registry view is explicit. HKCU has one view. HKLM is read in its 64-bit view and in the WOW6432Node view.
# The NSIS preview is per-user (perMachine=false), so only the current-user view can legitimately hold its registration.
REGISTRY_VIEWS = (
    ("current-user", winreg.HKEY_CURRENT_USER, 0),
    ("machine-64", winreg.HKEY_LOCAL_MACHINE, winreg.KEY_WOW64_64KEY),
    ("machine-32", winreg.HKEY_LOCAL_MACHINE, winreg.KEY_WOW64_32KEY),
)
REGISTRY_VALUES = ("DisplayName", "DisplayVersion", "InstallLocation", "DisplayIcon", "UninstallString")
ERROR_NO_MORE_ITEMS = 259
# "<path>.exe", optionally followed by ",<index>" (DisplayIcon) or by arguments (UninstallString). Quotes are optional.
EXE_IN_VALUE = re.compile(r'^\s*"?(?P<path>[A-Za-z]:\\[^"]*?\.exe)"?(?:,\s*-?\d+)?(?:\s.*)?$', re.IGNORECASE)


def read_string_value(key, name):
    try:
        value, _kind = winreg.QueryValueEx(key, name)
    except FileNotFoundError:
        return None
    return value if isinstance(value, str) else None


def executable_path_from_value(value):
    """Parses the executable path a registry value names. Nothing is executed; a non-matching value yields None."""
    if not value:
        return None
    match = EXE_IN_VALUE.match(value)
    return match.group("path") if match else None


def read_uninstall_entries():
    """Every uninstall entry that has a DisplayName, in each explicit registry view.

    A view whose Uninstall key does not exist is genuinely absent and is skipped. Any other registry error is raised
    with the view and the failing operation, never swallowed.
    """
    entries = []
    for view, hive, view_flag in REGISTRY_VIEWS:
        access = winreg.KEY_READ | view_flag
        try:
            root = winreg.OpenKey(hive, UNINSTALL_PATH, 0, access)
        except FileNotFoundError:
            continue
        except OSError as error:
            raise RuntimeError(f"Cannot open the {view} uninstall hive: winerror={getattr(error, 'winerror', None)}") from error
        with root:
            index = 0
            while True:
                try:
                    child_name = winreg.EnumKey(root, index)
                except OSError as error:
                    if getattr(error, "winerror", None) == ERROR_NO_MORE_ITEMS:
                        break
                    raise RuntimeError(f"Cannot enumerate the {view} uninstall keys at {index}: winerror={getattr(error, 'winerror', None)}") from error
                index += 1
                try:
                    with winreg.OpenKey(root, child_name, 0, access) as child:
                        values = {name: read_string_value(child, name) for name in REGISTRY_VALUES}
                except OSError as error:
                    raise RuntimeError(f"Cannot read the {view} uninstall entry {child_name}: winerror={getattr(error, 'winerror', None)}") from error
                if values["DisplayName"]:
                    entries.append({
                        "view": view,
                        "key": child_name,
                        "DisplayName": values["DisplayName"],
                        "DisplayVersion": values["DisplayVersion"],
                        "InstallLocation": values["InstallLocation"],
                        "DisplayIconExe": executable_path_from_value(values["DisplayIcon"]),
                        "UninstallerExe": executable_path_from_value(values["UninstallString"]),
                    })
    return entries


def uninstall_snapshot():
    """Keyed by (view, key) so a before/after comparison can tell a new registration from an existing one."""
    return {(entry["view"], entry["key"]): entry for entry in read_uninstall_entries()}


def registration_summary(entry):
    # Sanitized: values the installer wrote (names, versions, locations, parsed executable paths). No command lines.
    keys = ("view", "key", "DisplayName", "DisplayVersion", "InstallLocation", "DisplayIconExe", "UninstallerExe")
    return {key: entry.get(key) for key in keys}


def product_related_summary(entries):
    # Only entries that carry the product name; everything else is counted, never listed.
    related = [registration_summary(e) for e in entries
               if e["DisplayName"] == PRODUCT or e["DisplayName"].startswith(PRODUCT + " ")]
    return {"total_entries": len(entries), "unrelated_entries_not_listed": len(entries) - len(related), "related": related}


def new_entries_since(before):
    return [registration_summary(entry) for key, entry in uninstall_snapshot().items() if key not in before]


def canonical_identity(version):
    """The only names the built preview may register under: the exact productName, or productName, one space, and the version."""
    return {
        "product_name": PRODUCT,
        "version": version,
        "display_names": [PRODUCT, f"{PRODUCT} {version}"],
    }


def matching_registrations(entries, identity):
    """Entries whose DisplayName is exactly canonical, and whose DisplayVersion is the version. Views are not filtered here."""
    return [entry for entry in entries
            if entry["DisplayName"] in identity["display_names"] and entry["DisplayVersion"] == identity["version"]]


def same_version(file_version, version):
    """Windows stores ProductVersion with four numeric parts (0.1.0 is read back as 0.1.0.0).

    Numeric versions are compared with missing parts as zero. Anything else must match exactly.
    """
    if not file_version:
        return False
    if file_version == version:
        return True
    # A prerelease version (for example 0.2.2-test.2) has no four-part Windows form; its numeric core must match.
    version = version.split("-", 1)[0]
    left, right = file_version.split("."), version.split(".")
    if not all(part.isdigit() for part in left + right) or max(len(left), len(right)) > 4:
        return False
    pad = lambda parts: [int(part) for part in parts] + [0] * (4 - len(parts))
    return pad(left) == pad(right)


def normalized_folder(path):
    return os.path.normcase(os.path.normpath(str(path)))


def trusted_locations(entry):
    """The folders the registration itself names, each taken from a value the installer wrote. Read only."""
    locations = []
    if entry.get("InstallLocation"):
        locations.append(("InstallLocation", Path(entry["InstallLocation"])))
    if entry.get("DisplayIconExe"):
        locations.append(("DisplayIcon", Path(entry["DisplayIconExe"]).parent))
    if entry.get("UninstallerExe"):
        locations.append(("UninstallString", Path(entry["UninstallerExe"]).parent))
    return locations


class _GUID(ctypes.Structure):
    _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD), ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]


KNOWN_FOLDER_IDS = {
    "roaming": "3EB685DB-65F9-4CF6-A03A-E3EF65729F3D",
    "local_appdata": "F1B32785-6FBA-4FCF-9D55-7B8E7F157091",
    "program_files": "905E63B6-C1BF-494E-B29C-65B732D3D21A",
    "program_files_x86": "7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E",
}


def known_folder(name):
    """The Windows shell location, which the LOCALAPPDATA environment variable does not change."""
    identifier = uuid.UUID(KNOWN_FOLDER_IDS[name])
    guid = _GUID(identifier.time_low, identifier.time_mid, identifier.time_hi_version,
                 (ctypes.c_ubyte * 8)(*identifier.bytes[8:]))
    raw = ctypes.c_wchar_p()
    result = ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(guid), 0, None, ctypes.byref(raw))
    if result != 0:
        raise RuntimeError(f"SHGetKnownFolderPath({name}) failed: HRESULT {result:#x}")
    try:
        return raw.value
    finally:
        ctypes.windll.ole32.CoTaskMemFree(raw)


def directory_names(root):
    # A missing folder is genuinely absent (empty list). Any other error propagates.
    root = Path(root)
    if not root.is_dir():
        return []
    return sorted(child.name for child in root.iterdir() if child.is_dir())


def installer_processes(stem, programs_root):
    """Processes still running from the installer's own name or from the per-user Programs folder."""
    command = (
        "$p = @(Get-Process | Where-Object { ($_.ProcessName -eq '" + stem + "') -or ($_.Path -and $_.Path.StartsWith('"
        + str(programs_root) + "', 'OrdinalIgnoreCase')) } | Select-Object Id, ProcessName); "
        "ConvertTo-Json -InputObject $p -Compress"
    )
    return ps_json(command)


def resolve_installation(matching, identity, expected_folder, evidence, required_key=None):
    """Identifies the installed copy. Every source must agree; any ambiguity or missing source fails. Returns the executable."""
    if required_key is not None:
        matching = [entry for entry in matching if entry["key"] == required_key]
    if len(matching) != 1:
        raise RuntimeError(f"Expected exactly one matching registration for {identity['display_names']} at {identity['version']}, found {len(matching)}")
    entry = matching[0]
    if entry["view"] != "current-user":
        raise RuntimeError(f"The per-user registration appeared in the {entry['view']} view")
    sources = trusted_locations(entry)
    if not sources:
        raise RuntimeError("The registration names no trusted location (InstallLocation, DisplayIcon, UninstallString)")
    expected = normalized_folder(expected_folder)
    for source, folder in sources:
        if normalized_folder(folder) != expected:
            raise RuntimeError(f"The registration's {source} points outside the expected folder")
    folder = Path(expected_folder)
    if not folder.is_dir():
        raise RuntimeError(f"The expected install folder {folder} does not exist")
    executables = [path for path in folder.glob("*.exe") if not path.name.lower().startswith("uninstall")]
    if len(executables) != 1:
        raise RuntimeError(f"Expected one application executable in the expected folder, found {len(executables)}")
    exe = executables[0]
    if entry.get("DisplayIconExe") and Path(entry["DisplayIconExe"]).name.lower() != exe.name.lower():
        raise RuntimeError("The registration's DisplayIcon does not name the installed application executable")
    if entry.get("UninstallerExe") and not Path(entry["UninstallerExe"]).name.lower().startswith("uninstall"):
        raise RuntimeError("The registration's UninstallString does not name an uninstaller")
    product_version = safe_file_version(exe)
    if not same_version(product_version, identity["version"]):
        raise RuntimeError(f"Executable ProductVersion {product_version!r} is not {identity['version']}")
    evidence["identified_installation"] = {
        "registration": registration_summary(entry),
        "sources_agreeing": [source for source, _folder in sources],
        "executable_name": exe.name,
        "product_version": product_version,
    }
    return exe


def identify_installed_copy(identity, expected_folder, evidence, label, before=None, required_key=None, publisher=None):
    """Waits for the registration, then resolves the installed copy.

    before: a snapshot taken before the install. When given, only a registration created since then is accepted (fresh).
    required_key: the key the copy must keep (the update case). publisher: when given, the Authenticode signature is
    verified against it and must be valid; when None, the copy is recorded as not signature-checked.
    """
    def registrations():
        entries = read_uninstall_entries()
        if before is not None:
            entries = [entry for entry in entries if (entry["view"], entry["key"]) not in before]
        return matching_registrations(entries, identity) or None

    matches = wait_for(registrations, TIMEOUTS["registration"],
                       f"a registration named {identity['display_names']} at version {identity['version']}")
    exe = resolve_installation(matches, identity, expected_folder, evidence, required_key)
    if publisher is None:
        evidence["identified_installation"]["signature_checked"] = False
    else:
        signature = verify_signature(exe, publisher)
        evidence["identified_installation"]["signature_checked"] = True
        evidence["identified_installation"]["signature_status"] = signature["Status"]
        evidence["identified_installation"]["signer_subject"] = signature["Subject"]
    evidence[label] = dict(evidence["identified_installation"])
    return exe


def verify_signature(exe, publisher):
    command = (
        "$s = Get-AuthenticodeSignature -LiteralPath '" + str(exe) + "'; "
        "[pscustomobject]@{ Status = [string]$s.Status; Subject = [string]$s.SignerCertificate.Subject } "
        "| ConvertTo-Json -Compress"
    )
    result = json.loads(run_ps(command))
    if result["Status"] != "Valid" or not result["Subject"] or publisher not in result["Subject"]:
        raise RuntimeError(f"Installed executable is not validly signed by {publisher}: {result}")
    return result


def app_exe():
    candidates = [path for path in INSTALL_DIR.glob("*.exe") if not path.name.lower().startswith("uninstall")]
    if len(candidates) != 1:
        raise RuntimeError(f"Expected one application executable in the install directory, found {len(candidates)}")
    return candidates[0]


def install(installer):
    if INSTALL_DIR.exists():
        raise RuntimeError("The proof requires a clean install directory; refusing to reuse one.")
    # NSIS silent install into a fixed directory; /D= must be the last argument.
    subprocess.run([str(installer), "/S", f"/D={INSTALL_DIR}"], check=True, timeout=TIMEOUTS["installer"])


def clean_env():
    return {key: value for key, value in os.environ.items() if key not in SECRET_ENV_NAMES}


STDIO_LOGS = []


def launch(exe):
    assert_no_app_running("a launch")
    # No debugging switch and no listener: the app starts exactly as an installed user starts it. Its console output
    # goes to a diagnostic file (not a product hook) so a stalled quit can be seen in the job log.
    DIAG_DIR.mkdir(parents=True, exist_ok=True)
    handle = open(DIAG_DIR / f"app-stdio-{len(STDIO_LOGS) + 1}.log", "ab")
    STDIO_LOGS.append(handle)
    return subprocess.Popen([str(exe)], env=clean_env(), stdout=handle, stderr=subprocess.STDOUT)


def stdio_tail(lines=40, characters=3000):
    """The last lines of the app's console output, sanitized. Used only for failure observation."""
    tails = []
    for handle in STDIO_LOGS:
        path = Path(handle.name)
        if path.exists():
            text = path.read_bytes()[-20000:].decode("utf-8", errors="replace")
            tails.append(sanitize("\n".join(text.splitlines()[-lines:]))[-characters:])
    return "\n---\n".join(tails) if tails else "no app output captured"


def app_window():
    """The top-level window owned by one of this install's processes, found through UI Automation."""
    pids = {process["Id"] for process in app_processes()}
    if not pids:
        return None
    for window in Desktop(backend="uia").windows():
        try:
            if window.process_id() in pids:
                return window
        except Exception:
            continue
    return None


def page_text(window):
    names = [element.window_text() for element in window.descendants()]
    return normalize(" ".join(name for name in names if name))


def wait_for_text(text, timeout, description):
    def visible():
        window = app_window()
        if window is not None and normalize(text) in page_text(window):
            return window
        return None
    try:
        return wait_for(visible, timeout, description)
    except RuntimeError as error:
        # Observation only: the visible text at the timeout and the app's own console output, sanitized.
        try:
            shown = sanitize(page_text(app_window()))[-600:] if app_window() is not None else "no app window"
        except Exception as read_error:
            shown = f"unavailable: {type(read_error).__name__}"
        raise RuntimeError(f"{error}; visible text at the timeout: {shown!r}; app output tail: {stdio_tail()!r}") from error


def click_button(name, timeout):
    def find():
        window = app_window()
        if window is None:
            return None
        matches = window.descendants(control_type="Button", title=name)
        return matches[0] if matches else None
    button = wait_for(find, timeout, f"the '{name}' button")
    button.set_focus()
    button.click_input()


def app_databases():
    return set(APP_DATA.glob("*/data/database.sqlite"))


def close_app_in_order(evidence, label):
    """Asks the app's own windows to close, then waits for the process tree to exit. Nothing is forced here."""
    window = app_window()
    if window is None:
        raise RuntimeError(f"{label}: no app window was found to close in order")
    hung_before = window_hung(window)
    windows_before = top_level_windows()
    # A user closes the window: its native Close caption control if UI Automation exposes one, otherwise Alt+F4 sent to
    # the app window after it is focused. A close request sent to the process (taskkill without /F) was observed not to
    # close this window, and the window exposes no Close control here, so neither forced stop nor process signal is used.
    buttons = window.descendants(control_type="Button", title="Close")
    if buttons:
        method = "close control"
        buttons[0].click_input()
    else:
        method = "alt-f4 on the focused app window"
        window.set_focus()
        window.type_keys("%{F4}", set_foreground=True)
    event(evidence, f"{label}: close requested", method=method, windows_before=len(windows_before), hung_before=hung_before)
    try:
        wait_for(lambda: when(not app_processes()), TIMEOUTS["app_exit"], f"{label}: the app to exit after its Close control")
    except RuntimeError as error:
        # Observation only: what is still running, the window's state, and the app's own console output.
        still = [{"id": p["Id"], "name": p["ProcessName"]} for p in app_processes()]
        try:
            windows_after = top_level_windows()
            hung_after = window_hung(window)
        except Exception as window_error:
            windows_after, hung_after = f"unavailable: {type(window_error).__name__}", None
        raise RuntimeError(f"{error}; still running: {still}; windows before: {windows_before}; windows after: {windows_after}; "
                           f"hung before: {hung_before}; hung after: {hung_after}; "
                           f"app output tail: {stdio_tail()!r}") from error
    event(evidence, f"{label}: app exited")


def window_hung(window):
    """Whether Windows reports the window's thread as not responding. Read only."""
    try:
        return bool(ctypes.windll.user32.IsHungAppWindow(window.handle))
    except Exception as error:
        return f"unavailable: {type(error).__name__}"


def seed(database):
    connection = sqlite3.connect(database)
    try:
        cursor = connection.execute("INSERT INTO posts (title, content) VALUES (?, ?)", (MARKER, "recorded before the update"))
        connection.commit()
        return cursor.lastrowid
    finally:
        connection.close()


def rows_with_marker(database):
    connection = sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True)
    try:
        return connection.execute("SELECT id, title FROM posts WHERE title = ?", (MARKER,)).fetchall()
    finally:
        connection.close()


def pre_migration_backup(database, version):
    backup = database.parent / f"database.sqlite.pre-migration-{version}.backup"
    if not backup.exists():
        raise RuntimeError(f"The v{version} launch did not write its pre-migration backup")
    connection = sqlite3.connect(f"{backup.as_uri()}?mode=ro", uri=True)
    try:
        integrity = connection.execute("PRAGMA integrity_check").fetchone()[0]
        if integrity != "ok":
            raise RuntimeError(f"The pre-migration backup failed its integrity check: {integrity}")
        has_row = connection.execute("SELECT COUNT(*) FROM posts WHERE title = ?", (MARKER,)).fetchone()[0]
    finally:
        connection.close()
    return {"file": backup.name, "integrity_check": integrity, "recorded_row_present": has_row == 1}


def wait_for_relaunched_update(exe, installer_stem, version, evidence):
    """The installer has finished, the installed executable reports the new version, and the app is running again."""
    def ready():
        installer_running = ps_json(
            "$p = @(Get-Process -Name '" + installer_stem + "' -ErrorAction SilentlyContinue | Select-Object Id, ProcessName); "
            "ConvertTo-Json -InputObject $p -Compress"
        )
        if installer_running or not same_version(safe_file_version(exe), version):
            return None
        return app_processes() or None
    relaunched = wait_for(ready, TIMEOUTS["installer"], f"the installer to finish and the updater to relaunch v{version}", interval=5)
    event(evidence, f"updater installed and relaunched v{version}", relaunched_processes=len(relaunched))


def top_level_windows():
    pids = {process["Id"] for process in app_processes()}
    windows = []
    for window in Desktop(backend="uia").windows():
        try:
            if window.process_id() in pids:
                windows.append({"title": window.window_text(), "class": window.class_name(), "pid": window.process_id()})
        except Exception:
            continue
    return windows


def database_summary(evidence):
    # Read-only counts and integrity only. Row contents are never copied out of the database.
    if "database" not in evidence:
        return "not run: the app database was never located"
    if app_processes():
        return "not run: the app is still running and holds the database"
    connection = sqlite3.connect(f"{Path(evidence['database']).as_uri()}?mode=ro", uri=True)
    try:
        tables = [row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        counts = {name: connection.execute(f'SELECT COUNT(*) FROM "{name}"').fetchone()[0] for name in tables}
        summary = {
            "integrity_check": connection.execute("PRAGMA integrity_check").fetchone()[0],
            "journal_mode": connection.execute("PRAGMA journal_mode").fetchone()[0],
            "table_row_counts": counts,
        }
        if "posts" in tables:
            summary["recorded_row_present"] = connection.execute(
                "SELECT COUNT(*) FROM posts WHERE title = ?", (MARKER,)).fetchone()[0] == 1
        return summary
    finally:
        connection.close()


def sanitize(text):
    profile = os.environ.get("USERPROFILE")
    if profile:
        text = text.replace(profile, "%USERPROFILE%")
    for pattern, replacement in REDACTIONS:
        text = pattern.sub(replacement, text)
    return text


def copy_sanitized_logs(evidence):
    if "database" not in evidence:
        return
    source = Path(evidence["database"]).parent.parent / "logs"
    if not source.is_dir():
        return
    target = DIAG_DIR / "app-logs"
    target.mkdir(parents=True, exist_ok=True)
    for file in source.iterdir():
        if file.is_file():
            tail = file.read_bytes()[-LOG_TAIL_CHARACTERS:].decode("utf-8", errors="replace")
            (target / file.name).write_text(sanitize(tail), encoding="utf-8")


def capture(notes, name, action):
    try:
        notes[name] = action()
    except Exception as error:  # diagnostics must never hide the original failure
        notes[name] = f"unavailable: {type(error).__name__}: {error}"


def app_data_entries():
    # File names only, for the app folders that hold a data directory. Contents are never read here.
    return {str(folder.relative_to(APP_DATA)): sorted(child.name for child in folder.iterdir())
            for folder in APP_DATA.glob("*/data")}


def collect_diagnostics(evidence):
    DIAG_DIR.mkdir(parents=True, exist_ok=True)
    notes = {}
    capture(notes, "app_processes", lambda: [{"id": p["Id"], "name": p["ProcessName"]} for p in app_processes()])
    capture(notes, "top_level_windows", top_level_windows)
    capture(notes, "product_registrations", lambda: product_related_summary(read_uninstall_entries()))
    capture(notes, "install_dir_entries", lambda: sorted(p.name for p in INSTALL_DIR.iterdir()) if INSTALL_DIR.exists() else "missing")
    capture(notes, "installed_product_version", lambda: safe_file_version(app_exe()))
    capture(notes, "app_data_entries", app_data_entries)
    capture(notes, "updater_cache_entries", lambda: sorted(p.name for p in Path(os.environ["LOCALAPPDATA"]).glob("*-updater")))
    capture(notes, "database_summary", lambda: database_summary(evidence))
    (DIAG_DIR / "notes.json").write_text(json.dumps(notes, indent=2, default=str), encoding="utf-8")
    capture(notes, "app_logs", lambda: copy_sanitized_logs(evidence))
    evidence["diagnostics_dir"] = str(DIAG_DIR)


def stop_after_failure():
    # The only forced stop in this harness. It runs after diagnostics are captured and is recorded in the evidence.
    stopped = []
    for process in app_processes():
        stopped.append({"id": process["Id"], "name": process["ProcessName"]})
        subprocess.run(["taskkill", "/PID", str(process["Id"]), "/T", "/F"], check=False)
    return stopped


def run_proof(evidence):
    global APP_DATA
    APP_DATA = Path(known_folder("roaming"))
    evidence["app_data_root"] = "roaming shell folder"
    v1_version = os.environ["V1_TAG"].lstrip("v")
    v2_version = os.environ["V2_TAG"].lstrip("v")
    # Exactly one mode. The signed proof needs the owner's publisher and verifies signatures. The unsigned preview is
    # an explicit opt-in: it never verifies a publisher, is recorded as unsigned, and must use a loopback feed.
    publisher = os.environ.get("WINDOWS_PUBLISHER_NAME") or None
    unsigned = os.environ.get("UNSIGNED_PREVIEW") == "1"
    if unsigned == (publisher is not None):
        raise RuntimeError("Set exactly one mode: WINDOWS_PUBLISHER_NAME for the signed proof, or UNSIGNED_PREVIEW=1 for the unsigned preview")
    if unsigned:
        # Two explicit feeds only: the disposable loopback feed, or the template's GitHub Releases for test prereleases.
        feed_mode = os.environ.get("UPDATE_FEED", "loopback")
        if feed_mode == "loopback":
            feed = os.environ.get("FEED_URL", "")
            if not feed.startswith("http://127.0.0.1:"):
                raise RuntimeError("The unsigned preview requires a loopback feed URL on 127.0.0.1")
        elif feed_mode == "github-test-prerelease":
            for tag in (os.environ["V1_TAG"], os.environ["V2_TAG"]):
                if not re.fullmatch(r"v\d+\.\d+\.\d+-test\.\d+", tag):
                    raise RuntimeError(f"{tag} is not an explicit test prerelease tag")
            feed = "https://github.com/deessejs/complete-electron-template/releases"
        else:
            raise RuntimeError(f"Unknown UPDATE_FEED mode: {feed_mode}")
        evidence["build_kind"] = "unsigned-preview"
        evidence["update_feed"] = feed_mode
        evidence["feed_url"] = feed
    else:
        evidence["build_kind"] = "signed"
    expected_v2_text = os.environ["EXPECTED_V2_TEXT"]
    installer_v2 = Path(os.environ["V2_INSTALLER"])

    identity_v1 = canonical_identity(v1_version)
    identity_v2 = canonical_identity(v2_version)
    before_v1 = uninstall_snapshot()
    install(Path(os.environ["V1_INSTALLER"]))
    event(evidence, f"installed v{v1_version} silently")
    exe = identify_installed_copy(identity_v1, INSTALL_DIR, evidence, "installed_v1",
                                  before=before_v1, publisher=publisher)
    v1_key = evidence["installed_v1"]["registration"]["key"]

    # 1. First launch: the app creates its own database through its own migrations.
    databases_before = app_databases()
    launch(exe)
    wait_for_text("Settings", TIMEOUTS["window"], "the first page, which the app shows after its migrations")
    created = app_databases() - databases_before
    if len(created) != 1:
        raise RuntimeError(f"Expected the first launch to create exactly one app database, found {len(created)}")
    database = created.pop()
    evidence["database"] = str(database)
    evidence["database_location"] = str(database.relative_to(APP_DATA))
    event(evidence, "first launch created the app database", location=evidence["database_location"])
    close_app_in_order(evidence, "first launch")

    # 2. Record a distinct row while no app process is running.
    assert_no_app_running("seeding the recorded row")
    evidence["seeded_row_id"] = seed(database)
    event(evidence, "seeded the recorded row", row_id=evidence["seeded_row_id"])

    # 3. v1 uses its own update controls to fetch and apply v2.
    launch(exe)
    wait_for_text("Settings", TIMEOUTS["window"], "the v1 page")
    wait_for_text(f"Version {v2_version} is available", TIMEOUTS["update_ready"], f"the app to offer v{v2_version}")
    click_button("Download", TIMEOUTS["window"])
    wait_for_text(f"Version {v2_version} is ready", TIMEOUTS["update_ready"], f"the app to finish downloading v{v2_version}")
    event(evidence, f"app downloaded v{v2_version} through its own control")
    click_button("Restart to update", TIMEOUTS["window"])
    wait_for(lambda: when(not app_processes()), TIMEOUTS["app_exit"], "the v1 app to quit for the update")
    event(evidence, "v1 quit for the update")

    # 4. The updater installs v2 and relaunches the app. Nothing is killed; the relaunch is observed.
    wait_for_relaunched_update(exe, installer_v2.stem, v2_version, evidence)
    identify_installed_copy(identity_v2, INSTALL_DIR, evidence, "installed_v2",
                            before=None, required_key=v1_key, publisher=publisher)

    # 5. The relaunched v2 must show its own page (after its migrations) and use the same database.
    wait_for_text(expected_v2_text, TIMEOUTS["window"], "the v2 page with its visible text")
    evidence["visible_v2_text"] = expected_v2_text
    event(evidence, f"observed v{v2_version} page")
    if app_databases() != {database}:
        raise RuntimeError(f"Expected the same single database after the update, found {sorted(app_databases())}")
    close_app_in_order(evidence, "updated launch")

    # 6. Check the database only after the app has exited cleanly.
    assert_no_app_running("checking the database after the update")
    rows = rows_with_marker(database)
    if rows != [(evidence["seeded_row_id"], MARKER)]:
        raise RuntimeError(f"Recorded row changed or disappeared after the update: {rows}")
    evidence["row_after_update"] = {"id": rows[0][0]}
    evidence["pre_migration_backup_v2"] = pre_migration_backup(database, v2_version)
    if not evidence["pre_migration_backup_v2"]["recorded_row_present"]:
        raise RuntimeError("The v2 pre-migration backup does not contain the recorded row")


def main():
    v1_tag, v2_tag = os.environ["V1_TAG"], os.environ["V2_TAG"]
    if v1_tag == v2_tag:
        raise RuntimeError("v1 and v2 must be different versions")
    evidence = {
        "status": "failed",
        "started_at": now(),
        "v1_tag": v1_tag,
        "v2_tag": v2_tag,
        "v1_installer_sha256": sha256(os.environ["V1_INSTALLER"]),
        "v2_installer_sha256": sha256(os.environ["V2_INSTALLER"]),
    }
    evidence_path = Path(os.environ["EVIDENCE_PATH"])
    try:
        run_proof(evidence)
        evidence["status"] = "passed"
        log("proof passed")
    except Exception as error:
        evidence["error"] = f"{type(error).__name__}: {error}"
        collect_diagnostics(evidence)
        try:
            evidence["stopped_after_diagnostics"] = stop_after_failure()
        except Exception as cleanup_error:
            evidence["cleanup_error"] = f"{type(cleanup_error).__name__}: {cleanup_error}"
        log(f"proof failed: {evidence['error']}")
        raise
    finally:
        evidence["finished_at"] = now()
        evidence_path.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()

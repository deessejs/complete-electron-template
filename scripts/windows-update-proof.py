"""Windows update proof for the template app. Runs only from the manually dispatched proof workflow.

Steps (every wait is condition-based with a fixed timeout; nothing sleeps for a guessed interval):

1. Silently installs the real v1 installer into a fresh directory (NSIS /S /D=).
2. Verifies the install from official installed-version sources: the NSIS uninstall registration
   (DisplayName, DisplayVersion, InstallLocation), the installed executable's Authenticode signature
   against the owner-supplied publisher, and its ProductVersion. Any mismatch or missing source fails.
3. Launches v1 through the packaged app's existing remote-debugging switch (the same switch
   scripts/ci-desktop-smoke.py uses), so the app creates its own database through its own migrations.
4. Records a distinct row in that database while no app process is running.
5. Relaunches v1 and uses the app's existing update controls ("Download", "Restart to update") so the
   app's built-in updater fetches and applies the real v2 release.
6. Waits until the installer has finished and the installed version is v2, then stops only the copies
   the updater relaunched from the install directory, by process id.
7. Launches v2 and verifies the installed signature and version again, the visible v2 text, the
   pre-migration backup written by v2 (which must contain the recorded row), and that the same row
   survives in the same database file.

Only one app process may run at a time; every launch asserts that none is running and that the
debugging port is free. Credentials are not used here and are removed from the environment of the app.
Every failure is written to the evidence file together with diagnostics before the run exits non-zero.
"""
import hashlib
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

CDP_PORT = 9222
INSTALL_DIR = Path(os.environ["RUNNER_TEMP"]) / "update-proof-app"
DIAG_DIR = Path(os.environ["RUNNER_TEMP"]) / "update-proof-diagnostics"
MARKER = f"UPDATE-PROOF-{os.environ.get('GITHUB_RUN_ID', 'local')}"
# Credentials must never reach the app or the harness environment.
SECRET_ENV_NAMES = ("GH_TOKEN", "GITHUB_TOKEN")
TIMEOUTS = {"window": 180, "installer": 900, "app_exit": 300, "process_exit": 120, "update_ready": 900}


def log(message):
    print(f"[update-proof] {message}", flush=True)


def now():
    return datetime.now(timezone.utc).isoformat()


def product_name():
    config = json.loads(Path("apps/desktop/electron-builder.json").read_text(encoding="utf-8"))
    name = config.get("productName")
    if not name:
        raise RuntimeError("apps/desktop/electron-builder.json must name productName")
    return name


PRODUCT = product_name()


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def run_ps(command):
    return subprocess.check_output(["powershell", "-NoProfile", "-NonInteractive", "-Command", command], text=True)


def ps_json(command):
    output = run_ps(command).strip()
    if not output:
        return []
    data = json.loads(output)
    return data if isinstance(data, list) else [data]


def wait_for(predicate, timeout, description, interval=2):
    deadline = time.monotonic() + timeout
    while True:
        value = predicate()
        if value:
            return value
        if time.monotonic() >= deadline:
            raise RuntimeError(f"Timed out after {timeout}s waiting for {description}")
        time.sleep(interval)


def port_is_free(port):
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(("127.0.0.1", port))
        except OSError:
            return False
    return True


def app_processes():
    # Every process whose executable lives under the proof install directory.
    command = (
        "Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith('" + str(INSTALL_DIR) + "', 'OrdinalIgnoreCase') } "
        "| Select-Object Id, ProcessName, Path | ConvertTo-Json -Compress"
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


def installed_registrations():
    command = (
        "Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', "
        "'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', "
        "'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' "
        "-ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq '" + PRODUCT + "' } "
        "| Select-Object DisplayName, DisplayVersion, InstallLocation | ConvertTo-Json -Compress"
    )
    return ps_json(command)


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


def verify_installed(exe, version, publisher, evidence, label):
    """Checks the installed copy against official sources; any unverifiable source fails explicitly."""
    registrations = installed_registrations()
    if len(registrations) != 1:
        raise RuntimeError(f"{label}: expected one NSIS uninstall registration for {PRODUCT}, found {len(registrations)}")
    registration = registrations[0]
    location = str(registration.get("InstallLocation") or "").rstrip("\\").lower()
    if location != str(INSTALL_DIR).rstrip("\\").lower():
        raise RuntimeError(f"{label}: registered InstallLocation {location!r} is not the proof install directory")
    if registration.get("DisplayVersion") != version:
        raise RuntimeError(f"{label}: registered DisplayVersion {registration.get('DisplayVersion')!r} is not {version}")
    product_version = safe_file_version(exe)
    if product_version != version:
        raise RuntimeError(f"{label}: executable ProductVersion {product_version!r} is not {version}")
    signature = verify_signature(exe, publisher)
    evidence[label] = {
        "registered_install_location": registration.get("InstallLocation"),
        "registered_display_version": registration.get("DisplayVersion"),
        "product_version": product_version,
        "signature_status": signature["Status"],
        "signer_subject": signature["Subject"],
    }


def install(installer):
    if INSTALL_DIR.exists():
        raise RuntimeError("The proof requires a clean install directory; refusing to reuse one.")
    # NSIS silent install into a fixed directory; /D= must be the last argument.
    subprocess.run([str(installer), "/S", f"/D={INSTALL_DIR}"], check=True, timeout=TIMEOUTS["installer"])


def clean_env():
    return {key: value for key, value in os.environ.items() if key not in SECRET_ENV_NAMES}


def launch(exe):
    assert_no_app_running("a launch")
    if not port_is_free(CDP_PORT):
        raise RuntimeError(f"Debugging port {CDP_PORT} is already in use")
    return subprocess.Popen(
        [str(exe), f"--remote-debugging-port={CDP_PORT}", "--remote-debugging-address=127.0.0.1"],
        env=clean_env(),
    )


def stop(process):
    # Stops only the process tree this harness launched, by process id, then confirms none remain.
    if process.poll() is None:
        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], check=False)
    process.wait(timeout=TIMEOUTS["process_exit"])
    wait_for(lambda: not app_processes(), TIMEOUTS["process_exit"], "every app process to exit")


def connect(playwright, process):
    def attempt():
        if process.poll() is not None:
            raise RuntimeError(f"The app exited with {process.returncode} before its renderer was reachable")
        try:
            return playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{CDP_PORT}", timeout=2000)
        except Exception:
            return None
    return wait_for(attempt, TIMEOUTS["window"], "the packaged app's remote-debugging endpoint")


def first_page(browser):
    return wait_for(lambda: (browser.contexts[0].pages or [None])[0], TIMEOUTS["window"], "the renderer page")


def database_path():
    database = Path(os.environ["APPDATA"]) / PRODUCT / "data" / "database.sqlite"
    if not database.exists():
        raise RuntimeError(f"The app database was not created at {database}")
    return database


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


def stop_relaunched_copies(evidence):
    # The updater relaunches the updated app without the debugging switch. Stop only copies from this install directory.
    stopped = []
    for process in app_processes():
        stopped.append({"id": process["Id"], "name": process["ProcessName"]})
        subprocess.run(["taskkill", "/PID", str(process["Id"]), "/T", "/F"], check=False)
    wait_for(lambda: not app_processes(), TIMEOUTS["process_exit"], "relaunched copies to exit")
    evidence["relaunched_copies_stopped"] = stopped


def wait_for_update_applied(exe, installer_stem, version):
    def applied():
        running = ps_json(
            "Get-Process -Name '" + installer_stem + "' -ErrorAction SilentlyContinue | Select-Object Id, ProcessName | ConvertTo-Json -Compress"
        )
        return safe_file_version(exe) == version and not running
    wait_for(applied, TIMEOUTS["installer"], f"the installer to finish and install v{version}", interval=5)


def collect_diagnostics(evidence):
    DIAG_DIR.mkdir(parents=True, exist_ok=True)
    notes = {}

    def capture(name, action):
        try:
            notes[name] = action()
        except Exception as error:  # diagnostics must never hide the original failure
            notes[name] = f"unavailable: {type(error).__name__}: {error}"

    capture("app_processes", app_processes)
    capture("registrations", installed_registrations)
    capture("install_dir_listing", lambda: sorted(p.name for p in INSTALL_DIR.iterdir()) if INSTALL_DIR.exists() else "missing")
    capture("installed_product_version", lambda: safe_file_version(app_exe()))
    capture("appdata_listing", lambda: sorted(p.name for p in (Path(os.environ["APPDATA"]) / PRODUCT).iterdir()))
    capture("updater_cache_listing", lambda: [str(p) for p in Path(os.environ["LOCALAPPDATA"]).glob("*-updater")])
    (DIAG_DIR / "notes.json").write_text(json.dumps(notes, indent=2, default=str), encoding="utf-8")
    logs = Path(os.environ["APPDATA"]) / PRODUCT / "logs"
    if logs.exists():
        shutil.copytree(logs, DIAG_DIR / "app-logs", dirs_exist_ok=True)
    database = Path(os.environ["APPDATA"]) / PRODUCT / "data" / "database.sqlite"
    if database.exists() and not app_processes():
        shutil.copy2(database, DIAG_DIR / "database.sqlite")
    evidence["diagnostics_dir"] = str(DIAG_DIR)


def run_proof(evidence, playwright):
    v1_version = os.environ["V1_TAG"].lstrip("v")
    v2_version = os.environ["V2_TAG"].lstrip("v")
    publisher = os.environ["WINDOWS_PUBLISHER_NAME"]
    expected_v2_text = os.environ["EXPECTED_V2_TEXT"]
    installer_v2 = Path(os.environ["V2_INSTALLER"])

    install(Path(os.environ["V1_INSTALLER"]))
    exe = app_exe()
    verify_installed(exe, v1_version, publisher, evidence, "installed_v1")
    log(f"installed and verified v{v1_version}")

    # 1. First run creates the app database through its own migrations.
    app = launch(exe)
    try:
        page = first_page(connect(playwright, app))
        expect(page.get_by_role("link", name="Settings")).to_be_visible(timeout=TIMEOUTS["window"] * 1000)
    finally:
        stop(app)

    # 2. Record a distinct row while no app process is running.
    database = database_path()
    evidence["seeded_row_id"] = seed(database)
    log(f"seeded row {evidence['seeded_row_id']}")

    # 3. v1 uses its own update controls to fetch and apply v2.
    app = launch(exe)
    try:
        page = first_page(connect(playwright, app))
        expect(page.get_by_role("link", name="Settings")).to_be_visible(timeout=TIMEOUTS["window"] * 1000)
        expect(page.get_by_text(f"Version {v2_version} is available")).to_be_visible(timeout=TIMEOUTS["update_ready"] * 1000)
        page.get_by_role("button", name="Download", exact=True).click()
        expect(page.get_by_text(f"Version {v2_version} is ready")).to_be_visible(timeout=TIMEOUTS["update_ready"] * 1000)
        log(f"app downloaded v{v2_version}")
        page.get_by_role("button", name="Restart to update", exact=True).click()
        wait_for(lambda: app.poll() is not None, TIMEOUTS["app_exit"], "the app to quit for the update")
    finally:
        if app.poll() is None:
            stop(app)

    # 4. Wait for the installer to finish and the installed version to become v2, then remove relaunched copies.
    wait_for_update_applied(exe, installer_v2.stem, v2_version)
    log(f"installer applied v{v2_version}")
    stop_relaunched_copies(evidence)
    assert_no_app_running("the updated launch")
    verify_installed(exe, v2_version, publisher, evidence, "installed_v2")

    # 5. Restart the updated app: visible v2 text, backup written by v2, and the same row.
    app = launch(exe)
    try:
        page = first_page(connect(playwright, app))
        expect(page.get_by_role("link", name="Settings")).to_be_visible(timeout=TIMEOUTS["window"] * 1000)
        expect(page.get_by_text(expected_v2_text)).to_be_visible(timeout=TIMEOUTS["window"] * 1000)
        evidence["visible_v2_text"] = expected_v2_text
    finally:
        stop(app)

    if database_path() != database:
        raise RuntimeError("The app used a different database after the update")
    rows = rows_with_marker(database)
    if rows != [(evidence["seeded_row_id"], MARKER)]:
        raise RuntimeError(f"Recorded row changed or disappeared after the update: {rows}")
    evidence["row_after_update"] = {"id": rows[0][0], "title": rows[0][1]}
    evidence["pre_migration_backup_v2"] = pre_migration_backup(database, v2_version)
    if not evidence["pre_migration_backup_v2"]["recorded_row_present"]:
        raise RuntimeError("The v2 pre-migration backup does not contain the recorded row")
    evidence["database"] = str(database)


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
        with sync_playwright() as playwright:
            run_proof(evidence, playwright)
        evidence["status"] = "passed"
        log("proof passed")
    except Exception as error:
        evidence["error"] = f"{type(error).__name__}: {error}"
        collect_diagnostics(evidence)
        log(f"proof failed: {evidence['error']}")
        raise
    finally:
        evidence["finished_at"] = now()
        evidence_path.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()

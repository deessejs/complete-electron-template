"""Windows update proof for the template app. Runs only from the manually dispatched proof workflow.

1. Installs the real v1 installer from its GitHub Release with a silent NSIS install.
2. Launches v1 through the packaged app's existing remote-debugging port and creates its database.
3. Records a distinct row in the app's own SQLite database while the app is closed.
4. Relaunches v1 and uses the app's existing update controls ("Download", "Restart to update")
   so the app's built-in updater fetches and applies the real v2 release.
5. Relaunches the updated app and checks the installed version, the visible v2 text, and that the
   same row (same id, same title) survived in the same database file.

No test-only hooks are added to the app: the harness uses the packaged app's own remote-debugging
switch (the same one scripts/ci-desktop-smoke.py uses) and the renderer's existing buttons.
Every mismatch raises, so a failed proof is never reported as a pass.
"""
import hashlib
import json
import os
import sqlite3
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

CDP_PORT = 9222
INSTALL_DIR = Path(os.environ["RUNNER_TEMP"]) / "update-proof-app"
MARKER = f"UPDATE-PROOF-{os.environ.get('GITHUB_RUN_ID', 'local')}"


def log(message):
    print(f"[update-proof] {message}", flush=True)


def now():
    return datetime.now(timezone.utc).isoformat()


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def wait_for(predicate, timeout, description, interval=2):
    deadline = time.monotonic() + timeout
    while True:
        value = predicate()
        if value:
            return value
        if time.monotonic() >= deadline:
            raise RuntimeError(f"Timed out waiting for {description}")
        time.sleep(interval)


def product_version(exe):
    command = f"(Get-Item -LiteralPath '{exe}').VersionInfo.ProductVersion"
    return subprocess.check_output(["powershell", "-NoProfile", "-Command", command], text=True).strip()


def safe_product_version(exe):
    # The installer rewrites the executable; a locked or half-written file is simply "not yet".
    try:
        return product_version(exe)
    except (subprocess.CalledProcessError, OSError):
        return None


def install(installer):
    if INSTALL_DIR.exists():
        raise RuntimeError("The proof requires a clean install directory; refusing to reuse one.")
    # NSIS silent install into a fixed directory; /D= must be the last argument.
    subprocess.run([str(installer), "/S", f"/D={INSTALL_DIR}"], check=True, timeout=900)


def app_exe():
    candidates = [path for path in INSTALL_DIR.glob("*.exe") if not path.name.lower().startswith("uninstall")]
    if len(candidates) != 1:
        raise RuntimeError(f"Expected one application executable, found {len(candidates)}")
    return candidates[0]


def database_path():
    matches = list(Path(os.environ["APPDATA"]).glob("*/data/database.sqlite"))
    if len(matches) != 1:
        raise RuntimeError(f"Expected one application database, found {len(matches)}")
    return matches[0]


def launch(exe):
    return subprocess.Popen([str(exe), f"--remote-debugging-port={CDP_PORT}", "--remote-debugging-address=127.0.0.1"])


def stop(process):
    # Stops only the process tree this harness launched, by its process id.
    if process.poll() is None:
        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], check=False)
    process.wait(timeout=60)


def connect(playwright, process):
    def attempt():
        if process.poll() is not None:
            raise RuntimeError(f"The app exited with {process.returncode} before its renderer was reachable")
        try:
            return playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{CDP_PORT}", timeout=2000)
        except Exception:
            return None
    return wait_for(attempt, 180, "the packaged app's remote-debugging endpoint")


def first_page(browser):
    return wait_for(lambda: (browser.contexts[0].pages or [None])[0], 120, "the renderer page")


def seed(database):
    connection = sqlite3.connect(database)
    try:
        cursor = connection.execute("INSERT INTO posts (title, content) VALUES (?, ?)", (MARKER, "recorded before the update"))
        connection.commit()
        return cursor.lastrowid
    finally:
        connection.close()


def read_row(database):
    connection = sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True)
    try:
        return connection.execute("SELECT id, title FROM posts WHERE title = ?", (MARKER,)).fetchall()
    finally:
        connection.close()


def stop_relaunched_copies():
    # The updater relaunches the updated app without the debugging switch; stop only processes from this install directory.
    command = (
        f"Get-Process | Where-Object {{ $_.Path -and $_.Path.StartsWith('{INSTALL_DIR}', 'OrdinalIgnoreCase') }} "
        "| Select-Object -ExpandProperty Id"
    )
    output = subprocess.check_output(["powershell", "-NoProfile", "-Command", command], text=True)
    pids = [line.strip() for line in output.splitlines() if line.strip().isdigit()]
    for pid in pids:
        subprocess.run(["taskkill", "/PID", pid, "/T", "/F"], check=False)
    return len(pids)


def main():
    v1_tag, v2_tag = os.environ["V1_TAG"], os.environ["V2_TAG"]
    v1_version, v2_version = v1_tag.lstrip("v"), v2_tag.lstrip("v")
    expected_v2_text = os.environ["EXPECTED_V2_TEXT"]
    if v1_version == v2_version:
        raise RuntimeError("v1 and v2 must be different versions")

    evidence = {
        "started_at": now(),
        "v1_tag": v1_tag,
        "v2_tag": v2_tag,
        "v1_installer_sha256": sha256(os.environ["V1_INSTALLER"]),
        "v2_installer_sha256": sha256(os.environ["V2_INSTALLER"]),
    }

    install(Path(os.environ["V1_INSTALLER"]))
    exe = app_exe()
    evidence["installed_v1_product_version"] = product_version(exe)
    if evidence["installed_v1_product_version"] != v1_version:
        raise RuntimeError(f"Installed version {evidence['installed_v1_product_version']} is not {v1_version}")
    log(f"installed v1 {v1_version}")

    with sync_playwright() as playwright:
        # 1. First run creates the app's database through its own migrations.
        app = launch(exe)
        try:
            page = first_page(connect(playwright, app))
            expect(page.get_by_role("link", name="Settings")).to_be_visible(timeout=120000)
        finally:
            stop(app)

        # 2. Record a distinct row while the app is closed.
        database = database_path()
        row_id = seed(database)
        evidence["seeded_row_id"] = row_id
        log(f"seeded row {row_id} in the app database")

        # 3. v1 uses its own update controls to fetch and apply v2.
        app = launch(exe)
        try:
            page = first_page(connect(playwright, app))
            expect(page.get_by_role("link", name="Settings")).to_be_visible(timeout=120000)
            expect(page.get_by_text(f"Version {v2_version} is available")).to_be_visible(timeout=300000)
            page.get_by_role("button", name="Download", exact=True).click()
            expect(page.get_by_text(f"Version {v2_version} is ready")).to_be_visible(timeout=900000)
            log(f"app downloaded v{v2_version}")
            page.get_by_role("button", name="Restart to update", exact=True).click()
            wait_for(lambda: app.poll() is not None, 300, "the app to quit for the update")
        finally:
            if app.poll() is None:
                stop(app)

        wait_for(lambda: safe_product_version(exe) == v2_version, 900, f"the installer to apply v{v2_version}", interval=10)
        evidence["updated_product_version"] = v2_version
        log(f"installer applied v{v2_version}")
        # Give the updater's relaunch a moment, then stop only the copies running from this install directory.
        time.sleep(30)
        evidence["relaunched_processes_stopped"] = stop_relaunched_copies()

        # 4. Restart the updated app and check the version, the visible v2 change, and the same row.
        app = launch(exe)
        try:
            page = first_page(connect(playwright, app))
            expect(page.get_by_role("link", name="Settings")).to_be_visible(timeout=120000)
            expect(page.get_by_text(expected_v2_text)).to_be_visible(timeout=60000)
            evidence["visible_v2_text"] = expected_v2_text
        finally:
            stop(app)

    evidence["installed_v2_product_version"] = product_version(exe)
    if evidence["installed_v2_product_version"] != v2_version:
        raise RuntimeError(f"Updated version {evidence['installed_v2_product_version']} is not {v2_version}")
    if database_path() != database:
        raise RuntimeError("The app used a different database after the update")
    rows = read_row(database)
    if rows != [(row_id, MARKER)]:
        raise RuntimeError(f"Recorded row changed or disappeared after the update: {rows}")
    evidence["row_after_update"] = {"id": rows[0][0], "title": rows[0][1]}
    evidence["database"] = str(database)
    evidence["finished_at"] = now()

    Path(os.environ["EVIDENCE_PATH"]).write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
    log("proof passed: " + json.dumps(evidence))


if __name__ == "__main__":
    main()

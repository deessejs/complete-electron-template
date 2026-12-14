"""Exercise the real renderer through Chromium's loopback-only test transport."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

profile = Path(os.environ["RUNNER_TEMP"]) / "electron-profile"
profile.mkdir(exist_ok=True)
os.environ["XDG_CONFIG_HOME"] = str(profile)
port = 9222
flags = [f"--remote-debugging-port={port}", "--remote-debugging-address=127.0.0.1"]
if sys.argv[1:]:
    command = [*sys.argv[1:], *flags]
else:
    # electron-vite honors ELECTRON_EXEC_PATH when launching Electron.
    # Keep the user's pnpm command and isolate debugging flags to this process.
    binary = subprocess.check_output(["node", "-p", "require('electron')"], text=True).strip()
    import shlex
    wrapper = profile / "electron-ci"
    wrapper.write_text("#!/bin/sh\nexec " + shlex.join([binary, *flags]) + ' "$@"\n')
    wrapper.chmod(0o700)
    os.environ["ELECTRON_EXEC_PATH"] = str(wrapper)
    command = ["pnpm", "run", "dev"]

with sync_playwright() as playwright:
    for first_launch in (True, False):
        app = subprocess.Popen(command, start_new_session=True)
        try:
            deadline = time.monotonic() + 120
            while True:
                if app.poll() is not None:
                    raise RuntimeError(f"App exited with {app.returncode}")
                try:
                    browser = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{port}", timeout=2000)
                    break
                except Exception:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(1)
            context = browser.contexts[0]
            page = context.pages[0] if context.pages else context.wait_for_event("page")
            page.get_by_role("link", name="Settings").click()
            page.get_by_role("link", name="Appearance").click()
            dark = page.get_by_role("radio", name="Dark")
            if first_launch:
                dark.click()
                page.reload()
            from playwright.sync_api import expect
            expect(dark).to_be_checked(timeout=15000)
        finally:
            if app.poll() is None:
                os.killpg(app.pid, signal.SIGTERM)
                app.wait(timeout=15)

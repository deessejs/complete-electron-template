"""GitHub Actions desktop acceptance check, using the OS accessibility tree."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

import pyatspi


def wait_for(probe, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(0.5)
    raise RuntimeError(f"Timed out waiting for {probe}")


def control(label):
    def find(node):
        if node.name == label and node.getState().contains(pyatspi.STATE_SHOWING):
            try:
                action = node.queryAction()
                if action.nActions:
                    return node
            except NotImplementedError:
                pass
        for child in node:
            if child:
                match = find(child)
                if match:
                    return match
        return None
    return wait_for(lambda: find(pyatspi.Registry.getDesktop(0)))


def stored_theme():
    for path in Path(os.environ["XDG_CONFIG_HOME"]).rglob("settings.json"):
        if json.loads(path.read_text()).get("theme") == "dark":
            return True
    return False


os.environ["XDG_CONFIG_HOME"] = str(Path(os.environ["RUNNER_TEMP"]) / "electron-profile")
subprocess.run(["gsettings", "set", "org.gnome.desktop.interface", "toolkit-accessibility", "true"], check=True)
for first_launch in (True, False):
    command = sys.argv[1:] or ["pnpm", "run", "dev"]
    app = subprocess.Popen(command, start_new_session=True)
    try:
        control("Settings").queryAction().doAction(0)
        control("Appearance").queryAction().doAction(0)
        dark = control("Dark")
        if first_launch:
            assert not dark.getState().contains(pyatspi.STATE_CHECKED)
            dark.queryAction().doAction(0)
            wait_for(stored_theme)
        else:
            wait_for(lambda: control("Dark").getState().contains(pyatspi.STATE_CHECKED))
            assert stored_theme(), "Persisted theme missing after relaunch"
    finally:
        os.killpg(app.pid, signal.SIGTERM)
        app.wait(timeout=15)

"""Exercise the real renderer through Chromium's loopback-only test transport.

Without arguments this runs the generated-project dev path: a port-collision
case first, then two launches that must reach the dev renderer on the same
origin. With an executable argument it runs the packaged first-launch check,
which never uses the dev server and therefore never checks port 5173.
"""
import os
from pathlib import Path
import shlex
import signal
import socket
import subprocess
import sys
import time

from playwright.sync_api import expect, sync_playwright

DEV_PORT = 5173
DEV_ORIGIN = f"http://127.0.0.1:{DEV_PORT}"
CDP_PORT = 9222


def port_is_free(port):
    # SO_REUSEADDR makes TIME_WAIT leftovers from a stopped server look free, so
    # only a live listener counts as busy.
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(("127.0.0.1", port))
        except OSError:
            return False
    return True


def assert_ports_free(ports, context):
    busy = [port for port in ports if not port_is_free(port)]
    if busy:
        raise RuntimeError(
            f"Ports {busy} are already in use {context}; refusing to continue "
            "because a listener this script does not own could be loaded as the app"
        )


def wait_for_ports_free(ports, timeout):
    deadline = time.monotonic() + timeout
    while any(not port_is_free(port) for port in ports):
        if time.monotonic() >= deadline:
            busy = [port for port in ports if not port_is_free(port)]
            raise RuntimeError(f"Ports {busy} stayed in use after stopping the owned process group")
        time.sleep(0.2)


def signal_group(process, sig):
    # The launcher's pid is also the process-group id. Its children (Vite, Electron)
    # stay in that group even after the launcher itself has exited.
    try:
        os.killpg(process.pid, sig)
    except ProcessLookupError:
        pass


def stop_owned_group(process, ports):
    # Signal the group before reaping the leader so the pgid cannot be reused meanwhile.
    signal_group(process, signal.SIGTERM)
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and (process.poll() is None or any(not port_is_free(p) for p in ports)):
        time.sleep(0.2)
    if process.poll() is None or any(not port_is_free(p) for p in ports):
        signal_group(process, signal.SIGKILL)
    wait_for_ports_free(ports, timeout=15)
    if process.poll() is None:
        process.wait(timeout=15)


def assert_dev_server_collision_fails_closed(profile):
    # Occupy the template's default port with a harmless fixture that we own. The app
    # must stop with Vite's port error and must never reach "starting electron app".
    assert_ports_free([DEV_PORT], "before the collision fixture")
    fixture_root = profile / "collision-fixture"
    fixture_root.mkdir(parents=True, exist_ok=True)
    (fixture_root / "index.html").write_text("<!doctype html><title>collision fixture</title>")
    fixture = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(DEV_PORT), "--bind", "127.0.0.1", "--directory", str(fixture_root)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    dev = None
    try:
        deadline = time.monotonic() + 10
        while port_is_free(DEV_PORT):
            if fixture.poll() is not None or time.monotonic() >= deadline:
                raise RuntimeError("Could not start the harmless port collision fixture")
            time.sleep(0.1)

        dev = subprocess.Popen(
            ["pnpm", "run", "dev"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )
        try:
            output, _ = dev.communicate(timeout=120)
        except subprocess.TimeoutExpired:
            # The fixture still owns 5173 here, so the dev group is stopped without a port check.
            stop_owned_group(dev, [])
            raise RuntimeError("Dev startup hung instead of failing clearly on the occupied port 5173")

        lowered = output.lower()
        if (
            dev.returncode == 0
            or "5173" not in lowered
            or not any(phrase in lowered for phrase in ("already in use", "strictport", "port is"))
            or "starting electron app" in lowered
        ):
            raise RuntimeError(
                "Expected dev startup to fail clearly without launching Electron when port 5173 is occupied; "
                f"exit={dev.returncode}\n{output}"
            )
    finally:
        if dev is not None:
            # The fixture still owns 5173 here, so the dev group is stopped without a port check.
            stop_owned_group(dev, [])
        stop_owned_group(fixture, [DEV_PORT])
    assert_ports_free([DEV_PORT], "after the collision fixture was stopped")


def main(argv):
    profile = Path(os.environ["RUNNER_TEMP"]) / "electron-profile"
    profile.mkdir(parents=True, exist_ok=True)
    os.environ["XDG_CONFIG_HOME"] = str(profile)
    flags = [f"--remote-debugging-port={CDP_PORT}", "--remote-debugging-address=127.0.0.1"]
    dev_path = not argv[1:]

    if dev_path:
        assert_dev_server_collision_fails_closed(profile)
        # electron-vite honors ELECTRON_EXEC_PATH when launching Electron.
        # Keep the user's pnpm command and isolate debugging flags to this process.
        binary = subprocess.check_output(["node", "-p", "require('electron')"], text=True).strip()
        wrapper = profile / "electron-ci"
        wrapper.write_text("#!/bin/sh\nexec " + shlex.join([binary, *flags]) + ' "$@"\n')
        wrapper.chmod(0o700)
        os.environ["ELECTRON_EXEC_PATH"] = str(wrapper)
        command = ["pnpm", "run", "dev"]
        owned_ports = [DEV_PORT, CDP_PORT]
    else:
        command = [*argv[1:], *flags]
        owned_ports = [CDP_PORT]

    with sync_playwright() as playwright:
        for first_launch in (True, False):
            assert_ports_free(owned_ports, "before launching the app under test")
            app = subprocess.Popen(command, start_new_session=True)
            try:
                deadline = time.monotonic() + 120
                while True:
                    if app.poll() is not None:
                        raise RuntimeError(f"App exited with {app.returncode}")
                    try:
                        browser = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{CDP_PORT}", timeout=2000)
                        break
                    except Exception:
                        if time.monotonic() >= deadline:
                            raise
                        time.sleep(1)
                context = browser.contexts[0]
                page = context.pages[0] if context.pages else context.wait_for_event("page")
                settings_link = page.get_by_role("link", name="Settings")
                expect(settings_link).to_be_visible(timeout=30000)
                if dev_path and not page.url.startswith(f"{DEV_ORIGIN}/"):
                    raise RuntimeError(f"Renderer loaded {page.url!r}; expected the dev server at {DEV_ORIGIN}")
                settings_link.click()
                page.get_by_role("link", name="Appearance").click()
                dark = page.get_by_role("radio", name="Dark")
                if first_launch:
                    dark.click()
                    page.reload()
                expect(dark).to_be_checked(timeout=15000)
            finally:
                stop_owned_group(app, owned_ports)


main(sys.argv)

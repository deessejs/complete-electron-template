"""Exercise the real renderer through Chromium's loopback-only test transport.

Dev path (no arguments, run in a generated workspace):
  1. Port 5173 is held by a distinct-content fixture this script owns. The app
     must start on another loopback port and show its own UI, never the fixture.
  2. With 5173 free, the app must start on 5173 and keep the persisted setting.
  3. If PEER_WORKSPACE is set, a second generated workspace starts at the same
     time. Both must bind different loopback origins and show their own app.

Packaged path (one argument, the packaged executable): first-launch persistence
only. It never uses the dev server and never checks port 5173.
"""
import os
from pathlib import Path
import shlex
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

DEV_PORT = 5173
CDP_PORT = 9222
PEER_CDP_PORT = 9223
FIXTURE_MARKER = "SMOKE-FIXTURE-NOT-THE-APP"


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
        raise RuntimeError(f"Ports {busy} are already in use {context}")


def wait_for_ports_free(ports, timeout):
    deadline = time.monotonic() + timeout
    while any(not port_is_free(port) for port in ports):
        if time.monotonic() >= deadline:
            busy = [port for port in ports if not port_is_free(port)]
            raise RuntimeError(f"Ports {busy} stayed in use after stopping the owned process group")
        time.sleep(0.2)


def signal_group(process, sig):
    # The launcher's pid is also the process-group id. Children (Vite, Electron)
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


def start_fixture(profile):
    """Hold port 5173 with a server this script owns and whose content is recognisable."""
    assert_ports_free([DEV_PORT], "before starting the port fixture")
    root = profile / "port-fixture"
    root.mkdir(parents=True, exist_ok=True)
    (root / "index.html").write_text(
        f"<!doctype html><title>{FIXTURE_MARKER}</title><p>{FIXTURE_MARKER}</p>"
    )
    fixture = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(DEV_PORT), "--bind", "127.0.0.1", "--directory", str(root)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    deadline = time.monotonic() + 10
    while port_is_free(DEV_PORT):
        if fixture.poll() is not None or time.monotonic() >= deadline:
            raise RuntimeError("Could not start the port fixture")
        time.sleep(0.1)
    with urllib.request.urlopen(f"http://127.0.0.1:{DEV_PORT}/", timeout=5) as response:
        if FIXTURE_MARKER not in response.read().decode():
            raise RuntimeError("Port 5173 is not served by the fixture this script started")
    return fixture


def make_launch(profile, name, cdp_port, workspace):
    """Per-launch environment: its own user-data dir and its own CDP port."""
    config_home = profile / name
    config_home.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "XDG_CONFIG_HOME": str(config_home)}
    # electron-vite honors ELECTRON_EXEC_PATH when launching Electron. The wrapper
    # carries this launch's debugging flags, so nothing leaks into other launches.
    binary = subprocess.check_output(["node", "-p", "require('electron')"], cwd=workspace, text=True).strip()
    flags = [f"--remote-debugging-port={cdp_port}", "--remote-debugging-address=127.0.0.1"]
    wrapper = config_home / "electron-ci"
    wrapper.write_text("#!/bin/sh\nexec " + shlex.join([binary, *flags]) + ' "$@"\n')
    wrapper.chmod(0o700)
    env["ELECTRON_EXEC_PATH"] = str(wrapper)
    return env


def connect_cdp(playwright, app, cdp_port):
    deadline = time.monotonic() + 120
    while True:
        if app.poll() is not None:
            raise RuntimeError(f"App exited with {app.returncode}")
        try:
            return playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{cdp_port}", timeout=2000)
        except Exception:
            if time.monotonic() >= deadline:
                raise
            time.sleep(1)


def first_page(context):
    return context.pages[0] if context.pages else context.wait_for_event("page")


def check_renderer(page, expected_port=None):
    """Return the loopback port the renderer loaded from, after checking it is the app."""
    expect(page.get_by_role("link", name="Settings")).to_be_visible(timeout=60000)
    if FIXTURE_MARKER in page.content():
        raise RuntimeError("Renderer displayed the port fixture instead of the app")
    parts = urlsplit(page.url)
    if parts.scheme != "http" or parts.hostname != "127.0.0.1" or parts.port is None:
        raise RuntimeError(f"Renderer loaded {page.url!r}; expected a loopback dev origin")
    if expected_port is not None and parts.port != expected_port:
        raise RuntimeError(f"Renderer loaded port {parts.port}; expected {expected_port}")
    return parts.port


def exercise_settings(page, click_dark):
    page.get_by_role("link", name="Settings").click()
    page.get_by_role("link", name="Appearance").click()
    dark = page.get_by_role("radio", name="Dark")
    if click_dark:
        dark.click()
        page.reload()
    expect(dark).to_be_checked(timeout=15000)


def run_dev_app(playwright, workspace, env, cdp_port, click_dark, expected_port=None, forbidden_port=None):
    assert_ports_free([cdp_port], "before launching the dev app")
    app = subprocess.Popen(["pnpm", "run", "dev"], cwd=workspace, env=env, start_new_session=True)
    bound = None
    try:
        browser = connect_cdp(playwright, app, cdp_port)
        page = first_page(browser.contexts[0])
        bound = check_renderer(page, expected_port)
        if bound == forbidden_port:
            raise RuntimeError(f"Dev app bound the port {forbidden_port} that was supposed to be occupied")
        exercise_settings(page, click_dark)
        return bound
    finally:
        stop_owned_group(app, [cdp_port] + ([bound] if bound is not None else []))


def run_coexist(playwright, workspace, peer, profile):
    """Start two independent workspaces together; each must bind its own origin."""
    assert_ports_free([DEV_PORT, CDP_PORT, PEER_CDP_PORT], "before starting two dev sessions")
    env_a = make_launch(profile, "coexist-a", CDP_PORT, workspace)
    env_b = make_launch(profile, "coexist-b", PEER_CDP_PORT, peer)
    app_a = subprocess.Popen(["pnpm", "run", "dev"], cwd=workspace, env=env_a, start_new_session=True)
    app_b = subprocess.Popen(["pnpm", "run", "dev"], cwd=peer, env=env_b, start_new_session=True)
    bound_a = bound_b = None
    try:
        page_a = first_page(connect_cdp(playwright, app_a, CDP_PORT).contexts[0])
        bound_a = check_renderer(page_a)
        page_b = first_page(connect_cdp(playwright, app_b, PEER_CDP_PORT).contexts[0])
        bound_b = check_renderer(page_b)
        if bound_a == bound_b:
            raise RuntimeError(f"Both workspaces loaded the same origin port {bound_a}")
        if DEV_PORT not in (bound_a, bound_b):
            raise RuntimeError(f"Neither workspace bound the default port {DEV_PORT}")
        print(f"coexist: main workspace loaded port {bound_a}, peer workspace loaded port {bound_b}")
    finally:
        stop_owned_group(app_a, [CDP_PORT] + ([bound_a] if bound_a is not None else []))
        stop_owned_group(app_b, [PEER_CDP_PORT] + ([bound_b] if bound_b is not None else []))


def run_dev_path(playwright, workspace, profile):
    # 1. Port 5173 is occupied by a server this script owns; the app must bind elsewhere.
    fixture = start_fixture(profile)
    try:
        env = make_launch(profile, "dev", CDP_PORT, workspace)
        bound = run_dev_app(playwright, workspace, env, CDP_PORT, click_dark=True, forbidden_port=DEV_PORT)
        print(f"occupied 5173: app loaded its own origin on port {bound}")
    finally:
        stop_owned_group(fixture, [DEV_PORT])

    # 2. Default port free: the app binds 5173 and shows the setting it saved above.
    env = make_launch(profile, "dev", CDP_PORT, workspace)
    bound = run_dev_app(playwright, workspace, env, CDP_PORT, click_dark=False, expected_port=DEV_PORT)
    print(f"free 5173: app loaded port {bound} and the persisted setting")

    # 3. Two independent workspaces at the same time.
    peer = os.environ.get("PEER_WORKSPACE")
    if peer:
        run_coexist(playwright, workspace, Path(peer), profile)


def run_packaged_path(playwright, command, profile):
    env = {**os.environ, "XDG_CONFIG_HOME": str(make_config_home(profile, "packaged"))}
    flags = [f"--remote-debugging-port={CDP_PORT}", "--remote-debugging-address=127.0.0.1"]
    for first_launch in (True, False):
        assert_ports_free([CDP_PORT], "before launching the packaged app")
        app = subprocess.Popen([*command, *flags], env=env, start_new_session=True)
        try:
            browser = connect_cdp(playwright, app, CDP_PORT)
            page = first_page(browser.contexts[0])
            expect(page.get_by_role("link", name="Settings")).to_be_visible(timeout=60000)
            exercise_settings(page, click_dark=first_launch)
        finally:
            stop_owned_group(app, [CDP_PORT])


def make_config_home(profile, name):
    config_home = profile / name
    config_home.mkdir(parents=True, exist_ok=True)
    return config_home


def main(argv):
    profile = Path(os.environ["RUNNER_TEMP"]) / "electron-profile"
    profile.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        if argv[1:]:
            run_packaged_path(playwright, argv[1:], profile)
        else:
            run_dev_path(playwright, Path.cwd(), profile)


main(sys.argv)

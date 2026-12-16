"""Windows installer smoke test for the unsigned preview installer. Disposable CI rehearsal only.

It is not a signing check, not an update proof, and not a data-preservation proof of any real release.

It installs the NSIS preview artifact the job just built, into a fresh directory, and starts the app exactly as a
user would: no debugging switch, no listener, no product hook. It drives the app only through Windows UI Automation.
Steps:

1. Silent install into a clean directory. Registration and ProductVersion must match the package version.
   The artifact is unsigned, so its signature is recorded as not checked, never as valid.
2. Start the app in an isolated profile (APPDATA and LOCALAPPDATA point at fresh folders for this job).
   Pass only when UI Automation can see a control named "Settings". A missing UI tree fails the job.
3. The app's first launch creates its own database. The location is discovered, not assumed.
4. Close the app in order (a close request, then a wait for exit), write a sentinel row while no app runs,
   relaunch, and wait for "Settings" again.
5. Close in order, then check the sentinel row still exists in the same database file.

Failures capture sanitized diagnostics first (see windows-update-proof.py) before anything is forcibly stopped.
The harness module is reused so the same install, launch, and shutdown code is exercised, not a copy of it.
"""
import importlib.util
import json
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("windows_update_proof", HERE / "windows-update-proof.py")
proof = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(proof)

RUNNER_TEMP = Path(os.environ["RUNNER_TEMP"])
SETTINGS_NAME = "Settings"


def isolate_profile():
    # Fresh roaming and local app data for this job only; the runner's own profile is never used.
    appdata = RUNNER_TEMP / "smoke-appdata"
    localappdata = RUNNER_TEMP / "smoke-localappdata"
    appdata.mkdir(parents=True, exist_ok=True)
    localappdata.mkdir(parents=True, exist_ok=True)
    os.environ["APPDATA"] = str(appdata)
    os.environ["LOCALAPPDATA"] = str(localappdata)
    proof.APP_DATA = appdata
    proof.DIAG_DIR = RUNNER_TEMP / "installer-smoke-diagnostics"


def settings_visible():
    window = proof.app_window()
    if window is None:
        return None
    matches = window.descendants(title=SETTINGS_NAME)
    return matches or None


def wait_for_settings(description):
    proof.wait_for(settings_visible, proof.TIMEOUTS["window"], description)


def verify_registration(exe, version, evidence):
    registrations = proof.installed_registrations()
    if len(registrations) != 1:
        raise RuntimeError(f"Expected one NSIS uninstall registration for the preview install, found {len(registrations)}")
    registration = registrations[0]
    location = str(registration.get("InstallLocation") or "").rstrip("\\").lower()
    if location != str(proof.INSTALL_DIR).rstrip("\\").lower():
        raise RuntimeError(f"Registered InstallLocation {location!r} is not the smoke install directory")
    if registration.get("DisplayVersion") != version:
        raise RuntimeError(f"Registered DisplayVersion {registration.get('DisplayVersion')!r} is not {version}")
    product_version = proof.safe_file_version(exe)
    if product_version != version:
        raise RuntimeError(f"Executable ProductVersion {product_version!r} is not {version}")
    evidence["installed"] = {
        "registered_display_version": registration.get("DisplayVersion"),
        "product_version": product_version,
        "signature_checked": False,
        "signature_note": "unsigned disposable preview artifact; its signature is not checked or claimed",
    }


def run_smoke(installer, version, evidence):
    proof.install(installer)
    exe = proof.app_exe()
    verify_registration(exe, version, evidence)
    event = proof.event

    databases_before = proof.app_databases()
    proof.launch(exe)
    wait_for_settings("the Settings control to be visible through UI Automation")
    event(evidence, "Settings visible through UI Automation on first launch")
    created = proof.app_databases() - databases_before
    if len(created) != 1:
        raise RuntimeError(f"Expected the first launch to create exactly one app database, found {len(created)}")
    database = created.pop()
    evidence["database"] = str(database)
    evidence["database_location"] = str(database.relative_to(proof.APP_DATA))
    proof.close_app_in_order(evidence, "first launch")

    proof.assert_no_app_running("writing the sentinel row")
    evidence["sentinel_row_id"] = proof.seed(database)
    event(evidence, "wrote the sentinel row while no app process was running")

    proof.launch(exe)
    wait_for_settings("the Settings control after relaunch")
    event(evidence, "Settings visible through UI Automation after relaunch")
    if proof.app_databases() != {database}:
        raise RuntimeError(f"Expected the same single database after relaunch, found {sorted(proof.app_databases())}")
    proof.close_app_in_order(evidence, "relaunch")

    proof.assert_no_app_running("checking the sentinel row")
    rows = proof.rows_with_marker(database)
    if rows != [(evidence["sentinel_row_id"], proof.MARKER)]:
        raise RuntimeError(f"Sentinel row missing or changed after relaunch: {rows}")
    evidence["sentinel_survived_relaunch"] = True


def main():
    installers = sorted(Path("apps/desktop/release").glob("*-setup-*.exe"))
    if len(installers) != 1:
        raise RuntimeError(f"Expected one preview installer in apps/desktop/release, found {len(installers)}")
    installer = installers[0]
    version = json.loads(Path("apps/desktop/package.json").read_text(encoding="utf-8"))["version"]
    isolate_profile()
    evidence = {
        "status": "failed",
        "started_at": proof.now(),
        "installer": installer.name,
        "installer_sha256": proof.sha256(installer),
        "version": version,
        "isolated_profile": True,
        "credentials_in_app_environment": False,
    }
    evidence_path = Path(os.environ["EVIDENCE_PATH"])
    try:
        run_smoke(installer, version, evidence)
        evidence["status"] = "passed"
        proof.log("installer smoke passed")
    except Exception as error:
        evidence["error"] = f"{type(error).__name__}: {error}"
        proof.collect_diagnostics(evidence)
        try:
            evidence["stopped_after_diagnostics"] = proof.stop_after_failure()
        except Exception as cleanup_error:
            evidence["cleanup_error"] = f"{type(cleanup_error).__name__}: {cleanup_error}"
        proof.log(f"installer smoke failed: {evidence['error']}")
        raise
    finally:
        evidence["finished_at"] = proof.now()
        evidence_path.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()

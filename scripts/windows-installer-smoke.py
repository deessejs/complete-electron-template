"""Windows installer smoke test for the unsigned preview installer. Disposable CI rehearsal only.

It is not a signing check, not an update proof, and not a data-preservation proof of any real release.

It installs the NSIS preview artifact the job just built, starts the app exactly as a user would (no debugging
switch, no listener, no product hook), and drives it only through Windows UI Automation. Steps:

1. Derives the expected identity from the effective configuration: the electron-builder productName and the
   version in apps/desktop/package.json. Nothing is assumed about which name NSIS writes.
2. Requires a clean runner: no uninstall registration with an expected name exists before the install.
3. Snapshots every uninstall entry (all explicit registry views) and the real shell folders.
4. Runs the installer silently into a custom directory (/S /D=<dir>, the same form the update proof uses) and records
   its exit code. It waits, bounded, for the installer's own
   processes and any process running from the per-user Programs folder to finish.
5. Identifies the installation through the shared harness: a registration that did not exist in the snapshot, named
   exactly as the product or the product plus the version, carrying the built version, whose recorded locations
   agree with the custom install directory. That directory must hold exactly one application executable whose
   ProductVersion is the built version. Anything else fails; there is no loose name fallback.
6. Starts the app with no extra arguments. UI Automation must see a control named "Settings" (no silent fallback).
7. Discovers the database by diffing the Roaming app-data folder (the shell folder Electron uses) across the first
   launch. Closes in order, writes a
   sentinel row while no app runs, relaunches, waits for "Settings", closes in order, and checks the sentinel row.

The signature is recorded as not checked. Failures print and record only the new uninstall entries (sanitized),
then capture diagnostics, before anything is forcibly stopped. The harness module is reused, not copied.
"""
import importlib.util
import json
import os
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("windows_update_proof", HERE / "windows-update-proof.py")
proof = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(proof)

RUNNER_TEMP = Path(os.environ["RUNNER_TEMP"])
SETTINGS_NAME = "Settings"


def package_metadata():
    package = json.loads(Path("apps/desktop/package.json").read_text(encoding="utf-8"))
    for key in ("name", "version"):
        if not package.get(key):
            raise RuntimeError(f"apps/desktop/package.json must declare {key}")
    return package["name"], package["version"]


def package_version():
    return package_metadata()[1]


def use_shell_app_data():
    # Electron resolves userData from the Roaming shell folder, not from the APPDATA variable, so the database is
    # found there. The CI runner is disposable; the profile is not redirected and the evidence says so.
    proof.APP_DATA = Path(proof.known_folder("roaming"))
    proof.DIAG_DIR = RUNNER_TEMP / "installer-smoke-diagnostics"


def install_preview(installer, identity, evidence, state):
    roots = {name: proof.known_folder(name) for name in ("local_appdata", "program_files", "program_files_x86")}
    evidence["known_folders"] = roots
    evidence["environment_local_appdata"] = os.environ.get("LOCALAPPDATA")
    programs_root = Path(roots["local_appdata"]) / "Programs"
    # The install goes to a custom directory with /D=, exactly as the update proof installs v1 and v2. The registration
    # must then name that directory in every trusted source. NSIS requires /D= to be the last argument, unquoted.
    custom_dir = RUNNER_TEMP / "preview-custom-install"
    if custom_dir.exists():
        raise RuntimeError("The custom install directory already exists; the smoke requires a clean runner")
    expected_folder = custom_dir
    evidence["expected_install_folder"] = str(expected_folder)
    install_arguments = ["/S", f"/D={custom_dir}"]

    before = proof.uninstall_snapshot()
    state["before"] = before
    if any(entry["DisplayName"] in identity["display_names"] for entry in before.values()):
        raise RuntimeError("A registration for the product already exists on this runner; the smoke requires a clean runner")
    dirs_before = {name: set(proof.directory_names(path)) for name, path in roots.items()}

    started = proof.now()
    completed = subprocess.run([str(installer), *install_arguments], timeout=proof.TIMEOUTS["installer"],
                               env=proof.clean_env(), check=False)
    evidence["installer"] = {
        "file": installer.name,
        "arguments": install_arguments,
        "exit_code": completed.returncode,
        "started_at": started,
        "finished_at": proof.now(),
    }
    if completed.returncode != 0:
        raise RuntimeError(f"The preview installer exited with code {completed.returncode}")

    stem = installer.stem
    last_running = []

    def installer_tree_finished():
        running = proof.installer_processes(stem, programs_root)
        if running:
            last_running[:] = running
            return None
        return True

    proof.wait_for(installer_tree_finished, proof.TIMEOUTS["app_exit"], "the installer's processes to finish")
    evidence["installer_children"] = {
        "matched_by": ["installer file name", f"Programs folder under {programs_root}"],
        "still_running_at_last_observation": [{"id": p["Id"], "name": p["ProcessName"]} for p in last_running],
    }

    dirs_after = {name: set(proof.directory_names(path)) for name, path in roots.items()}
    evidence["new_directories"] = {name: sorted(dirs_after[name] - dirs_before[name]) for name in roots}

    try:
        exe = proof.identify_installed_copy(identity, expected_folder, evidence, "identified",
                                            before=before, publisher=None)
    except RuntimeError as error:
        listing = json.dumps(proof.new_entries_since(before), default=str)
        raise RuntimeError(f"{error}; new uninstall entries since the snapshot: {listing}") from error

    proof.INSTALL_DIR = exe.parent
    proof.event(evidence, "identified exactly one new registration for the built version",
                location=str(exe.parent), executable=exe.name)
    return exe


def settings_visible():
    window = proof.app_window()
    if window is None:
        return None
    matches = window.descendants(title=SETTINGS_NAME)
    return matches or None


def wait_for_settings(description):
    proof.wait_for(settings_visible, proof.TIMEOUTS["window"], description)


def run_smoke(installer, identity, evidence, state):
    exe = install_preview(installer, identity, evidence, state)

    databases_before = proof.app_databases()
    proof.launch(exe)
    wait_for_settings("the Settings control to be visible through UI Automation")
    proof.event(evidence, "Settings visible through UI Automation on first launch")
    created = proof.app_databases() - databases_before
    if len(created) != 1:
        raise RuntimeError(f"Expected the first launch to create exactly one app database, found {len(created)}")
    database = created.pop()
    evidence["database"] = str(database)
    evidence["database_location"] = str(database.relative_to(proof.APP_DATA))
    proof.close_app_in_order(evidence, "first launch")

    proof.assert_no_app_running("writing the sentinel row")
    evidence["sentinel_row_id"] = proof.seed(database)
    proof.event(evidence, "wrote the sentinel row while no app process was running")

    proof.launch(exe)
    wait_for_settings("the Settings control after relaunch")
    proof.event(evidence, "Settings visible through UI Automation after relaunch")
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
    identity = proof.canonical_identity(package_version())
    use_shell_app_data()
    evidence = {
        "status": "failed",
        "started_at": proof.now(),
        "installer": installer.name,
        "installer_sha256": proof.sha256(installer),
        "identity_derived_from": ["apps/desktop/electron-builder.json productName", "apps/desktop/package.json version and name"],
        "identity": identity,
        "isolated_profile": False,
        "app_data_root": "roaming shell folder (disposable runner, not redirected)",
        "credentials_in_app_environment": False,
    }
    state = {}
    evidence_path = Path(os.environ["EVIDENCE_PATH"])
    try:
        run_smoke(installer, identity, evidence, state)
        evidence["status"] = "passed"
        proof.log("installer smoke passed")
    except Exception as error:
        evidence["error"] = f"{type(error).__name__}: {error}"
        if "before" in state:
            try:
                evidence["new_uninstall_entries"] = proof.new_entries_since(state["before"])
            except Exception as read_error:
                evidence["new_uninstall_entries_error"] = f"{type(read_error).__name__}: {read_error}"
            proof.log(f"new uninstall entries since snapshot: {json.dumps(evidence.get('new_uninstall_entries'), default=str)}")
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

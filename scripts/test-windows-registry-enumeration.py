"""CI-only fixture test for the uninstall-registry contract used by the installer smoke and the update proof.

It runs on the Windows runner only. It creates uniquely named fixture entries under the current user's Uninstall key,
checks the contract (exact DisplayName matching, ambiguity visible as a count, entries without a DisplayName ignored,
the current-user view labelled), and deletes only the keys it created. It never prints unrelated programs.
"""
import importlib.util
import uuid
import winreg
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("windows_update_proof", HERE / "windows-update-proof.py")
proof = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(proof)

RUN = uuid.uuid4().hex
FIXTURE_NAME = f"CI registry fixture {RUN}"
KEYS = {
    "first": f"{proof.UNINSTALL_PATH}\\ci-fixture-first-{RUN}",
    "second": f"{proof.UNINSTALL_PATH}\\ci-fixture-second-{RUN}",
    "nameless": f"{proof.UNINSTALL_PATH}\\ci-fixture-nameless-{RUN}",
}
CREATED = []


def create(path, values):
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, path, 0, winreg.KEY_WRITE) as key:
        for name, value in values.items():
            winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value)
    CREATED.append(path)


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def fixture_entries(entries, name):
    return [entry for entry in entries if entry["DisplayName"] == name]


def main():
    try:
        create(KEYS["first"], {"DisplayName": FIXTURE_NAME, "DisplayVersion": "1.0.0", "InstallLocation": r"C:\ci-fixture-a"})
        create(KEYS["second"], {"DisplayName": FIXTURE_NAME, "DisplayVersion": "1.0.0", "InstallLocation": r"C:\ci-fixture-b"})
        create(KEYS["nameless"], {"DisplayVersion": "1.0.0", "InstallLocation": r"C:\ci-fixture-c"})

        entries = proof.read_uninstall_entries()
        matches = fixture_entries(entries, FIXTURE_NAME)
        check(len(matches) == 2, f"two fixtures with one DisplayName must both be visible, found {len(matches)}")
        check(all(entry["view"] == "current-user" for entry in matches), "fixtures in HKCU must be labelled current-user")
        check(all(entry["key"].endswith(RUN) for entry in matches), "only this run's fixtures may match")
        check(not any(entry["DisplayVersion"] == "1.0.0" and entry["InstallLocation"] == r"C:\ci-fixture-c" for entry in entries),
              "an entry without a DisplayName must be ignored")

        check(proof.installed_registrations() == [e for e in entries if e["DisplayName"] == proof.PRODUCT],
              "the product lookup must be an exact DisplayName match over the same enumeration")
        check(not fixture_entries(proof.installed_registrations(), FIXTURE_NAME), "fixtures must not match the product name")

        check(fixture_entries(entries, f"CI registry fixture absent {RUN}") == [], "an absent name must match nothing")
        views = {entry["view"] for entry in entries}
        check(views <= {"current-user", "machine-64", "machine-32"}, f"unexpected view labels: {views}")

        print(f"registry enumeration contract passed: {len(entries)} entries read across explicit views {sorted(views)}")
    finally:
        for path in CREATED:
            try:
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, path)
            except FileNotFoundError:
                pass
        for path in CREATED:
            try:
                winreg.OpenKey(winreg.HKEY_CURRENT_USER, path)
                raise RuntimeError("a fixture key was not removed")
            except FileNotFoundError:
                pass


if __name__ == "__main__":
    main()

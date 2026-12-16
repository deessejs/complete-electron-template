"""CI-only fixture test for the uninstall-registry contract used by the installer smoke and the update proof.

It runs on the Windows runner only. It creates uniquely named fixture entries under the current user's Uninstall key,
checks the contract (exact name and version matching, ambiguity visible as a count, entries without a DisplayName
ignored, the current-user view labelled, executable parsing, and refusal without trusted evidence), and deletes only
the keys it created. It never prints unrelated programs.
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
FIXTURE = f"CI registry fixture {RUN}"
FIXTURE_IDENTITY = {"product_name": FIXTURE, "version": "1.0.0", "display_names": [FIXTURE, f"{FIXTURE} 1.0.0"]}
FIXTURES = {
    "exact": {"DisplayName": FIXTURE, "DisplayVersion": "1.0.0"},
    "spaced": {"DisplayName": f"{FIXTURE} 1.0.0", "DisplayVersion": "1.0.0"},
    "other-version": {"DisplayName": f"{FIXTURE} 1.0.1", "DisplayVersion": "1.0.1"},
    "extra-words": {"DisplayName": f"{FIXTURE} extra", "DisplayVersion": "1.0.0"},
    "nameless": {"DisplayVersion": "1.0.0", "InstallLocation": r"C:\ci-fixture-nameless"},
}
CREATED = []


def create(name, values):
    path = f"{proof.UNINSTALL_PATH}\\ci-fixture-{name}-{RUN}"
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, path, 0, winreg.KEY_WRITE) as key:
        for value_name, value in values.items():
            winreg.SetValueEx(key, value_name, 0, winreg.REG_SZ, value)
    CREATED.append(path)


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def check_raises(function, message):
    try:
        function()
    except RuntimeError:
        return
    raise AssertionError(message)


def check_parsing():
    check(proof.executable_path_from_value(r'"C:\Programs\App\App.exe",0') == r"C:\Programs\App\App.exe",
          "a quoted DisplayIcon with an index must yield the executable")
    check(proof.executable_path_from_value(r"C:\Program Files\App\App.exe") == r"C:\Program Files\App\App.exe",
          "an unquoted path with spaces must yield the executable")
    check(proof.executable_path_from_value(r'"C:\App Dir\Uninstall App.exe" /S') == r"C:\App Dir\Uninstall App.exe",
          "an uninstall command with arguments must yield the executable")
    check(proof.executable_path_from_value(r"C:\App\readme.txt") is None, "a non-executable value must yield None")
    check(proof.executable_path_from_value(None) is None, "a missing value must yield None")


def main():
    try:
        create("exact", FIXTURES["exact"])
        create("spaced", FIXTURES["spaced"])
        create("other-version", FIXTURES["other-version"])
        create("extra-words", FIXTURES["extra-words"])
        create("nameless", FIXTURES["nameless"])

        entries = [entry for entry in proof.read_uninstall_entries() if entry["key"].endswith(RUN)]
        check(all(entry["view"] == "current-user" for entry in entries), "fixtures in HKCU must be labelled current-user")
        check(not any(entry["key"].endswith(f"nameless-{RUN}") for entry in entries),
              "an entry without a DisplayName must be ignored")

        matches = proof.matching_registrations(entries, FIXTURE_IDENTITY)
        check(len(matches) == 2, f"exactly the exact and spaced forms must match, found {len(matches)}")
        check({entry["key"] for entry in matches} == {f"ci-fixture-exact-{RUN}", f"ci-fixture-spaced-{RUN}"},
              "the matched keys must be the exact and spaced fixtures")

        product_identity = proof.canonical_identity("1.2.3")
        check(product_identity["display_names"] == [proof.PRODUCT, f"{proof.PRODUCT} 1.2.3"],
              "the canonical identity must be exactly the product name and the product name plus the version")

        check_parsing()
        check(proof.same_version("0.1.0.0", "0.1.0"), "a four-part ProductVersion must match its three-part version")
        check(not proof.same_version("0.1.1.0", "0.1.0") and not proof.same_version("0.1.0-beta.1", "0.1.0"),
              "a different or non-numeric version must not match")

        check_raises(lambda: proof.resolve_installation(matches, FIXTURE_IDENTITY, Path(r"C:\ci-fixture-missing"), {}),
                     "two matches must be refused as ambiguous")
        only_nameless_location = [{
            "view": "current-user", "key": "x", "DisplayName": FIXTURE, "DisplayVersion": "1.0.0",
            "InstallLocation": None, "DisplayIconExe": None, "UninstallerExe": None,
        }]
        check_raises(lambda: proof.resolve_installation(only_nameless_location, FIXTURE_IDENTITY,
                                                        Path(r"C:\ci-fixture-missing"), {}),
                     "a registration without trusted location evidence must be refused")

        print(f"registry enumeration contract passed: {len(entries)} fixtures read in the current-user view")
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

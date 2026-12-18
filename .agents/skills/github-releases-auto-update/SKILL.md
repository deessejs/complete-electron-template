---
name: github-releases-auto-update
description: Configure this generated Electron app for signed Windows x64 NSIS releases and opt-in updates from its own public GitHub Releases repository.
---

# Configure GitHub Releases and Windows auto-update

Use this skill in a generated project after `deessejs template init complete-electron-template`. It changes that project's app configuration, updater code, and GitHub Actions settings so it can ship signed Windows x64 NSIS releases and offer in-app updates from GitHub Releases.

## Scope and current template state

This template includes the `electron-updater` 6.6.2 runtime, a bounded updater IPC API, a small update control, a migration backup, and a manually triggered signed-release workflow. Updates are **disabled by default** in development and packaged builds. The starter `appId`, product name, package version, and repository are placeholders. The starter has no release credentials and no real release has been created.

The GitHub Releases client must anonymously reach the release metadata and installer assets. Use a **public repository** for the app's releases. A private GitHub repository's release assets require authorization; an installed client cannot safely carry the publisher's token, so private-repository updates do not work out of the box. Do not add a generic HTTPS feed, another distribution provider, a token to the app, or an unsigned publishing fallback. If public release assets do not meet the product's access needs, stop and report that constraint for a separate product decision.

Use the existing GitHub Releases provider only. Do not implement another installer family or platform in this task. The lockfile resolves electron-builder 26.15.3 and electron-updater 6.6.2. Check the lockfile before relying on version-sensitive options.

## Human prerequisites

Before enabling publishing, identify which items require owner action. Continue with all non-secret setup that can be grounded in the generated project and its existing GitHub remote; do not wait to make useful code or configuration changes:

1. Choose and create the app's own GitHub repository. It must be public for anonymous installed-client reads. The owner must have permission to change repository settings and configure Actions.
2. Choose a unique reverse-DNS `appId`, stable product name, and stable app data identity. Decide these before the first installation; changing the Electron app name later can move `userData` and make existing SQLite data appear missing.
3. Obtain a Windows Authenticode code-signing certificate in PFX form from the publisher's chosen provider. The human controls certificate issuance, identity, renewal, and revocation. Do not buy a service or request, generate, inspect, copy, or expose a real certificate or password as part of this task.
4. In the app repository, enable Actions, allow GitHub Actions to create pull requests, and set the repository `GITHUB_TOKEN` permissions so the Changesets action can open its version PR and the protected publisher can create releases. Require the `Desktop version PR / lint and Windows NSIS build` status for merges when branch protection supports required checks. Create a protected Actions environment named `windows-release`; require human reviewers and restrict deployment branches to `main`. Release write permission is scoped to the staging job only; the signing job holds read-only contents and the signing secrets. Set the repository variable `WINDOWS_RELEASE_ENABLED` to `true` only after the owner, repository, signer, and environment are ready. It is unset in the template and in generated projects, so every publish job is skipped until it is set.
5. In that protected environment, the owner adds two Actions secrets with exactly these names: `WINDOWS_CERTIFICATE_BASE64` (base64 encoding of the PFX bytes) and `WINDOWS_CERTIFICATE_PASSWORD` (the PFX password). Never put either value in source, build artifacts, the client, command output, or a request to this agent.

If the certificate, identity, reviewer protection, or release permission is not ready, complete non-secret code configuration, do not start a release workflow, and report the remaining prerequisite. Enable installed-client updates only after the app's own public repository and exact owner/repository are confirmed. The workflow intentionally fails before packaging when signing credentials are absent.

## Configure the generated app

Inspect the app's current main, preload, and title-bar code first. Preserve existing behavior and use the included updater surfaces instead of adding a second updater or a renderer-to-Node bridge.

1. Set `apps/desktop/package.json` `name`, `version`, and `repository.url` to the product values and its own GitHub repository. The `version` must equal the release tag without the leading `v`.
2. In `apps/desktop/electron-builder.json`, set a unique `appId` and stable `productName`; preserve the existing Windows `nsis` x64 target. Configure the GitHub publisher and expected signing identity, for example:

   ```json
   {
     "publish": [{ "provider": "github", "owner": "YOUR_ORG", "repo": "YOUR_APP_REPOSITORY" }],
     "win": {
       "target": [{ "target": "nsis", "arch": ["x64"] }],
       "publisherName": ["YOUR AUTHENTICODE PUBLISHER NAME"]
     }
   }
   ```

   Also keep the NSIS `nsis.artifactName` template free of spaces (the template sets `${name}-setup-${version}-${arch}.${ext}`), because GitHub rewrites spaces in asset names and would break the `latest.yml` URL.

   Merge these fields into the existing configuration; do not replace its files, output, or NSIS settings. The owner and repository must match `repository.url` exactly. `publisherName` must match the signing certificate's Authenticode subject and is checked against the signed installer before any release is published.
3. In `apps/desktop/src/main/index.ts`, only after confirming the product's repository is public and the owner/repository match the builder configuration, change `updatesEnabled` to `true`, and set `updateOwner` and `updateRepo` to that repository. Keep the existing guard that requires a packaged Windows x64 app. Never enable updates in development. Keep `autoDownload` and `autoInstallOnAppQuit` disabled. Do not expose feed URLs, filesystem paths, or updater objects through preload.
4. Preserve the stable `userData/data/database.sqlite` location across releases. Do not rename the app identity after the first customer install. Keep the online SQLite backup before migrations and make new migrations compatible with the previous version where practical. Do not automatically restore an older backup after an update failure because that can discard newer user data.
5. Confirm the application checks for releases when a packaged app starts and renders the existing update control: available version, explicit download, progress, recoverable error/offline state, **Later**, and explicit **Restart to update**. A downloaded update must never force an install or restart. Preserve the existing trusted-sender IPC check.
6. Keep `.github/workflows/release-desktop.yml` as the unsigned preview/artifact workflow. A normal merge to `main` containing a `desktop` Changesets entry creates or updates one human-merged version PR. The action only versions packages and changelogs: it has no npm publish command, and private workspace packages are versioned without npm tags. The bot-created PR does not reliably trigger follow-up Actions checks with `GITHUB_TOKEN`, so the originating workflow builds and lints that exact PR head on Windows and publishes the `Desktop version PR / lint and Windows NSIS build` commit status. Once its version-only commit is merged to `main`, `.github/workflows/publish-desktop.yml` runs for that exact commit when `WINDOWS_RELEASE_ENABLED` is `true`. The signing job waits for `windows-release` approval, verifies repository identity and the version-only diff, builds and signs NSIS x64, and validates Authenticode and `latest.yml` before retaining the build. The staging job waits for a second `windows-release` approval, re-verifies the same build, creates the matching tag only if absent, stages immutable assets on a draft release, and publishes the draft last. A plain application merge without a version bump does not publish. The template repository is explicitly excluded, and generated projects remain disabled until their own repository and signer are configured.

electron-builder's GitHub provider creates `latest.yml` and installer assets for `electron-updater`. The release contains `latest.yml` channel metadata plus the versioned NSIS installer and its `.blockmap`; `latest.yml` records the release version, asset name, SHA-512 digest, and size. Keep every versioned installer asset immutable; never replace an asset under an existing version or reuse a tag. The normal order is: merge app code with a desktop changeset; review and merge the generated version PR; approve the protected `windows-release` deployment; verify the signed installer, metadata, and draft GitHub Release produced from that exact main commit. The client's anonymous reads use the public release assets; `GITHUB_TOKEN` is only for Actions.

If staging fails after a signed build is retained, manually retry the same commit from `main` by dispatching `Publish signed Windows release` with the original workflow run ID in `source_run_id`. The workflow accepts only a source run for the same repository, workflow, main branch, and exact commit SHA. It verifies the signature and metadata again, resumes only when every already-uploaded asset has the same SHA-256 digest, uploads only missing assets, and refuses a published release, mismatched draft, foreign tag, or changed asset. The staging script finds an existing draft through the release list, because get-release-by-tag does not return drafts on this repository; it keeps the release ID for every later write and refuses duplicate releases for one tag. All commit, version, and asset validation runs before the first GitHub write. A fresh build is not allowed to overwrite a partially staged release.

For electron-builder 26.15.3, the workflow maps the protected `WINDOWS_CERTIFICATE_BASE64` PFX bytes to a temporary runner file as `CSC_LINK` and maps `WINDOWS_CERTIFICATE_PASSWORD` to `CSC_KEY_PASSWORD`. These are electron-builder's Windows certificate environment variables. The runner file is never uploaded; the workflow builds with `--publish never`, checks the Authenticode signature and metadata, then uploads to GitHub itself. See the [26.15.3 electron-builder source](https://github.com/electron-userland/electron-builder/tree/electron-builder%4026.15.3/packages/app-builder-lib) and [26.15.3 Windows signing implementation](https://github.com/electron-userland/electron-builder/blob/electron-builder%4026.15.3/packages/app-builder-lib/src/codeSign/windowsCodeSign.ts).

## Pre-release checks and installed upgrade acceptance

Use GitHub Actions on Windows for signing and packaging. Do not create a tag or release as a check. A release must fail if either signing secret is missing, signature status is not `Valid`, signer does not match `win.publisherName`, tag/version differ, or metadata does not reference the signed NSIS installer. Verify the installer signature from PowerShell with `Get-AuthenticodeSignature`; the publish workflow already performs this check before uploading assets.

Before offering an app to users, prove the following on an isolated Windows x64 fixture repository that is separate from the product repository and contains no customer data:

- Install signed v1. Seed a recognizable SQLite row and setting, then close the app cleanly.
- Build and install signed v2 over v1. Make v2 available through that isolated fixture's GitHub Releases assets and metadata, using only fixture data and an explicitly authorized fixture release. Do not use the product repository or customer-facing release for this exercise.
- Launch v1, check, choose download, observe progress, choose **Later**, confirm v1 remains usable, then choose **Restart to update** in a second run.
- Confirm v2 is installed and the seeded SQLite row and setting remain. Verify the pre-migration backup is readable. Also cover offline check, interrupted download, no-update state, and update download failure; each must leave the installed app usable without a forced restart.

If no isolated fixture repository and authorized fixture release are available, do not fabricate successful end-to-end evidence. Report that the actual installed v1→v2 GitHub Release smoke is blocked on isolated fixture/release infrastructure and customer-independent signing assets. CI packaging or a mocked updater event is not equivalent to this proof.

## Template proof path (manual, owner-gated)

This repository's own releases use a separate, manually dispatched path, `.github/workflows/template-windows-release.yml`. It is scoped to `deessejs/complete-electron-template` and `main`, is off unless the repository variable `WINDOWS_TEMPLATE_RELEASE_ENABLED` is `true`, and waits for `windows-release` approval in both jobs. The generic publish workflow still excludes the template and never sets `DESKTOP_RELEASE_TEMPLATE_OPT_IN`. The overlay `scripts/apply-template-release-overlay.mjs` supplies the template's repository, publish target, and updater target only inside that run. It refuses to run unless `WINDOWS_PUBLISHER_NAME` holds the owner-supplied signer name; nothing in the repository supplies or guesses that identity.

### Version sequence for the template (no automatic version PR)

`version-desktop.yml` excludes the template repository, so Changesets never opens a version PR here. Each template release therefore needs two merges to `main` made by the owner, then one dispatch:

1. Merge a feature PR that adds a `.changeset/<name>.md` with `"desktop": patch` and a short summary.
2. On a branch from `main`, run the repository's version script (`pnpm version-packages`, which is `changeset version`). This updates `apps/desktop/package.json` and `apps/desktop/CHANGELOG.md`, and deletes the consumed changeset. `scripts/validate-release-commit.mjs` accepts only that shape: those files, `.changeset/*.md`, and `packages/*/package.json|CHANGELOG.md`, with a version strictly greater than the first parent. Merge that PR as a **merge commit** (the repository convention, `--merge`). Release base policy, enforced in `scripts/validate-release-commit.mjs`:

- **Push to `main` (the publish path):** the base is GitHub's previous branch tip from the push event (`github.event.before`). The release is judged by the whole range from that tip to the pushed commit, so every commit the push delivered is checked, whichever merge method landed it (squash, merge, or rebase). A rebase that lands app code before the version commit is refused even though its last commit looks valid. The base must be a real tip and an ancestor of the release commit; a new branch or an unrelated tip is refused.
- **Manual dispatch (the template path):** there is no push event, so only a **two-parent merge commit** is bounded, by its first parent (the base branch). A squash or rebase commit dispatched by hand is refused, because nothing bounds its range. Use the merge commit for template version PRs.
- **Retries:** a manual staging retry uses the base that the source run's build validated and retained as `windows-release-base`, so a retry is bounded by the same range as the original push.
- **Never accepted:** a maintainer-supplied cutoff, octopus merges, and root commits.
- **Ordering:** a planned visible app change (v0.1.2) must land in its own earlier push or merge. The version PR then changes only version files, so its range contains nothing else.

`scripts/test-release-flow.mjs` covers an accepted version-only merge, a first release with older tags and an unrelated draft present, and refusals for a multi-commit landing with app code, a manual squash, a non-ancestor tip, and a new-branch tip.
3. Dispatch `template-windows-release.yml` on `main` with no `source_run_id`. Approve the `windows-release` environment for the signing job and again for the staging job. The workflow builds, signs, stages a draft at the version commit, and publishes it.

Planned versions: the package is already `0.1.0` on `main`, and the validator requires a strictly greater version, so the first template release is **v0.1.1** and the second is **v0.1.2**, which carries the visible change. Tag `v0.1.0` is never used. Tags `v0.0.1`–`v0.0.8` are untouched. The v0.1.2 changeset and version commit come after the visible change PR merges.

### Update proof

`.github/workflows/template-windows-update-proof.yml` is manual and off unless `WINDOWS_UPDATE_PROOF_ENABLED` is `true`. It holds read-only scope, uses no credentials, and downloads the two published installers through public, unauthenticated GitHub APIs. It checks each asset's size and SHA-256 digest against what GitHub reports, verifies both Authenticode signatures against the signer name, and runs `scripts/windows-update-proof.mjs` (Node, with the shared logic in `scripts/windows/update-proof-lib.mjs` and the native UI Automation and registry helper in `scripts/windows/ui-automation.ps1`). The harness:

- Installs v1 silently into a clean directory, then identifies the install from a new current-user uninstall registration that matches the canonical product name and version, resolves its folder from the trusted registration sources (which must all agree with the per-user Programs folder for the package name), then checks the executable's Authenticode signature against the publisher and its `ProductVersion`. Any missing, ambiguous, or inconsistent source fails the run.
- Drives the app only through Windows UI Automation, called from `scripts/windows/ui-automation.ps1` (PowerShell on the runner, no third-party package). The app starts with no extra switches: no remote-debugging flag and no listener. The proof therefore does not depend on a debugging switch in the shipped build.
- Locates the database by diffing the app-data folder across the first launch. Exactly one new `*/data/database.sqlite` must appear. The app's name is not assumed: Electron derives `userData` from the package name (`apps/desktop/package.json` `name` is `desktop`, with no `productName`), so the path is discovered, not computed.
- Seeds a distinct row while no app process runs.
- Uses the app's own "Download" and "Restart to update" controls so the app's own updater applies v2.
- Waits for the installer to finish, the installed executable to report v2, and the app to be relaunched by its own updater. Nothing is killed to make that happen; a missing relaunch times out and fails.
- Verifies v2 again (registry, signature, version), waits for the visible v2 text (the page appears only after v2's migrations), confirms the same single database file, confirms the pre-migration backup `database.sqlite.pre-migration-<version>.backup` written by v2 passes integrity and contains the recorded row, and confirms the same row survives.
- Closes the app in order: a close request to its process tree (`taskkill /T`, no `/F`), then waits for exit.

Failures capture diagnostics before anything is forcibly stopped, and the forced stop is recorded in the evidence. Diagnostics hold process and window titles, registry and install file names, file names under the app-data folder, a read-only database summary (integrity, journal mode, table row counts, recorded-row presence), and app logs with redaction and a size cap. They never include the database file, credentials, or row contents.

Unverified assumptions, checked only by a real run: the renderer's "Settings" text is exposed to UI Automation; Chromium builds its accessibility tree for the UI Automation client (the harness retries until its timeout); `click_input` works on the hosted runner's interactive desktop; the updater's installer process name equals the installer file name without `.exe`.

### Installer preview smoke (disposable, every preview run)

The `installer` job in `.github/workflows/release-desktop.yml` builds the unsigned NSIS preview and then runs `scripts/windows-installer-smoke.mjs`. It requires a clean runner and installs that artifact silently with `/S` only (no requested directory). The identity is derived from the effective configuration: `productName` from `apps/desktop/electron-builder.json` and `name` and `version` from `apps/desktop/package.json`. The install is identified from a registration that did not exist before the install, in the current-user view, whose `DisplayName` is exactly the product name or the product name plus a space and the version, and whose `DisplayVersion` is the version. Observed on the hosted runner: the registration was `Complete Electron Template 0.1.0`, with `InstallLocation` null, and its `DisplayIcon` and `UninstallString` pointed into `Programs\desktop\` (the package name, not `productName`). The expected folder is therefore `%LOCALAPPDATA%\Programs\<package name>`, which the Windows shell folder reports. Every trusted location must agree with that folder. The folder must hold exactly one application executable whose `ProductVersion` matches the version numerically (Windows reports `0.1.0` as `0.1.0.0`). Any missing, ambiguous, or inconsistent evidence fails the job, and the job log lists only the new uninstall entries. The app's `userData` is under the Roaming shell folder (`%APPDATA%` as the shell reports it, not the `APPDATA` variable), so the smoke reads that folder and does not redirect it; the runner is disposable. It requires UI Automation to see a control named "Settings", writes a sentinel row while no app runs, closes and relaunches the app, and requires the same single database and the sentinel row. The app is closed through UI Automation (its Close control when exposed, otherwise Alt+F4 on the focused app window); a close request sent to the process was observed not to close the window. Any missing control, database, or row fails the job. The signature is recorded as not checked. This is a rehearsal only; it proves neither signing nor an update between versions.

### Open decisions (not implemented here)

- **Remote debugging in shipped builds (product decision, not changed here).** The update proof no longer uses Chromium's `--remote-debugging-port`; it drives the app through UI Automation. The shipped app still accepts that switch from the command line, because `scripts/ci-desktop-smoke.mjs` uses it and nothing in the app disables it. Any local user of an installed build can start it with the switch and attach to the port. Disabling it cannot be done from inside the app after startup, because Chromium reads switches before JavaScript runs. A real guard needs a launch-time decision, for example a build-time setting that removes the switch from production builds while smoke tests use an identified test build. That is for the owner to decide.
- **Hosted-runner UI automation is unproven.** The driver depends on the runner's interactive desktop, Chromium exposing its page through UI Automation, and the "Settings", "Download", and "Restart to update" names being exposed as written above. None of this has run. If the driver cannot reach the window, the proof fails with a timeout and the diagnostics show the top-level windows that were visible. The fallback is a narrow, owner-approved launch-time test hook, not a weaker check.
- **Interactive NSIS update.** The app calls `quitAndInstall(false, true)`, which runs the installer with its UI. The one-click installer normally needs no input, but the proof cannot confirm a visible installer on a hosted runner. It fails on timeout rather than hanging silently. Keep the production UX unchanged unless the owner decides otherwise.
- **Follow-up coverage.** Later, offline, and interrupted-download paths are not proven yet.

## References

- [electron-builder auto-update](https://www.electron.build/auto-update)
- [electron-builder GitHub publishing](https://www.electron.build/publish#github)
- [electron-builder code signing](https://www.electron.build/code-signing)
- [electron-builder 26.15.3 source](https://github.com/electron-userland/electron-builder/tree/electron-builder%4026.15.3/packages/app-builder-lib)
- [electron-updater 6.6.2 source](https://github.com/electron-userland/electron-builder/tree/electron-updater%406.6.2/packages/electron-updater)
- [electron-updater API](https://www.electron.build/auto-update#programmatic-usage)
- [GitHub Actions environments and deployment protection](https://docs.github.com/en/actions/deployment/targeting-different-environments/using-environments-for-deployment)
- [GitHub Actions token permissions](https://docs.github.com/en/actions/security-for-github-actions/security-guides/automatic-token-authentication)
- [GitHub release assets](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)
- [Electron app data path](https://www.electronjs.org/docs/latest/api/app#appgetpathname)
- [Electron IPC security](https://www.electronjs.org/docs/latest/tutorial/ipc)
- [SQLite online backup](https://www.sqlite.org/backup.html)

# Complete Electron Template

![Complete Electron Template installed on Windows x64, showing its default Projects screen with the sidebar, a Test Ping button and a Create User form](assets/screenshots/windows-app-default-screen.png)

_The installed Windows x64 build's default screen on a fresh profile, captured from the unsigned NSIS installer built by CI._

Generate and launch the desktop app with Node 22.16 or newer, pnpm 9.15.0 and the published DeesseJS CLI available on your PATH. The public template requires network access during initialization.

```sh
deessejs template init complete-electron-template
cd complete-electron-template
pnpm run dev
```

The CLI installs the workspace dependencies. For a direct Git checkout, run `pnpm install --frozen-lockfile` once before `pnpm run dev`. Open Settings → Appearance, select a theme, then quit and reopen to see the saved choice.

## Application structure

The React renderer uses TanStack Router and a typed oRPC client. The sandboxed preload forwards the renderer's MessagePort and exposes three window controls. The main process checks the sending frame and owns SQLite, migrations and persistent settings. The development server listens on loopback. Packaged builds load the bundled HTML with hash-based routing.

## Adapting a generated project

Set the application name and version in `apps/desktop/package.json` and choose a unique `appId` and `productName` in `apps/desktop/electron-builder.json` before distributing your application. The generator copies the starter identity. Customize the sidebar and title-bar labels in `apps/web/src/components` and the example routes in `apps/web/src/routes`. The starter runs without cloud credentials or remote services.

## Packaging

The Windows x64 preview workflow builds an NSIS installer and stores it as a GitHub Actions artifact. Confirm the workflow result for the revision you use. macOS and Linux distribution remain experimental. Application publishers own signing credentials. After generation, use [the GitHub Releases auto-update skill](.agents/skills/github-releases-auto-update/SKILL.md) to configure a public app repository, protected Windows signing, and deliberate signed releases. A desktop changeset merged to `main` creates one human-merged Changesets version PR; merging its version bump starts the protected signed Windows release flow. The template and unconfigured generated projects keep publishing and installed updates disabled.

## Workspace commands

| Command | Purpose |
|---|---|
| `pnpm run dev` | Start the desktop shell, preload and renderer |
| `pnpm build:desktop` | Build the desktop app |
| `pnpm --filter desktop release` | Build a Windows installer on Windows |
| `pnpm --filter @electron-template/db db:generate` | Generate migrations after changing the schema |
| `pnpm ui:add` | Add a shadcn component |

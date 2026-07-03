# electron-ota in an Nx monorepo

Illustrative layout for teams running the desktop app inside an Nx workspace
(no Nx dependency here — the point is where the electron-ota pieces live).

```
workspace/
├── nx.json
├── apps/
│   ├── desktop/                       # the Electron shell (main + preload)
│   │   ├── electron-ota.config.json   # ← lives WITH the shell, not the repo root
│   │   ├── .electron-ota/keys/        #   (gitignored signing key)
│   │   ├── project.json               #   targets below
│   │   └── src/main.ts
│   └── desktop-renderer/              # the UI — the thing OTA actually ships
│       └── src/…
└── dist/apps/desktop-renderer/        # nx build desktop-renderer → output
```

## The two rules that matter in a monorepo

1. **`electron-ota.config.json` belongs to the shell app**, because
   `runtimeVersion` is a property of the shell (its Electron version, preload
   contract, native modules) — not of the workspace. Renderer builds from
   anywhere in the monorepo publish _against_ that shell's runtime:

   ```jsonc
   // apps/desktop/electron-ota.config.json
   {
     "project": "acme-desktop",
     "runtimeVersion": "runtime-7",
     "renderer": { "dir": "../../dist/apps/desktop-renderer", "entrypoint": "index.html" },
     "publicUrl": "https://updates.acme.dev/acme-desktop",
     "static": { "out": "../../dist/updates-site" },
   }
   ```

2. **Publishing is an Nx target on the shell app**, dependent on the renderer
   build, so `nx publish-ota desktop` always ships exactly what was built:

   ```jsonc
   // apps/desktop/project.json
   {
     "targets": {
       "publish-ota": {
         "command": "electron-ota update --channel production",
         "options": { "cwd": "apps/desktop" },
         "dependsOn": [{ "projects": ["desktop-renderer"], "target": "build" }],
       },
     },
   }
   ```

## Runtime bumps in a monorepo

When `apps/desktop` changes (Electron upgrade, new IPC, native module):

1. Bump `runtimeVersion` in `apps/desktop/electron-ota.config.json`.
2. Ship the binary through your existing packaging pipeline and register it:
   `electron-ota release-binary --version X --runtime runtime-N …`
3. The CLI warns automatically if `apps/desktop`'s Electron version moved
   since the last publish while `runtimeVersion` did not.

Renderer-only PRs keep publishing OTAs against the current runtime with no
shell rebuild at all — which is the whole point.

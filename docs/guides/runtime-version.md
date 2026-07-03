# The runtimeVersion guide

**This is the one concept that keeps renderer OTA safe. If you internalize a
single page of these docs, make it this one.**

## What it is

`runtimeVersion` is an opaque string — `runtime-1`, `runtime-7`,
`2024-team-chat-v3`, anything — that names the **contract between your
Electron shell and your renderer**. The shell side of that contract is
everything a renderer OTA _cannot_ change:

- the Electron version (Chromium/Node APIs available to the renderer)
- your **preload script** — every function on the context bridge
- every **IPC channel** the main process answers, and its message shapes
- **native modules** and their APIs
- any main-process behavior the renderer depends on

A renderer OTA is only safe when the renderer was built against the same
contract the installed shell provides. That is the entire compatibility model:
manifests declare `runtimeCompatibility.runtimeVersions: ["runtime-7"]`, and
the SDK refuses — by exact string match, checked at check time AND again
before staging — anything that doesn't include the installed shell's runtime.

## The two rules

**Bump `runtimeVersion` and ship a FULL BINARY update when you change:**
main-process code the renderer observes, the preload bridge (add/remove/change
any exposed function), IPC channels or payload shapes, native modules, the
Electron version, or app packaging/signing.

**Keep `runtimeVersion` and ship a renderer OTA when you change:** React/Vue/
Svelte components, CSS, assets, routes, copy, frontend logic that uses only
the _existing_ bridge — bundled, minified, code-split, or obfuscated, all the
same to the OTA system (it never parses your output).

The boundary is **not** "is this file in the renderer folder?" A renderer
change that _calls a bridge function that doesn't exist yet in shipped shells_
is a shell-contract change. Which leads to:

## The failure mode this exists to prevent

> Team adds `window.bridge.exportPdf()` to the preload, uses it in the
> renderer, and ships a renderer OTA without bumping the runtime. New installs
> work (their shell has the function). The 40,000 existing installs receive
> the OTA, and every click on Export throws `undefined is not a function`.

Nothing in the pipeline can catch this mechanically — the bundle is opaque
bytes and the signature is valid. The health check may not even catch it
(the app boots fine; only Export is broken). **The runtime version is the
fix**: had it been bumped to `runtime-8`, existing `runtime-7` installs would
have rejected the OTA and surfaced `binary-update-required` instead.

The CLI helps with the strongest proxy signal it has: if your project's
**Electron version changed since the last publish but `runtimeVersion`
didn't**, `electron-ota update` prints a loud warning. It is a warning, not a
gate — only you know whether the preload contract changed.

## Practical workflow

1. Put `runtimeVersion` in `electron-ota.config.json`, owned by whoever owns
   the shell (in a monorepo: the shell app's directory — see the
   [nx example](../../examples/nx-monorepo/README.md)).
2. Treat preload/IPC changes in code review as **runtime-bump changes** —
   the review question is "could last month's shell run this renderer?"
3. On a bump: build binary → `electron-ota release-binary --runtime runtime-N`
   → future `electron-ota update --runtime runtime-N`. Old installs keep
   receiving `runtime-N-1` OTAs only if you keep publishing them (you usually
   don't need to; they'll see `binary-update-required` and upgrade).
4. Additive bridge changes _can_ stay backward-compatible (new function, old
   renderer doesn't call it) — then a renderer built for the OLD runtime still
   runs on the NEW shell, and you may publish with
   `--runtime runtime-7,runtime-8` to cover both. Do this deliberately, not
   by default.

## Why exact match, not semver

"Compatible" here is a promise about IPC and bridge shape that no tool can
verify from version numbers. Semver ranges over runtime versions would invite
`>=runtime-7` thinking — a guess with a fleet-wide blast radius. An exact set
(`["runtime-7", "runtime-8"]`) forces every compatibility claim to be an
explicit, reviewable decision. (App versions DO use semver ranges via
`requiredAppVersionRange` — app versions are real semver.)

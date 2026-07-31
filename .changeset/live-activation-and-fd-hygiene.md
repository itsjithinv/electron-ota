---
'@electron-ota/electron': minor
---

Add `activateNow()` for restart-free activation, plus file-descriptor and GC hardening.

**`activateNow()`** activates the staged update inside the running process. Call
`activateOnNextLaunch()` first, then `activateNow()`, then load the returned
`url` (protocol mode) or `bundlePath` (when the app loads the bundle itself).
Recreating the window is preferred over reloading it — a fresh renderer process
releases the outgoing bundle's file descriptors.

It persists the incremented boot counter *before* returning, so a crash before
`markHealthy()` is counted exactly as on the restart path (retry, then rollback
and blacklist at `maxBootAttempts`). If the pending update has already exhausted
its attempts, `activateNow()` rolls it back instead of crash-looping in-session.

Critically, it re-seats the internal boot snapshot. Previously that snapshot was
captured once in `start()`, so anything that swapped bundles in-session left
`markHealthy()` comparing the new pending id against the stale booted id — it
would refuse to promote, and the next launch would roll back a perfectly healthy
update.

**`bundleUrlPredicate`** option decides which webContents URLs count for
probation health and crash signals. It defaults to the previous
`<protocolScheme>://<protocolHost>` matching, and exists for apps that load the
staged bundle themselves — e.g. `loadFile()` on the staged directory to keep a
`file://` origin so existing `localStorage`/`IndexedDB` survive. Without it, no
URL matches such an app and crash detection silently stops working.

**File-descriptor hygiene.** The bundle protocol handler now reads files at or
below `maxInMemoryBytes` (default 8 MiB) fully into memory instead of streaming
them, and ties the descriptor of larger files to the request's abort signal.
Chromium could otherwise hold a streamed body open long after the request
(media elements, service-worker caches, aborted fetches), and on Windows an open
handle makes the bundle directory undeletable (`EBUSY`/`EPERM`) — which broke GC
after a rollback or a live swap.

**GC no longer loses track of served bundles.** Every update served during the
process stays protected from garbage collection, not just the currently booted
one, so a live swap cannot delete a directory whose descriptors are still open.
Bundle deletions now retry `EACCES` (which `fs.rm`'s own `maxRetries` does not
cover) and log when they give up, instead of a leaking store silently looking
like a working one.

**Watchdog listener leak fixed.** Arming the probation watchdog no longer stacks
duplicate `web-contents-created` listeners; the previous one is removed first, so
a stale closure cannot settle probation for an update that is no longer booted.

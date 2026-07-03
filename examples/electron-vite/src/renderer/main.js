// The renderer's only OTA responsibilities: render, then declare itself
// healthy. Everything else happens in the main process.
const BUILD_LABEL = import.meta.env.VITE_BUILD_LABEL ?? 'v1';

if (import.meta.env.VITE_BREAK) {
  // Built with `VITE_BREAK=1` — simulates a broken release for the rollback
  // demo: renders, then throws before ever calling markHealthy().
  document.getElementById('build-label').textContent = `${BUILD_LABEL} (broken)`;
  throw new Error('deliberately broken build — markHealthy() will never run');
}

document.getElementById('build-label').textContent = BUILD_LABEL;
document.title = `electron-ota example — ${BUILD_LABEL}`;

const versions = await window.electronOta.getVersions();
document.getElementById('active').textContent = versions.activeUpdateId ?? 'embedded bundle';

// Call markHealthy() after the app's first meaningful successful render —
// this is what promotes a pending update after a restart.
await window.electronOta.markHealthy();
document.getElementById('health').innerHTML = '<span class="ok">✓ healthy</span>';

window.electronOta.onUpdateStaged((update) => {
  document.getElementById('staged').textContent =
    `Update ${update.updateId} (${update.rendererVersion}) staged — restart to apply.`;
});

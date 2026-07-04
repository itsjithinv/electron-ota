import fs from 'node:fs/promises';
import path from 'node:path';

import {
  sha256Hex,
  signManifest,
  type SigningKeyPair,
  type SignatureEnvelope,
  type UpdateManifest,
} from '@electron-ota/core';
import yazl from 'yazl';

export type RendererBehavior = 'healthy' | 'no-health' | 'obfuscated-healthy' | 'obfuscated-broken';

/**
 * Generates renderer fixtures. "Healthy" bundles call markHealthy() through
 * the preload bridge and stamp their label into the document title so tests
 * can see which bundle actually rendered. Multi-file variants exercise
 * external scripts + css through the app:// handler; obfuscated variants are
 * single-file with inline minified JS (opaque bytes to the OTA system).
 */
export function rendererFiles(label: string, behavior: RendererBehavior): Record<string, string> {
  if (behavior === 'obfuscated-healthy') {
    const js =
      `var _0xa=['${label}','title','electronOta'];(function(){document[_0xa[1]]=_0xa[0]+'-loading';` +
      `window[_0xa[2]].markHealthy().then(function(){document[_0xa[1]]=_0xa[0]+'-healthy';});})();`;
    return {
      'index.html': `<!doctype html><html><head></head><body><script>${js}</script></body></html>`,
    };
  }
  if (behavior === 'obfuscated-broken') {
    const js = `(function(){document.title='${label}-broken';throw new Error('_0xdead');})();`;
    return {
      'index.html': `<!doctype html><html><head></head><body><script>${js}</script></body></html>`,
    };
  }
  const healthy = behavior === 'healthy';
  return {
    'index.html':
      `<!doctype html><html><head><link rel="stylesheet" href="./assets/style.css"></head>` +
      `<body><div id="label">${label}</div><script src="./assets/app.js"></script></body></html>`,
    'assets/style.css': 'body { background: #fff; }',
    'assets/app.js': healthy
      ? `document.title='${label}-loading';window.electronOta.markHealthy().then(()=>{document.title='${label}-healthy';});`
      : `document.title='${label}-unhealthy';/* never calls markHealthy */`,
  };
}

export function zipFiles(files: Record<string, string>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const [name, content] of Object.entries(files)) {
      zip.addBuffer(Buffer.from(content, 'utf8'), name, { mtime: new Date(0), mode: 0o100644 });
    }
    zip.end();
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (c) => chunks.push(c as Buffer));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
  });
}

export interface PublishedUpdate {
  manifest: UpdateManifest;
  signature: SignatureEnvelope;
  zip: Buffer;
  checkResponse: { type: 'update'; manifest: UpdateManifest; signature: SignatureEnvelope };
}

export interface PublishOptions {
  updateId: string;
  label: string;
  behavior: RendererBehavior;
  channel: string;
  runtimeVersions: string[];
  serverUrl: string;
  keys: SigningKeyPair;
  keyIdOverride?: string;
  appVersionRange?: string;
  platforms?: UpdateManifest['platforms'];
  arches?: UpdateManifest['arches'];
  rendererVersion?: string;
  projectId?: string;
  sequence?: number;
}

// Strictly increasing across the test process so consecutive publishes always
// supersede each other (devices reject lower sequences as downgrades).
let sequenceCounter = Date.now();
export function nextSequence(): number {
  return ++sequenceCounter;
}

export async function publishUpdate(options: PublishOptions): Promise<PublishedUpdate> {
  const zip = await zipFiles(rendererFiles(options.label, options.behavior));
  const manifest: UpdateManifest = {
    protocolVersion: 1,
    updateId: options.updateId,
    projectId: options.projectId ?? 'acme',
    sequence: options.sequence ?? nextSequence(),
    rendererVersion: options.rendererVersion ?? `1.0.0-${options.label}`,
    runtimeCompatibility: {
      runtimeVersions: options.runtimeVersions as [string, ...string[]],
      ...(options.appVersionRange !== undefined && { appVersionRange: options.appVersionRange }),
    },
    channel: options.channel,
    ...(options.platforms !== undefined && { platforms: options.platforms }),
    ...(options.arches !== undefined && { arches: options.arches }),
    entrypoint: 'index.html',
    bundle: {
      url: `${options.serverUrl}/u/${options.updateId}/bundle.zip`,
      sha256: sha256Hex(zip),
      size: zip.length,
    },
    createdAt: new Date().toISOString(),
  };
  const signature = signManifest(manifest, {
    keyId: options.keyIdOverride ?? options.keys.keyId,
    privateKey: options.keys.privateKey,
  });
  return { manifest, signature, zip, checkResponse: { type: 'update', manifest, signature } };
}

/** Writes an embedded (factory) renderer bundle to disk. */
export async function writeEmbeddedBundle(dir: string, label = 'embedded'): Promise<string> {
  const files = rendererFiles(label, 'healthy');
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  return dir;
}

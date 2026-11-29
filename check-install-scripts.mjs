#!/usr/bin/env node
/**
 * Fails when a lockfile contains a package that runs an install script and is
 * not in the reviewed baseline below.
 *
 * Install scripts execute during `npm ci`, before any test runs, and no
 * advisory covers them at the time they run. Treat a new one as a review
 * event: confirm the package, then add it here.
 */
import { readFileSync } from 'node:fs';

const BASELINE = {
  'package-lock.json': ['esbuild', 'fsevents'],
  'workers/media-proxy/package-lock.json': ['esbuild', 'fsevents', 'workerd'],
};

const githubActions = Boolean(process.env.GITHUB_ACTIONS);
let failed = false;

const fail = message => {
  console.error(githubActions ? `::error::${message}` : message);
  failed = true;
};

// "node_modules/@scope/pkg" and nested copies both reduce to the package name.
const packageName = lockPath => {
  const marker = 'node_modules/';
  const index = lockPath.lastIndexOf(marker);
  return index === -1 ? lockPath : lockPath.slice(index + marker.length);
};

for (const [lockfile, reviewed] of Object.entries(BASELINE)) {
  let packages;
  try {
    packages = JSON.parse(readFileSync(lockfile, 'utf8')).packages ?? {};
  } catch (error) {
    fail(`${lockfile}: could not read lockfile (${error.message})`);
    continue;
  }

  const observed = new Map();
  for (const [lockPath, meta] of Object.entries(packages)) {
    if (meta?.hasInstallScript === true) {
      observed.set(packageName(lockPath), meta.version ?? 'unknown');
    }
  }

  const unexpected = [...observed].filter(([name]) => !reviewed.includes(name));
  for (const [name, version] of unexpected) {
    fail(
      `${lockfile}: ${name}@${version} runs an install script and is not in the reviewed baseline`
    );
  }

  const missing = reviewed.filter(name => !observed.has(name));
  if (missing.length > 0) {
    console.log(`note: ${lockfile}: baseline entries no longer present: ${missing.join(', ')}`);
  }

  if (unexpected.length === 0) {
    const names = [...observed.keys()].sort().join(', ') || 'none';
    console.log(`ok: ${lockfile}: ${observed.size} package(s) with install scripts (${names})`);
  }
}

if (failed) {
  console.error('Review the package(s) above, then update BASELINE in check-install-scripts.mjs.');
}
process.exit(failed ? 1 : 0);

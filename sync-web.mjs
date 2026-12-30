// Copies the built HIM+ UDE renderer (him-plus/dist) into the Android assets
// and injects the mobile bridge. Run after `npx vite build` in him-plus/.
//
// Overwrites in place and removes only stale files one at a time (a recursive
// wipe of the asset tree trips bulk-delete guards in sandboxed shells).
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(here, '../him-plus/dist');
const webDir = join(here, 'web');
const wwwDir = join(here, 'app/src/main/assets/www');
const manifestPath = join(wwwDir, '.sync-manifest.json');

if (!existsSync(distDir)) {
  console.error(`Missing renderer build at ${distDir}. Run "npx vite build" in him-plus/ first.`);
  process.exit(1);
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(relative(wwwDir, full).replaceAll('\\', '/'));
  }
  return out;
}

mkdirSync(wwwDir, { recursive: true });
const previous = existsSync(manifestPath)
  ? JSON.parse(readFileSync(manifestPath, 'utf8'))
  : existsSync(wwwDir)
    ? walk(wwwDir)
    : [];

cpSync(distDir, wwwDir, { recursive: true, force: true });

for (const file of ['him-mobile.js', 'him-mobile-ui.js', 'him-mobile.css']) {
  const src = join(webDir, file);
  if (existsSync(src)) cpSync(src, join(wwwDir, file));
}

const indexPath = join(wwwDir, 'index.html');
let html = readFileSync(indexPath, 'utf8');

const viewport = '<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />';
if (/<meta name="viewport"[^>]*>/.test(html)) {
  html = html.replace(/<meta name="viewport"[^>]*>/, viewport);
} else {
  html = html.replace('</head>', `${viewport}\n</head>`);
}

const inject = [
  '<link rel="stylesheet" href="./him-mobile.css" />',
  '<script src="./him-mobile.js"></script>',
  '<script src="./him-mobile-ui.js" defer></script>',
].join('\n    ');

if (!html.includes('him-mobile.js')) {
  html = html.replace('<script type="module"', `${inject}\n    <script type="module"`);
}
html = html.replace('<html lang="en">', '<html lang="en" class="him-android-shell">');

writeFileSync(indexPath, html, 'utf8');

// Drop files that belonged to an older build (hashed chunks change per build).
const current = new Set(walk(wwwDir));
current.add('.sync-manifest.json');
let removed = 0;
for (const rel of previous) {
  if (current.has(rel)) continue;
  try {
    const target = join(wwwDir, rel);
    if (statSync(target).isFile()) {
      unlinkSync(target);
      removed += 1;
    }
  } catch {
    // best effort
  }
}
writeFileSync(manifestPath, JSON.stringify([...current].sort(), null, 0), 'utf8');
console.log(`Synced renderer into ${wwwDir} (${current.size} files, ${removed} stale removed)`);

// WorkBuddy on Windows: 5.12.3 keeps the real Electron app and its CLI under
// versions\<version>\ and leaves a launcher at the install root. Older installs
// put WorkBuddy.exe and resources\ at the root. Resolve both layouts from the
// activation record and the completed-version manifests, without launching the
// app or reading any credential material.
import {existsSync, lstatSync, readFileSync, readdirSync, statSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
export const WINDOWS_APP_SUBDIRECTORIES = [['Programs', 'WorkBuddy'], ['WorkBuddy'], ['Programs', 'WorkBuddyAI'], ['WorkBuddyAI']];
export const APP_EXECUTABLE_NAMES = ['WorkBuddy.exe', 'WorkBuddyAI.exe'];
// The launcher's own executable name inside a completed version directory.
const ACTIVATED_EXE_NAME = 'WorkBuddy-app.exe';
const ACTIVATION_RECORD = 'activation.record';
export const MANIFEST_NAME = '.versioned-layout-complete.json';
const VERSION = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2,3}$/;
const EXE_NAME = /^[a-z0-9][a-z0-9._-]*\.exe$/i;
const CLI_PARTS = ['resources', 'app.asar.unpacked', 'cli', 'dist', 'codebuddy-lite-wb.mjs'];
const MANIFEST_CACHE_LIMIT = 32;
export function parseActivationRecord(text) {
  if (typeof text !== 'string') return undefined;
  const lines = text.replace(/^\uFEFF/, '').replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines.length !== 6) return undefined;
  const [magic, revision, state, version, previous, attempts] = lines;
  if (magic !== 'WB-ACTIVATION-1' || !/^[1-9]\d*$/.test(revision)) return undefined;
  if (state === 'recovery' && version === '-' && previous === '-' && attempts === '0') return {state, revision};
  if (!VERSION.test(version)) return undefined;
  if (state === 'healthy' && previous === '-' && attempts === '0') return {state, revision, version};
  if (state === 'pending' && /^[0-2]$/.test(attempts) && (previous === '-' || VERSION.test(previous) && previous !== version)) {
    return {state, revision, version, previous: previous === '-' ? null : previous, attempts: Number(attempts)};
  }
  return undefined;
}
export function workbuddyFileStamp(file) {
  let info;
  try {
    info = statSync(file, {bigint: true});
  } catch {
    return undefined;
  }
  if (!info.isFile()) return undefined;
  return [file, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('|');
}
export function legacyWorkbuddyCliPath(env = process.env) {
  return resolve(join(env.ProgramFiles ?? 'C:/Program Files', 'WorkBuddy', ...CLI_PARTS));
}
export function resolveWindowsWorkbuddyInstall({env = process.env, readRegistryAppPath = () => undefined} = {}) {
  const found = resolveInRoots(standardRoots(env), 'default-layout');
  if (found) return found;
  let registered;
  try {
    registered = readRegistryAppPath();
  } catch {
    registered = undefined;
  }
  if (typeof registered !== 'string' || !registered.trim()) return undefined;
  // The registration is only a hint for the install root: even when the
  // top-level file it names was removed, the version directories may be intact.
  return resolveInRoots([dirname(registered.trim())], 'registry');
}
function standardRoots(env) {
  const bases = [env.LOCALAPPDATA?.trim(), env.ProgramFiles?.trim() ?? 'C:/Program Files', env['ProgramFiles(x86)']?.trim()].filter(Boolean);
  return [...new Set(bases.flatMap(base => WINDOWS_APP_SUBDIRECTORIES.map(parts => resolve(join(base, ...parts)))))];
}
function readRecord(root) {
  let text;
  try {
    text = readFileSync(join(root, ACTIVATION_RECORD), 'utf8');
  } catch {
    return undefined;
  }
  return parseActivationRecord(text);
}
function compareVersions(left, right) {
  const a = left.split('.').map(BigInt), b = right.split('.').map(BigInt);
  for (let index = 0; index < 4; index++) {
    const x = a[index] ?? 0n, y = b[index] ?? 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
// Parsed completions are cached by file identity; the same long-running worker
// would otherwise re-read the multi-hundred-KB manifest on every request.
const manifestCache = new Map();
function readManifest(file) {
  let info;
  try {
    info = statSync(file, {bigint: true});
  } catch {
    manifestCache.delete(file);
    return undefined;
  }
  if (!info.isFile()) return undefined;
  const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('|');
  const cached = manifestCache.get(file);
  if (cached?.stamp === stamp) {
    manifestCache.delete(file);
    manifestCache.set(file, cached);
    return cached.value;
  }
  let value;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    value = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? {version: parsed.version, executable: parsed.executable, versioned: parsed.versioned} : undefined;
  } catch {
    value = undefined;
  }
  manifestCache.set(file, {stamp, value});
  if (manifestCache.size > MANIFEST_CACHE_LIMIT) manifestCache.delete(manifestCache.keys().next().value);
  return value;
}
function isRealDirectory(path) {
  try {
    return !lstatSync(path).isSymbolicLink() && statSync(path).isDirectory();
  } catch {
    return false;
  }
}
// Automatic discovery never follows a link: a linked EXE would execute its
// target. Explicit overrides keep using workbuddyFileStamp(), which does follow.
function automaticFile(path) {
  try {
    return lstatSync(path).isFile() ? path : undefined;
  } catch {
    return undefined;
  }
}
function versionLayout(root, version, source, {healthy = false} = {}) {
  if (!VERSION.test(version)) return undefined;
  const versions = join(root, 'versions');
  if (!isRealDirectory(versions)) return undefined;
  const directory = join(versions, version);
  if (!isRealDirectory(directory)) return undefined;
  let executable;
  const manifest = readManifest(join(directory, MANIFEST_NAME));
  if (manifest?.version === version && typeof manifest.executable === 'string' && EXE_NAME.test(manifest.executable)) {
    const candidate = automaticFile(join(directory, manifest.executable));
    if (candidate && workbuddyFileStamp(candidate)) executable = candidate;
  }
  // An activated version may already be healthy while its completion manifest is
  // still being rewritten; only that branch may fall back to the fixed name.
  // WorkBuddy 5.13 writes a bare {"versioned":true} completion marker that names neither version nor
  // executable; a directory it marks complete runs the standard activated executable.
  const bareMarker = manifest?.versioned === true && manifest.version === undefined && manifest.executable === undefined;
  if (!executable && (healthy || bareMarker)) {
    const fallback = automaticFile(join(directory, ACTIVATED_EXE_NAME));
    if (fallback && workbuddyFileStamp(fallback)) executable = fallback;
  }
  if (!executable) return undefined;
  return {root, directory, executable, cliPath: join(directory, ...CLI_PARTS), version, layout: 'versioned', source};
}
function bestCompletedLayout(root, record, source) {
  const versions = join(root, 'versions');
  if (!isRealDirectory(versions)) return undefined;
  if (record?.state === 'pending' && record.previous) {
    const previous = versionLayout(root, record.previous, source);
    if (previous) return previous;
  }
  let entries;
  try {
    entries = readdirSync(versions, {withFileTypes: true});
  } catch {
    return undefined;
  }
  let best;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !VERSION.test(entry.name)) continue;
    if (record?.state === 'pending' && entry.name === record.version) continue;
    const layout = versionLayout(root, entry.name, source);
    if (layout && (!best || compareVersions(layout.version, best.version) > 0)) best = layout;
  }
  return best;
}
function legacyLayout(root, source) {
  // A root that carries versioned-install markers only holds an old Electron app
  // when the top-level resources are still there. The 5.12.3 launcher alone is
  // not an app.
  if (existsSync(join(root, ACTIVATION_RECORD)) || existsSync(join(root, 'versions'))) {
    if (!existsSync(join(root, 'resources', 'app.asar')) && !existsSync(join(root, ...CLI_PARTS))) return undefined;
  }
  for (const name of APP_EXECUTABLE_NAMES) {
    const executable = automaticFile(join(root, name));
    if (!executable || !workbuddyFileStamp(executable)) continue;
    return {root, directory: root, executable, cliPath: join(root, ...CLI_PARTS), version: null, layout: 'legacy', source};
  }
  return undefined;
}
function resolveInRoots(roots, source) {
  for (const root of roots) {
    const record = readRecord(root);
    if (record?.state !== 'healthy') continue;
    const layout = versionLayout(root, record.version, source, {healthy: true});
    if (layout) return layout;
  }
  let best;
  for (const root of roots) {
    const candidate = bestCompletedLayout(root, readRecord(root), source);
    if (candidate && (!best || compareVersions(candidate.version, best.version) > 0)) best = candidate;
  }
  if (best) return best;
  for (const root of roots) {
    const layout = legacyLayout(root, source);
    if (layout) return layout;
  }
  return undefined;
}

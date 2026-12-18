import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {config} from '../src/config.mjs';

const OLD = 'AppData/Local/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info';
const NEW = '.workbuddy/auth/workbuddy-desktop.info';

function home(files) {
  const root = mkdtempSync(join(tmpdir(), 'wb-auth-'));
  for (const rel of files) {
    const file = join(root, rel);
    mkdirSync(join(file, '..'), {recursive: true});
    writeFileSync(file, 'x');
  }
  return root;
}

function env(root, extra = {}) {
  return {USERPROFILE: root, LOCALAPPDATA: join(root, 'AppData/Local'), APPDATA: join(root, 'AppData/Roaming'), ...extra};
}

test('WorkBuddy 5.13 login in ~/.workbuddy/auth wins over the stale CodeBuddyExtension copy', () => {
  const root = home([OLD, NEW]);
  try {
    const c = config(env(root));
    assert.equal(c.authFile, join(root, NEW));
    assert.equal(c.authFiles[0], join(root, NEW));
    assert.ok(c.authFiles.includes(join(root, OLD)));
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('older installs without ~/.workbuddy/auth still use the CodeBuddyExtension login', () => {
  const root = home([OLD]);
  try {
    assert.equal(config(env(root)).authFile, join(root, OLD));
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test('WORKBUDDY_AUTH_FILE still overrides every candidate', () => {
  const root = home([OLD, NEW]);
  try {
    const forced = join(root, 'elsewhere.info');
    const c = config(env(root, {WORKBUDDY_AUTH_FILE: forced}));
    assert.equal(c.authFile, forced);
    assert.deepEqual(c.authFiles, [forced]);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

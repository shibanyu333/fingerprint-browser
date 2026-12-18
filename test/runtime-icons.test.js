import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { iconSvg, profileLabel } from '../web/identity.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);

test('profile badges share stable readable numbers, colors and safe SVG', () => {
  assert.equal(profileLabel(1), '01');
  assert.equal(profileLabel(117), '117');
  assert.equal(profileLabel(undefined), '');
  assert.match(iconSvg('#ba4679', 4), /fill="#ba4679"/);
  assert.match(iconSvg('#ba4679', 4), />04<\/text>/);
  assert.doesNotMatch(iconSvg('"><script>', '<script>'), /<script>/);
});

test('temporary icons are isolated, signed and recovered without deleting opt-in icons', {
  skip: process.platform !== 'darwin',
}, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fpb-icon-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A tiny signed test bundle exercises the real macOS filesystem and icon APIs
  // without touching, launching or modifying any installed browser.
  for (const name of ['server', 'web', 'package.json', '指纹浏览器.app']) {
    await cp(path.join(root, name), path.join(dir, name), { recursive: true });
  }
  const { dockBrowser, releaseIcon, recoverIcons } = await import(pathToFileURL(path.join(dir, 'server/dock-browser.js')));
  const executable = path.join(dir, '指纹浏览器.app/Contents/MacOS/run');
  const profile = { id: 'test_1', profileNumber: 1, name: 'Test', iconColor: '#6854c4' };
  const a = await dockBrowser(executable, profile);
  const b = await dockBrowser(executable, { ...profile, id: 'test_2', profileNumber: 2, iconColor: '#bd4e28' });
  assert.ok(a.session && b.session && a.session !== b.session);
  assert.match(a.path, /环境 01\.app\//);
  assert.match(b.path, /环境 02\.app\//);
  assert.equal(existsSync(path.join(dir, 'data/dock-apps')), false);
  const bundle = path.resolve(a.path, '../../..');
  // Strict packaging checks disallow Finder icon metadata. Check the original
  // strictly and the runtime bundle's signed code with ordinary verification.
  await run('/usr/bin/codesign', ['--verify', '--strict', path.join(dir, '指纹浏览器.app')]);
  await run('/usr/bin/codesign', ['--verify', bundle]);
  assert.ok((await readdir(bundle)).includes('Icon\r'));
  const kept = await dockBrowser(executable, { ...profile, dockIcon: true });
  assert.match(kept.path, /dock-apps\/env-test_1\//);
  await Promise.all([releaseIcon(a.session), releaseIcon(a.session)]);
  assert.equal(existsSync(a.path), false);
  assert.equal(existsSync(b.path), true);
  await recoverIcons(new Map());
  assert.equal(existsSync(b.path), false);
  assert.equal(existsSync(kept.path), true);
  assert.equal(existsSync(executable), true);
});

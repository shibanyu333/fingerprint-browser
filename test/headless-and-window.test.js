import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, symlink, mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { buildArgs } from '../server/launcher.js';
import { buildFingerprint } from '../server/fingerprint.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);

test('buildArgs handles headless mode and rejects conflicting custom switches', () => {
  const engine = { kind: 'fingerprint', path: '/tmp/Chromium' };
  const baseProfile = {
    id: 'env_headless_unit',
    name: 'Unit',
    startUrl: 'https://example.org',
    fingerprint: buildFingerprint({ seed: 12345 }),
  };
  const win = { x: 0, y: 40, w: 1024, h: 720 };

  const headlessArgs = buildArgs(baseProfile, engine, { win, headless: true });
  assert.ok(headlessArgs.includes('--headless=new'));

  const deduped = buildArgs({
    ...baseProfile,
    fingerprint: { ...baseProfile.fingerprint, customArgs: '--headless=new --mute-audio' },
  }, engine, { win, headless: true });
  assert.equal(deduped.filter((a) => /^--headless(?:=|$)/i.test(a)).length, 1);
  assert.ok(deduped.includes('--mute-audio'));

  const headedArgs = buildArgs(baseProfile, engine, { win, headless: false, explicitHeaded: true });
  assert.ok(!headedArgs.some((a) => /^--headless(?:=|$)/i.test(a)));

  assert.throws(
    () => buildArgs({
      ...baseProfile,
      fingerprint: { ...baseProfile.fingerprint, customArgs: '--headless=old' },
    }, engine, { win, headless: true }),
    /headless 参数冲突/,
  );

  assert.throws(
    () => buildArgs({
      ...baseProfile,
      fingerprint: { ...baseProfile.fingerprint, customArgs: '--headless=new' },
    }, engine, { win, headless: false, explicitHeaded: true }),
    /有界面启动与自定义 headless 参数冲突/,
  );
});

test('manager always launches the installed browser without a manager app clone', async () => {
  const launcher = await readFile(path.join(project, '指纹浏览器.app/Contents/MacOS/run'), 'utf8');
  assert.doesNotMatch(launcher, /dock-browser|dock-apps/);
  assert.match(launcher, /--user-data-dir="\$PROJECT\/data\/manager-window"/);
});

test('legacy launcher requests numbered icons only for visible windows', async () => {
  const src = await readFile(path.join(project, 'server/launcher.js'), 'utf8');
  assert.ok(src.includes('./dock-browser.js'));
  assert.match(src, /icon = headless \? \{ path: engine\.path \} : await dockBrowser\(engine\.path, profile\)/);
});

test('headless mode works across profile config, REST API, batch launch, legacy API and CLI without creating dock apps', {
  skip: process.platform !== 'darwin' || !existsSync('/Applications/Google Chrome.app'),
  timeout: 60000,
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fpb-headless-test-'));
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  let service;
  t.after(async () => {
    if (service && service.exitCode === null && service.signalCode === null) {
      const end = once(service, 'exit');
      service.kill();
      await end;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const files = ['bin', 'web', 'server', 'package.json'];
  await Promise.all(files.map((f) => cp(path.join(project, f), path.join(root, f), { recursive: true })));
  await symlink(path.join(project, 'node_modules'), path.join(root, 'node_modules'));

  const base = `http://127.0.0.1:${port}`;
  service = spawn(path.join(project, '.build/manager'), [], {
    cwd: root,
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
  });
  for (let i = 0; i < 200; i++) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
    await delay(100);
  }

  async function api(route, method = 'GET', body) {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  }

  async function cli(...args) {
    const { stdout } = await run(process.execPath, ['bin/fingerprint-browser.js', ...args, '--port', String(port), '--json'], { cwd: root });
    return JSON.parse(stdout);
  }

  // 1. Create headless=true profile (with automation) and headless=false profile (without automation)
  const pHeadless = (await api('/api/profiles', 'POST', {
    name: 'HeadlessDefault',
    automation: true,
    headless: true,
    engineId: 'system-chrome',
    startUrl: 'about:blank',
    fingerprint: { autoLocale: false },
  })).data.created[0];
  assert.equal(pHeadless.headless, true);

  const cloned = (await api(`/api/profiles/${pHeadless.id}/clone`, 'POST', {})).data.profile;
  assert.equal(cloned.headless, true);

  const pNormal = (await api('/api/profiles', 'POST', {
    name: 'NormalDefault',
    automation: false,
    headless: false,
    engineId: 'system-chrome',
    startUrl: 'about:blank',
    fingerprint: { autoLocale: false },
  })).data.created[0];
  assert.equal(pNormal.headless, false);

  // 2. CLI rejects conflicting --headless and --headed
  await assert.rejects(cli('start', pNormal.id, '--headless', '--headed'), /不能同时使用/);

  // 3. Starting headless=true profile via CLI defaults to headless
  const startedDefault = await cli('start', pHeadless.id);
  assert.equal(startedDefault.ok, true);
  assert.equal(startedDefault.info.headless, true);
  const listed = await cli('list');
  const rowHeadless = listed.data.list.find((r) => r.user_id === pHeadless.id);
  assert.equal(rowHeadless.running, true);
  assert.equal(rowHeadless.headless, true);
  assert.equal(rowHeadless.runningHeadless, true);
  const conn = await cli('connect', pHeadless.id);
  assert.ok(conn.cdpPort > 0);
  await cli('stop', pHeadless.id);

  // 4. Starting headless=false profile via CLI --headless works without automation
  const startedOverride = await cli('start', pNormal.id, '--headless');
  assert.equal(startedOverride.ok, true);
  assert.equal(startedOverride.info.headless, true);
  await cli('stop', pNormal.id);

  // 5. AI background launch still requires automation=true
  const bgBlocked = await api(`/api/profiles/${pNormal.id}/launch`, 'POST', { background: true });
  assert.equal(bgBlocked.status, 403);

  // 6. Batch launch supports headless override
  const batch = await api('/api/batch/launch', 'POST', { ids: [pNormal.id], headless: true, force: true });
  assert.equal(batch.status, 200);
  assert.equal(batch.data.results[0].ok, true);
  assert.equal(batch.data.results[0].info.headless, true);
  await cli('stop', pNormal.id);

  // 7. Legacy v1 start API supports headless=1 and active reports headless
  const v1Start = await api(`/api/v1/browser/start?profile_id=${pNormal.id}&headless=1&force=1`);
  assert.equal(v1Start.data.code, 0);
  assert.equal(v1Start.data.data.headless, true);
  const v1Active = await api(`/api/v1/browser/active?profile_id=${pNormal.id}`);
  assert.equal(v1Active.data.data.status, 'Active');
  assert.equal(v1Active.data.data.headless, true);
  await api(`/api/v1/browser/stop?profile_id=${pNormal.id}`);

  // 8. No per-profile dock app bundles were created
  assert.equal(existsSync(path.join(root, 'data', 'dock-apps')), false);
  assert.equal(existsSync(path.join(root, 'data', '.dock-runtime.noindex')), false);
});

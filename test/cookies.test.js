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
import { normalizeCookies, filterCookies, cookieDomainSummary, toNetscapeCookies } from '../server/cookies.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);

test('cookie normalizing, domain filtering and Netscape export', () => {
  const cookies = normalizeCookies([
    { name: 'sid', value: 'abc', domain: '.chatgpt.com', path: '/', expires: 1800000000.9, secure: true, httpOnly: true, sameSite: 'Lax' },
    { name: 'pref', value: 'zh', domain: 'chatgpt.com', path: '/', expires: -1, secure: false, httpOnly: false },
    { name: 'other', value: '1', domain: '.example.com', path: '/', expires: 1800000001, secure: false, httpOnly: false },
  ]);
  assert.equal(cookies.length, 3);
  const sid = cookies.find((c) => c.name === 'sid');
  assert.equal(sid.session, false);
  assert.equal(sid.expires, 1800000000.9);
  assert.equal(sid.httpOnly, true);
  const pref = cookies.find((c) => c.name === 'pref');
  assert.equal(pref.session, true);
  assert.equal(pref.expires, null);

  const filtered = filterCookies(cookies, 'chatgpt.com');
  assert.deepEqual(filtered.map((c) => c.name).sort(), ['pref', 'sid']);
  assert.deepEqual(filterCookies(cookies, '.example.com').map((c) => c.name), ['other']);
  assert.deepEqual(cookieDomainSummary(filtered), [
    { domain: '.chatgpt.com', count: 1 },
    { domain: 'chatgpt.com', count: 1 },
  ]);

  const netscape = toNetscapeCookies(cookies);
  assert.match(netscape, /^# Netscape HTTP Cookie File/m);
  assert.match(netscape, /#HttpOnly_\.chatgpt\.com\tTRUE\t\/\tTRUE\t1800000000\tsid\tabc/);
  assert.match(netscape, /^chatgpt\.com\tFALSE\t\/\tFALSE\t0\tpref\tzh$/m);
});

test('cookies CLI exports JSON and Netscape files from a running environment', {
  skip: process.platform !== 'darwin' || !existsSync('/Applications/Google Chrome.app'),
  timeout: 60000,
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fpb-cookies-test-'));
  const fixture = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Set-Cookie', 'sid=hook123; Path=/; HttpOnly; SameSite=Lax');
    res.end('<title>Cookie fixture</title>');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/`;

  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  let service;
  t.after(async () => {
    if (service && service.exitCode === null && service.signalCode === null) {
      const end = once(service, 'exit');
      service.kill('SIGTERM');
      await end;
    }
    await new Promise((resolve) => fixture.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const files = ['bin', 'web', 'server', 'package.json'];
  await Promise.all(files.map((f) => cp(path.join(project, f), path.join(root, f), { recursive: true })));
  await symlink(path.join(project, 'node_modules'), path.join(root, 'node_modules'));
  const base = 'http://127.0.0.1:' + port;
  service = spawn(path.join(project, '.build/manager'), [], {
    cwd: root, env: { ...process.env, PORT: String(port) }, stdio: 'ignore',
  });
  for (let i = 0; i < 200; i++) {
    if (await fetch(base + '/api/health').then((r) => r.ok, () => false)) break;
    await delay(100);
  }
  async function api(route, method = 'GET', body) {
    const res = await fetch(base + '/api' + route, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    assert.equal(res.ok, true, route + ' HTTP ' + res.status + ' ' + JSON.stringify(data));
    return data;
  }
  async function cli(...args) {
    const { stdout } = await run(process.execPath, ['bin/fingerprint-browser.js', ...args, '--port', String(port), '--json'], { cwd: root });
    return JSON.parse(stdout);
  }

  const created = await api('/profiles', 'POST', {
    name: 'Cookie QA',
    automation: true,
    engineId: 'system-chrome',
    startUrl: 'about:blank',
  });
  const profile = created.created[0];
  await api(`/profiles/${profile.id}/launch`, 'POST', { headless: true, force: true });
  await cli('tab-open', profile.id, '--url', fixtureUrl);

  let result = null;
  for (let i = 0; i < 40; i++) {
    try {
      result = await cli('cookies', profile.id, '--domain', '127.0.0.1');
      if (result.cookies.some((c) => c.name === 'sid')) break;
    } catch { /* 页面可能还在加载 */ }
    await delay(150);
  }
  assert.ok(result, 'cookies CLI should return data');
  const sid = result.cookies.find((c) => c.name === 'sid');
  assert.equal(sid.value, 'hook123');
  assert.equal(sid.httpOnly, true);
  assert.equal(sid.domain, '127.0.0.1');

  const jsonPath = path.join(root, 'cookies.json');
  const jsonExport = await cli('cookies', profile.id, '--domain', '127.0.0.1', '--out', jsonPath);
  assert.equal(jsonExport.count, result.count);
  assert.equal(jsonExport.format, 'json');
  const jsonCookies = JSON.parse(await readFile(jsonPath, 'utf8'));
  assert.ok(Array.isArray(jsonCookies));
  assert.equal(jsonCookies.find((c) => c.name === 'sid').value, 'hook123');

  const txtPath = path.join(root, 'cookies.txt');
  const txtExport = await cli('cookies', profile.id, '--domain', '127.0.0.1', '--out', txtPath, '--format', 'netscape');
  assert.equal(txtExport.format, 'netscape');
  const netscape = await readFile(txtPath, 'utf8');
  assert.match(netscape, /^# Netscape HTTP Cookie File/);
  assert.match(netscape, /#HttpOnly_127\.0\.0\.1\tFALSE\t\/\tFALSE\t\d+\tsid\thook123/);

  await api(`/profiles/${profile.id}/close`, 'POST', {});
  await assert.rejects(cli('cookies', profile.id), /环境尚未运行/);
});

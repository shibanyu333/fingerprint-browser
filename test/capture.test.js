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
import { filterRequests, buildHar } from '../server/capture.js';
import { buildFingerprint, applyIpLocale } from '../server/fingerprint.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);

test('request filters and HAR builder produce agent-friendly query results', () => {
  const entries = [
    {
      id: 'r1', seq: 1, state: 'complete', method: 'GET', url: 'https://shop.example/',
      status: 200, mimeType: 'text/html', resourceType: 'Document', startedAt: 1000,
      durationMs: 50, targetId: 'tab-a', requestHeaders: { Accept: 'text/html' },
      responseHeaders: { 'Content-Type': 'text/html' }, postData: null,
      responseBody: { text: '<html></html>', base64Encoded: false, size: 13, truncated: false },
      failed: false, errorText: '',
    },
    {
      id: 'r2', seq: 2, state: 'complete', method: 'POST', url: 'https://shop.example/api/login',
      status: 401, mimeType: 'application/json', resourceType: 'XHR', startedAt: 2000,
      durationMs: 120, targetId: 'tab-a', requestHeaders: { 'Content-Type': 'application/json' },
      responseHeaders: { 'Content-Type': 'application/json' }, postData: '{"user":"qa"}',
      responseBody: { text: '{"error":"denied"}', base64Encoded: false, size: 19, truncated: false },
      failed: false, errorText: '',
    },
    {
      id: 'r3', seq: 3, state: 'failed', method: 'GET', url: 'https://cdn.example/ad.js',
      status: null, mimeType: '', resourceType: 'Script', startedAt: 3000,
      durationMs: 30, targetId: 'tab-b', failed: true, errorText: 'net::ERR_BLOCKED',
      requestHeaders: {}, responseHeaders: {}, responseBody: null,
    },
  ];

  assert.deepEqual(filterRequests(entries, { method: 'post' }).map((e) => e.id), ['r2']);
  assert.deepEqual(filterRequests(entries, { status: '4xx' }).map((e) => e.id), ['r2']);
  assert.deepEqual(filterRequests(entries, { type: 'Document' }).map((e) => e.id), ['r1']);
  assert.deepEqual(filterRequests(entries, { after: 1 }).map((e) => e.id), ['r2', 'r3']);
  assert.deepEqual(filterRequests(entries, { failed: true }).map((e) => e.id), ['r3']);
  assert.deepEqual(filterRequests(entries, { search: 'denied' }).map((e) => e.id), ['r2']);
  assert.deepEqual(filterRequests(entries, { tab: 'tab-b' }).map((e) => e.id), ['r3']);
  assert.deepEqual(filterRequests(entries, { order: 'desc' }).map((e) => e.id), ['r3', 'r2', 'r1']);

  const har = buildHar({ profileId: 'env_test' }, entries);
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.entries.length, 3);
  const login = har.log.entries[1];
  assert.equal(login.request.method, 'POST');
  assert.equal(login.request.postData.text, '{"user":"qa"}');
  assert.equal(login.response.status, 401);
  assert.equal(login.response.content.text, '{"error":"denied"}');
  assert.equal(har.log.entries[2]._failureText, 'net::ERR_BLOCKED');
});

test('applyIpLocale aligns language, timezone and geolocation from an IP result', () => {
  const base = buildFingerprint({ autoLocale: true });
  const updated = applyIpLocale(base, {
    countryCode: 'JP', timezone: 'Asia/Tokyo', latitude: 35.68, longitude: 139.76,
  });
  assert.equal(updated.lang, 'ja-JP');
  assert.equal(updated.timezone, 'Asia/Tokyo');
  assert.deepEqual(updated.geolocation, { latitude: 35.68, longitude: 139.76, accuracy: 100 });

  const manual = buildFingerprint({ autoLocale: false, geolocation: { latitude: 1, longitude: 2 } });
  const unchanged = applyIpLocale(manual, { countryCode: 'US', timezone: 'America/New_York', latitude: 40, longitude: -74 });
  assert.deepEqual(unchanged.geolocation, { latitude: 1, longitude: 2, accuracy: 100 });

  const invalid = applyIpLocale(base, { countryCode: 'US', latitude: 999, longitude: 1 });
  assert.equal(invalid.geolocation, null);
});

test('built-in capture records requests and bodies for agents through CLI/API and exports HAR', {
  skip: process.platform !== 'darwin' || !existsSync('/Applications/Google Chrome.app'),
  timeout: 90000,
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fpb-capture-test-'));
  const fixture = http.createServer((req, res) => {
    if (req.url === '/mcp') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<title>Agent MCP</title><main>
        <input id="query" aria-label="Query"><button id="save">Save changes</button><output id="result"></output>
        <a href="/mcp" id="link" target="_blank">View report</a></main>
        <script>
          let moves = 0;
          const button = document.querySelector('#save');
          button.onpointermove = () => moves++;
          button.onclick = () => {
            document.querySelector('#result').textContent = moves + ' moves ' + document.querySelector('#query').value;
            fetch('/api/data?x=1', { method: 'POST', body: 'fixture-private-body' });
          };
        </script>`);
      return;
    }
    if (req.url.startsWith('/api/data')) {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('X-Fixture', 'yes');
        res.end(JSON.stringify({ ok: true, echoed: body }));
      });
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<title>Capture fixture</title><script>
      setTimeout(() => {
        fetch('/api/data?x=1', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hello: 'capture' }),
        }).then(r => r.json()).then(d => {
          document.title = 'Capture done ' + d.ok;
        });
      }, 1200);
    </script>`);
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
    name: 'Capture QA',
    automation: true,
    engineId: 'system-chrome',
    startUrl: 'about:blank',
  });
  const profile = created.created[0];
  await api(`/profiles/${profile.id}/launch`, 'POST', { headless: true, force: true });

  const started = await cli('capture-start', profile.id);
  assert.equal(started.ok, true);
  assert.equal(started.active, true);
  assert.match(started.capture.id, /^cap_/);

  const status = await cli('capture-status', profile.id);
  assert.equal(status.active, true);

  const opened = await cli('tab-open', profile.id, '--url', fixtureUrl);
  assert.ok(opened.tabId);
  const waited = await cli('capture-wait', profile.id, '--method', 'POST', '--url', '/api/data', '--timeout', '12');
  assert.equal(waited.request.method, 'POST');
  assert.match(waited.request.url, /\/api\/data\?x=1$/);
  assert.equal(waited.request.status, 200);
  assert.match(waited.request.postData, /capture/);
  assert.equal(waited.request.responseBody.base64Encoded, false);
  assert.match(waited.request.responseBody.text, /"ok":true/);
  assert.match(waited.request.responseBody.text, /"echoed":"\{\\"hello\\":\\"capture\\"\}"/);

  const again = await cli('capture-get', profile.id, '--request', waited.request.id);
  assert.equal(again.request.id, waited.request.id);
  const header = (headers, name) => {
    const hit = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
    return hit?.[1];
  };
  assert.equal(header(again.request.requestHeaders, 'content-type'), 'application/json');
  assert.equal(header(again.request.responseHeaders, 'x-fixture'), 'yes');

  const listed = await cli('capture-list', profile.id, '--method', 'POST', '--url', '/api/data');
  assert.ok(listed.requests.some((r) => r.id === waited.request.id));

  const limited = await cli('capture-list', profile.id, '--limit', '1');
  assert.ok(limited.requests.length <= 1);
  assert.ok(limited.nextSeq >= 1);

  const harPath = path.join(root, 'out.har');
  const exported = await cli('capture-har', profile.id, '--out', harPath);
  assert.ok(exported.entries >= listed.total);
  const har = JSON.parse(await readFile(harPath, 'utf8'));
  assert.equal(har.log.version, '1.2');
  assert.ok(har.log.entries.some((e) => e.request.url.includes('/api/data') && e.request.postData?.text.includes('capture')));

  // 不带 --out 时 CLI 直接输出纯 HAR JSON，可直接重定向给其他工具
  const raw = await run(process.execPath, ['bin/fingerprint-browser.js', 'capture-har', profile.id, '--port', String(port), '--json'], { cwd: root });
  const stdoutHar = JSON.parse(raw.stdout);
  assert.equal(stdoutHar.log.version, '1.2');
  assert.ok(stdoutHar.log.entries.some((e) => e.request.url.includes('/api/data')));

  const firstCaptureId = started.capture.id;
  const stopped = await cli('capture-stop', profile.id);
  assert.equal(stopped.active, false);
  assert.equal(stopped.capture.id, firstCaptureId);
  assert.ok(stopped.capture.endedAt > 0);

  // 停止后仍能从磁盘读取记录，并能按 capture ID 精确查看状态
  const history = await cli('capture-status', profile.id, '--capture', firstCaptureId);
  assert.equal(history.active, false);
  assert.equal(history.capture.id, firstCaptureId);
  assert.equal(history.capture.status, 'stopped');
  const afterStop = await cli('capture-list', profile.id, '--capture', firstCaptureId, '--url', '/api/data');
  assert.ok(afterStop.requests.some((r) => r.id === waited.request.id));
  const storedDetail = await cli('capture-get', profile.id, '--request', waited.request.id, '--capture', firstCaptureId);
  assert.match(storedDetail.request.responseBody.text, /"ok":true/);

  // 所有 capture-start 参数都能从 CLI 传入并写入抓包元数据
  const second = await cli('capture-start', profile.id,
    '--no-bodies', '--max-body', '2048', '--max-post-data', '4096',
    '--max-entries', '500', '--max-ws-frames', '10', '--max-ws-frame-bytes', '1024');
  assert.equal(second.active, true);
  assert.equal(second.capture.options.captureBodies, false);
  assert.equal(second.capture.options.maxBodyBytes, 2048);
  assert.equal(second.capture.options.maxPostDataBytes, 4096);
  assert.equal(second.capture.options.maxEntries, 500);
  assert.equal(second.capture.options.maxWebSocketFrames, 10);
  assert.equal(second.capture.options.maxWebSocketFrameBytes, 1024);
  const statusSecond = await cli('capture-status', profile.id, '--capture', second.capture.id);
  assert.equal(statusSecond.active, true);
  const oldStatus = await cli('capture-status', profile.id, '--capture', firstCaptureId);
  assert.equal(oldStatus.active, false);
  assert.equal(oldStatus.capture.id, firstCaptureId);
  const stoppedSecond = await cli('capture-stop', profile.id, '--capture', second.capture.id);
  assert.equal(stoppedSecond.capture.id, second.capture.id);
  assert.equal(stoppedSecond.active, false);

  const light = await cli('agent', profile.id, '--with-capture');
  assert.equal(light.capture.metadataOnly, true);
  assert.equal(light.capture.reused, false);
  const reused = await cli('agent', profile.id, '--with-capture');
  assert.equal(reused.capture.reused, true);
  assert.equal(reused.capture.id, light.capture.id);
  await cli('tab-open', profile.id, '--url', fixtureUrl + '?debug=omit-me');
  const lightReq = await cli('capture-wait', profile.id, '--after', '0', '--method', 'POST', '--url', '/api/data', '--timeout', '12');
  assert.equal(lightReq.request.status, 200);
  assert.equal(lightReq.request.url, fixtureUrl + 'api/data');
  assert.deepEqual(lightReq.request.requestHeaders, {});
  assert.deepEqual(lightReq.request.responseHeaders, {});
  assert.equal(lightReq.request.postData, null);
  assert.equal(lightReq.request.responseBody, null);
  await cli('capture-stop', profile.id, '--capture', light.capture.id);
  const summary = await cli('capture-har', profile.id, '--capture', light.capture.id);
  assert.doesNotMatch(JSON.stringify(summary), /omit-me|hello|X-Fixture|x=1|echoed/i);

  const client = new Client({ name: 'fingerprint-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(root, 'bin/mcp.js')],
    cwd: root, env: { ...process.env, FPB_PORT: String(port) }, stderr: 'pipe',
  }));
  try {
    const call = async (name, args = {}, error = false) => {
      const response = await client.callTool({
        name: 'fp_' + name, arguments: { profileId: profile.id, ...args },
      });
      assert.equal(!!response.isError, error, response.content[0].text);
      return JSON.parse(response.content[0].text);
    };
    const tools = await client.listTools();
    assert.ok(tools.tools.some(tool => tool.name === 'fp_capture_list'));
    const fullRecord = await call('capture_get', { captureId: firstCaptureId, requestId: waited.request.id });
    assert.doesNotMatch(JSON.stringify(fullRecord), /echoed|X-Fixture|x=1|postData|responseBody/i);
    const otherCapture = await cli('agent', profile.id, '--with-capture');
    const reusedCapture = await call('agent', { withCapture: true });
    assert.equal(reusedCapture.capture.owned, false);
    await call('capture_stop', { captureId: otherCapture.capture.id }, true);
    await cli('capture-stop', profile.id, '--capture', otherCapture.capture.id);

    const { capture } = await call('agent', { withCapture: true });
    assert.equal(capture.owned, true);
    assert.equal(capture.metadataOnly, true);
    const { captureId } = capture;
    const first = await call('tab_open', { url: fixtureUrl + 'mcp', snapshot: { selector: 'main', match: 'SAVE' } });
    assert.equal(first.snapshot.visibility, 'hidden');
    assert.equal(first.snapshot.elements.length, 1);
    const tabId = first.tabId;
    const selector = first.snapshot.elements[0].selector;
    await call('tab_fill', { tabId, selector: '#query', text: 'applied' });
    const hover = await call('tab_hover', { tabId, selector, motion: 'smooth' });
    assert.ok(hover.moves > 1);
    const click = await call('tab_click', { tabId, selector, motion: 'smooth', snapshot: { selector: '#result' },
      waitForRequest: { captureId, method: 'POST', url: '/api/data', timeout: 6 },
    });
    assert.equal(click.network.status, 200);
    assert.equal(click.network.tabId, tabId);
    assert.equal(click.network.url, fixtureUrl + 'api/data');
    assert.equal(click.snapshot.text, (click.moves + hover.moves) + ' moves applied');
    const mixed = await call('read_tabs', { reads: [
      { tabId, match: 'View report' }, { tabId: 'missing' },
    ] });
    assert.equal(mixed.failed, 1);
    assert.equal(mixed.results[0].elements.length, 1);
    const child = await call('tab_click', { tabId, selector: '#link', snapshot: true });
    assert.equal(child.snapshot.tabId, child.openedTabId);
    assert.equal(child.snapshot.visibility, 'hidden');
    const both = await call('read_tabs', { reads: [{ tabId }, { tabId: child.openedTabId }] });
    assert.equal(both.succeeded, 2);
    const batch = await call('batch', { tabId, steps: [
      { action: 'fill', selector: '#query', text: 'batch-value' },
      { action: 'read', selector: 'main', match: 'Save' },
    ] });
    assert.equal(batch.completed, 2);
    assert.equal(batch.result.elements.length, 1);
    const partial = await call('batch', { tabId, steps: [
      { action: 'read', selector: 'main' },
      { action: 'click', selector: '#missing' },
      { action: 'click', selector: '#save' },
    ] }, true);
    assert.equal(partial.completed, 1);
    assert.equal(partial.failedStep, 2);
    const multi = await cli('tab-read-many', profile.id, '--tab', [tabId, child.openedTabId].join(','), '--match', 'Save');
    assert.equal(multi.succeeded, 2);
    const matches = await call('capture_list', { captureId, tabId, method: 'POST', status: '2xx', after: click.after });
    assert.equal(matches.requests.length, 1);
    const network = await call('capture_wait', { captureId, tabId, method: 'POST', after: click.after, timeout: 2 });
    assert.equal(network.requestId, click.network.requestId);
    assert.equal((await call('capture_status', { captureId })).active, true);
    assert.equal((await call('capture_stop', { captureId })).active, false);
    const saved = await call('capture_get', { captureId, requestId: network.requestId });
    assert.equal(saved.status, 200);
    const file = await call('capture_har', { captureId });
    assert.ok(file.entries > 0);
    assert.doesNotMatch(await readFile(file.path, 'utf8'), /fixture-private-body|X-Fixture|x=1|echoed/);
    await call('tab_close', { tabId: opened.tabId }, true);
    await call('tab_close', { tabId: child.openedTabId });
    await call('tab_close', { tabId });
    const remaining = (await call('tabs')).tabs.map(t => t.tabId);
    assert.ok(remaining.includes(opened.tabId));
    assert.ok(!remaining.includes(tabId) && !remaining.includes(child.openedTabId));
    console.log('PASS: MCP background tabs, motion, immediate POST, filters, capture ownership and lightweight HAR');
  } finally {
    await client.close();
  }
});

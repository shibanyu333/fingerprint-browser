import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import WebSocket from 'ws';
import { buildFingerprint, nativeLocale, localeForCountry, applyIpLocale, uaPreview } from '../server/fingerprint.js';
import { parseScutilProxy } from '../server/ipcheck.js';
import { buildArgs, syncProfilePreferences } from '../server/launcher.js';
import { attachPatches } from '../server/cdp-stealth.js';

test('localeForCountry resolves curated countries, CLDR global fallbacks, and rejects invalid codes', () => {
  assert.equal(localeForCountry('TW')?.lang, 'zh-TW');
  assert.equal(localeForCountry('jp')?.lang, 'ja-JP');
  assert.equal(localeForCountry('PT')?.lang, 'pt-PT');
  assert.equal(localeForCountry('SE')?.lang, 'sv-SE');
  assert.equal(localeForCountry('AR')?.lang, 'es-AR');

  // Countries outside LOCALE_BY_COUNTRY fall back to ICU/CLDR likely subtags
  const estonia = localeForCountry('EE');
  assert.equal(estonia?.lang, 'et-EE');
  assert.ok(estonia?.accept.startsWith('et-EE,et,'));

  const iceland = localeForCountry('IS');
  assert.equal(iceland?.lang, 'is-IS');

  assert.equal(localeForCountry(''), null);
  assert.equal(localeForCountry('ZZ'), null);
  assert.equal(localeForCountry('123'), null);
});

test('native locale uses a valid route without passing through hardware or opening a debug port', () => {
  assert.equal(nativeLocale(null), null);
  assert.equal(nativeLocale({ countryCode: 'ZZ' }), null);
  assert.equal(nativeLocale({ countryCode: 'JP', timezone: '/tmp/bad' }), null);
  const locale = nativeLocale({ countryCode: 'US', timezone: 'America/Los_Angeles', latitude: 34 });
  assert.deepEqual(locale, { lang: 'en-US', acceptLang: 'en-US,en', timezone: 'America/Los_Angeles' });
  const profile = { id: 'env_native', deviceMode: 'native', fingerprint: buildFingerprint() };
  const ctx = { locale, win: { x: 0, y: 0, w: 800, h: 600 } };
  const args = buildArgs(profile, { kind: 'system' }, ctx);
  assert.ok(args.includes('--lang=en-US'));
  assert.ok(args.includes('--accept-lang=en-US,en'));
  assert.doesNotMatch(args.join(' '), /--(remote-debugging|user-agent|fingerprint|disable-blink)/);
  assert.doesNotMatch(buildArgs(profile, { kind: 'system' }, { ...ctx, locale: null }).join(' '), /--(accept-)?lang=/);
});

test('applyIpLocale updates language and timezone when autoLocale is enabled and respects opt-out', () => {
  const base = buildFingerprint({ lang: 'en-US', acceptLang: 'en-US,en', timezone: 'America/New_York', autoLocale: true });
  const updated = applyIpLocale(base, { countryCode: 'JP', timezone: 'Asia/Tokyo' });
  assert.equal(updated.lang, 'ja-JP');
  assert.equal(updated.acceptLang, 'ja-JP,ja,en-US,en');
  assert.equal(updated.timezone, 'Asia/Tokyo');
  assert.equal(updated.seed, base.seed);

  const manual = buildFingerprint({ lang: 'zh-TW', acceptLang: 'zh-TW,zh', timezone: 'Asia/Taipei', autoLocale: false });
  const unchanged = applyIpLocale(manual, { countryCode: 'US', timezone: 'America/Los_Angeles' });
  assert.equal(unchanged.lang, 'zh-TW');
  assert.equal(unchanged.timezone, 'Asia/Taipei');
});

test('syncProfilePreferences writes and updates Chromium Default/Preferences without losing existing keys', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpb-prefs-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  syncProfilePreferences(dir, { lang: 'zh-TW', acceptLang: 'zh-TW, zh;q=0.9, en-US;q=0.8' });
  const prefFile = path.join(dir, 'Default', 'Preferences');
  const first = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
  assert.equal(first.intl.accept_languages, 'zh-TW,zh,en-US');
  assert.equal(first.intl.selected_languages, 'zh-TW,zh,en-US');

  // Existing keys remain intact when IP language switches on subsequent launches
  first.profile = { name: 'keep-me' };
  fs.writeFileSync(prefFile, JSON.stringify(first));
  syncProfilePreferences(dir, { lang: 'ja-JP', acceptLang: 'ja-JP,ja,en-US,en' });
  const second = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
  assert.equal(second.profile.name, 'keep-me');
  assert.equal(second.intl.accept_languages, 'ja-JP,ja,en-US,en');
});

test('parseScutilProxy extracts active macOS SOCKS or HTTP/HTTPS system proxy', () => {
  const httpOut = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 1082
  HTTPProxy : 127.0.0.1
  SOCKSEnable : 0
}`;
  assert.deepEqual(parseScutilProxy(httpOut), { type: 'http', host: '127.0.0.1', port: 1082, username: '', password: '' });

  const socksOut = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}`;
  assert.deepEqual(parseScutilProxy(socksOut), { type: 'socks5', host: '127.0.0.1', port: 7891, username: '', password: '' });

  const disabledOut = `
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 0
}`;
  assert.equal(parseScutilProxy(disabledOut), null);
});

test('buildArgs defers non-blank startUrl to about:blank when deferStartUrl is set', () => {
  const profile = { id: 'env_defer', startUrl: 'https://example.com', fingerprint: buildFingerprint() };
  const win = { x: 0, y: 0, w: 800, h: 600 };
  const deferred = buildArgs(profile, { kind: 'system' }, { win, deferStartUrl: true });
  assert.equal(deferred.at(-1), 'about:blank');

  const immediate = buildArgs(profile, { kind: 'system' }, { win, deferStartUrl: false });
  assert.equal(immediate.at(-1), 'https://example.com');
});

test('real Chrome applies target language, Accept-Language, Intl locale and timezone on initial startUrl tab', {
  skip: process.platform !== 'darwin' || !fs.existsSync('/Applications/Google Chrome.app'),
  timeout: 30000,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpb-chrome-locale-'));
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<pre id="out"></pre><script>
      document.getElementById('out').textContent = JSON.stringify({
        acceptHeader: ${JSON.stringify(req.headers['accept-language'] || '')},
        navLang: navigator.language,
        navLangs: [...navigator.languages],
        intlLocale: Intl.DateTimeFormat().resolvedOptions().locale,
        intlTz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
    </script>`);
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const targetUrl = `http://127.0.0.1:${srv.address().port}/`;

  const probe = http.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const cdpPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  let child;
  let detach;
  t.after(async () => {
    detach?.();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await new Promise((r) => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const fp = applyIpLocale(buildFingerprint({ platform: 'windows' }), { countryCode: 'JP', timezone: 'Asia/Tokyo' });
  syncProfilePreferences(dir, fp);

  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  child = spawn(chrome, [
    `--user-data-dir=${dir}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--use-mock-keychain',
    `--remote-debugging-port=${cdpPort}`,
    `--lang=${fp.lang}`,
    '--',
    'about:blank',
  ], { stdio: 'ignore', env: { ...process.env, TZ: fp.timezone } });

  detach = await attachPatches(cdpPort, fp, uaPreview(fp), 'full', targetUrl);

  let data = null;
  for (let i = 0; i < 40; i++) {
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const page = targets.find((x) => x.type === 'page' && x.url.startsWith(targetUrl));
    if (page?.webSocketDebuggerUrl) {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await once(ws, 'open');
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.getElementById("out")?.textContent || ""', returnByValue: true } }));
      const [raw] = await once(ws, 'message');
      ws.close();
      const text = JSON.parse(raw.toString()).result?.result?.value;
      if (text) {
        data = JSON.parse(text);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  assert.ok(data, 'initial startUrl page should load and report locale');
  assert.match(data.acceptHeader, /^ja-JP/i);
  assert.equal(data.navLang, 'ja-JP');
  assert.equal(data.navLangs[0], 'ja-JP');
  assert.equal(data.intlLocale, 'ja-JP');
  assert.equal(data.intlTz, 'Asia/Tokyo');
});

test('real Chrome receives geolocation override aligned with IP location', {
  skip: process.platform !== 'darwin' || !fs.existsSync('/Applications/Google Chrome.app'),
  timeout: 30000,
}, async (t) => {
  const srv = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<title>Geo fixture</title>');
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const targetUrl = `http://127.0.0.1:${srv.address().port}/`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpb-chrome-geo-'));
  const probe = http.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const cdpPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  let child;
  let detach;
  t.after(async () => {
    detach?.();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const fp = applyIpLocale(buildFingerprint({ platform: 'windows' }), {
    countryCode: 'JP',
    timezone: 'Asia/Tokyo',
    latitude: 35.68,
    longitude: 139.76,
  });
  assert.deepEqual(fp.geolocation, { latitude: 35.68, longitude: 139.76, accuracy: 100 });

  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  child = spawn(chrome, [
    `--user-data-dir=${dir}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--use-mock-keychain',
    `--remote-debugging-port=${cdpPort}`,
    'about:blank',
  ], { stdio: 'ignore', env: { ...process.env, TZ: fp.timezone } });

  detach = await attachPatches(cdpPort, fp, uaPreview(fp), 'screen', targetUrl);

  let coords = null;
  for (let i = 0; i < 40 && !coords; i++) {
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const page = targets.find((x) => x.type === 'page' && x.url.startsWith(targetUrl));
    if (page?.webSocketDebuggerUrl) {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await once(ws, 'open');
      const reply = once(ws, 'message');
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          expression: 'new Promise((resolve) => navigator.geolocation.getCurrentPosition('
            + 'p => resolve(JSON.stringify({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy })), '
            + 'e => resolve("ERR " + e.code + ":" + e.message)))',
          awaitPromise: true,
          returnByValue: true,
        },
      }));
      const [raw] = await reply;
      ws.close();
      const value = JSON.parse(raw.toString()).result?.result?.value;
      if (value && value.startsWith('{')) coords = JSON.parse(value);
    }
    if (!coords) await new Promise((resolve) => setTimeout(resolve, 150));
  }

  assert.ok(coords, 'page should obtain geolocation coordinates');
  assert.equal(coords.lat, 35.68);
  assert.equal(coords.lng, 139.76);
  assert.equal(coords.acc, 100);
});

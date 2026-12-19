// Browser-only adapters. The Go process owns HTTP, configuration and lifecycle.
// The private stdin/stdout transport does not expose a second listening port.
import { createInterface } from 'node:readline';
import { ROOT, removeProfileDir, profileDirSize } from './store.js';
import { dockBrowser, releaseIcon, recoverIcons, drainIcons } from './dock-browser.js';
import { buildFingerprint, randomSeed, uaPreview, platformOptions, brandOptions, SCREEN_PRESETS, LOCALE_BY_COUNTRY, localeForCountry, nativeLocale, applyIpLocale } from './fingerprint.js';
import { listEngines, installEngine, installState } from './engines.js';
import { checkProxy, checkDirectIp } from './ipcheck.js';
import { browserWsUrl } from './cdp-stealth.js';
import { launchProfile, closeProfile, closeAll, isRunning, runtimeInfo, adoptOrphans, running } from './launcher.js';
import { PhysicalRoute } from './physical-route.js';
import {
  startCapture, stopCapture, stopCaptureForProfile, captureStatus,
  listCaptureRequests, getCaptureRequest, waitForCaptureRequest, exportHar, removeCaptureStorage,
} from './capture.js';
import { readProfileCookies } from './cookies.js';


console.log = console.error;
function options() {
  let supportedTz = [];
  try {
    supportedTz = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  } catch {
    supportedTz = [];
  }
  const timezones = [...new Set([...supportedTz, ...Object.values(LOCALE_BY_COUNTRY).map((v) => v.tz).filter(Boolean)])].sort();
  return {
    projectDir: ROOT,
    backgroundAgents: true,
    nativeLocale: true,
    physicalRoute: process.platform === 'darwin',
    platforms: platformOptions(),
    brands: brandOptions(),
    screens: SCREEN_PRESETS,
    countries: Object.entries(LOCALE_BY_COUNTRY).map(([code, v]) => ({ code, ...v })),
    timezones,
  };
}

async function checkPhysicalIp(existingPort = 0) {
  if (existingPort) {
    return checkProxy({ type: 'socks5', host: '127.0.0.1', port: existingPort }, 10000);
  }
  const route = new PhysicalRoute();
  try {
    const port = await route.listen();
    return await checkProxy({ type: 'socks5', host: '127.0.0.1', port }, 10000);
  } finally {
    route.close();
  }
}

function parseProxyLine(line, defType) {
  let type = defType;
  let rest = line;

  const schemeMatch = rest.match(/^(socks5|socks4|http|https):\/\/(.*)$/i);
  if (schemeMatch) {
    type = schemeMatch[1].toLowerCase();
    rest = schemeMatch[2];
  }

  let username = '';
  let password = '';
  const at = rest.lastIndexOf('@');
  if (at !== -1) {
    const cred = rest.slice(0, at);
    rest = rest.slice(at + 1);
    const ci = cred.indexOf(':');
    username = ci === -1 ? cred : cred.slice(0, ci);
    password = ci === -1 ? '' : cred.slice(ci + 1);
  }

  const parts = rest.split(':');
  if (parts.length < 2) throw new Error('格式不认识，至少要有 host:port');
  const host = parts[0];
  const port = Number(parts[1]);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('地址或端口不合法');
  // host:port:user:pass 这种写法
  if (parts.length >= 4 && !username) {
    username = parts[2];
    password = parts.slice(3).join(':');
  }

  return { label: `${host}:${port}`, type, host, port, username, password, note: '' };
}


async function run(op, a) {
  const { id, body = {}, query = {}, profile, proxy } = a;
  switch (op) {
    case 'init': {
      const adopted = await adoptOrphans();
      await recoverIcons(running);
      return { adopted };
    }
    case 'options': return { ...options(), nativeDevice: true, metadataCapture: true };
    case 'engines': return { engines: listEngines(), installState };
    case 'install': installEngine(id).catch(() => {}); return { started: true };
    case 'parse': {
      const added = [], errors = [];
      for (const [i, raw] of String(body.text || '').split('\n').entries()) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        try { added.push(parseProxyLine(line, body.type || 'socks5')); }
        catch (e) { errors.push('第 ' + (i + 1) + ' 行：' + e.message); }
      }
      return { added, errors };
    }
    case 'size': return { bytes: await profileDirSize(id) };
    case 'purge': removeProfileDir(id); removeCaptureStorage(id); return {};
    case 'legacy': return { fingerprint: buildFingerprint({ ...body, seed: a.random ? randomSeed() : body.seed }) };
    case 'check': {
      const info = proxy ? await checkProxy(proxy) : a.physical
        ? await checkPhysicalIp(running.get(id)?.relayPort || 0) : await checkDirectIp(10000);
      const fp = profile?.fingerprint;
      const locale = localeForCountry(info.countryCode);
      if (profile?.deviceMode === 'native') {
        return { info, locale, fingerprint: fp.autoLocale ? { ...fp, ...nativeLocale(info) } : fp };
      }
      return { info, locale, fingerprint: fp ? applyIpLocale(fp, info) : fp };
    }
    case 'runtime': {
      const live = Object.create(null);
      for (const key of running.keys()) if (isRunning(key)) live[key] = runtimeInfo(key);
      if (a.liveOnly) return { live };
      return { live, engines: listEngines(), ua: (a.fps || []).map(fp => fp ? uaPreview(fp) : '') };
    }
    case 'icon': return dockBrowser(a.path, profile);
    case 'releaseIcon': await releaseIcon(a.session); return {};
    case 'register':
      running.set(id, { ...a.runtime, proc: null });
      return {};
    case 'exited':
      if (running.get(id)?.pid === a.pid) running.delete(id);
      return {};
    case 'launch': {
      if (profile.deviceMode === 'native' && !profile.engineId) {
        const system = listEngines().find(engine => engine.installed && engine.kind === 'system');
        if (!system) throw new Error('本机模式需要可用的 Chrome、Edge 或 Brave');
        profile.engineId = system.id;
      }
      return launchProfile({ ...profile, proxy }, { ...a.opts, settings: a.settings });
    }
    case 'close': await stopCaptureForProfile(id); return closeProfile(id);
    case 'connection': {
      const port = runtimeInfo(id)?.cdpPort;
      if (!port || !await browserWsUrl(port, 12) || runtimeInfo(id)?.cdpPort !== port)
        throw Object.assign(new Error('浏览器连接尚未就绪，请稍后重试'), { status: 503 });
      return { profileId: id, headless: runtimeInfo(id).headless, cdpPort: port, cdpUrl: 'http://127.0.0.1:' + port };
    }
    case 'cookies': {
      const port = runtimeInfo(id)?.cdpPort;
      if (!port) throw Object.assign(new Error('当前会话没有调试端口'), { status: 409 });
      const result = await readProfileCookies(port, { domain: query.domain || '' });
      return { profileId: id, name: profile.name, count: result.cookies.length, ...result };
    }
    case 'capture': {
      const cid = query.capture || query.captureId || '';
      switch (a.action) {
        case 'start': {
          if (body.reuse === true) {
            const current = captureStatus(id);
            if (current.active) return { ...current, reused: true };
          }
          return startCapture(id, body, runtimeInfo(id)?.cdpPort);
        }
        case 'stop': return stopCapture(id, body.captureId || '');
        case 'status': return captureStatus(id, cid);
        case 'requests': return listCaptureRequests(id, query);
        case 'request': return getCaptureRequest(id, a.request, cid);
        case 'wait': return waitForCaptureRequest(id, body, body.timeoutMs || 30000);
        case 'har': return exportHar(id, { captureId: cid,
          includeBodies: !['0','false'].includes(query.bodies),
          includeWebSockets: !['0','false'].includes(query.websockets) });
      }
    }
    default: throw new Error('未知适配器操作');
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const reply = value => process.stdout.write(JSON.stringify(value) + '\n');
input.on('line', async line => {
  const { id, op, args } = JSON.parse(line);
  try { reply({ id, result: await run(op, args || {}) }); }
  catch (e) { reply({ id, error: e.message || String(e), status: e.status || 400 }); }
});
input.on('close', async () => {
  await Promise.allSettled([...running.keys()].map(id => stopCaptureForProfile(id)));
  await closeAll();
  await drainIcons();
  process.exit(0);
});

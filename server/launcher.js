import net from 'node:net';
import { dockBrowser, releaseIcon } from './dock-browser.js';
import path from 'node:path';
import fs from 'node:fs';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { profileDir, PROFILE_DIR } from './store.js';
import { Relay, normalizeUpstream } from './proxy-relay.js';
import { resolveEngine } from './engines.js';
import { uaPreview, applyIpLocale, nativeLocale } from './fingerprint.js';
import { checkProxy, checkDirectIp } from './ipcheck.js';
import { attachPatches } from './cdp-stealth.js';
import { PhysicalRoute } from './physical-route.js';
import { once } from 'node:events';

/** profileId -> 运行态 */
export const running = new Map();
const starting = new Map();
const closing = new Map();

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

let screenCache = null;
async function screenSize() {
  if (screenCache) return screenCache;
  screenCache = await new Promise((resolve) => {
    execFile('osascript', ['-e', 'tell application "Finder" to get bounds of window of desktop'], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve({ w: 1728, h: 1080 });
      const nums = String(stdout).split(',').map((n) => Number(n.trim()));
      resolve(nums.length === 4 && nums[2] ? { w: nums[2], h: nums[3] } : { w: 1728, h: 1080 });
    });
  });
  return screenCache;
}

/** 批量打开时把窗口摆成网格，不然十几个窗口全叠在一起没法用 */
async function gridPosition(index, grid) {
  const screen = await screenSize();
  const cols = Math.max(1, grid.cols);
  const rows = Math.max(1, Math.floor((screen.h - grid.originY) / (grid.height + grid.gapY)) || 1);
  const slot = index % (cols * rows);
  const col = slot % cols;
  const row = Math.floor(slot / cols);
  return {
    x: Math.round(grid.originX + col * (grid.width + grid.gapX)),
    y: Math.round(grid.originY + row * (grid.height + grid.gapY)),
    w: grid.width,
    h: grid.height,
  };
}

/**
 * 启动前同步 Chromium 用户数据目录下的 Default/Preferences 语言偏好。
 * 一旦环境打开过一次，Chromium 会把当时的 accept_languages 持久化到 Preferences；
 * 如果后续按出口 IP 切换了语言却不更新该文件，HTTP 请求头 Accept-Language 与 navigator.languages 仍会发旧语言。
 */
export function syncProfilePreferences(dir, fp) {
  const defaultDir = path.join(dir, 'Default');
  const prefFile = path.join(defaultDir, 'Preferences');
  fs.mkdirSync(defaultDir, { recursive: true });

  let prefs = {};
  if (fs.existsSync(prefFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prefs = parsed;
    } catch {
      return;
    }
  }

  const accept = String(fp.acceptLang || fp.lang || 'en-US')
    .split(',')
    .map((s) => s.trim().split(';')[0])
    .filter(Boolean)
    .join(',');
  if (!accept) return;

  prefs.intl = {
    ...(prefs.intl && typeof prefs.intl === 'object' ? prefs.intl : {}),
    accept_languages: accept,
    selected_languages: accept,
  };

  const tmp = `${prefFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(prefs), { mode: 0o600 });
    fs.renameSync(tmp, prefFile);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function buildArgs(profile, engine, ctx) {
  const fp = profile.fingerprint;
  const args = [
    `--user-data-dir=${profileDir(profile.id)}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--no-service-autorun',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    // 不加这个，macOS 每开一个环境都会弹钥匙串授权框
    '--use-mock-keychain',
    `--window-size=${ctx.win.w},${ctx.win.h}`,
    `--window-position=${ctx.win.x},${ctx.win.y}`,
  ];

  const useHeadless = Boolean(ctx.headless || ctx.background);
  if (useHeadless) args.push('--headless=new');
  if (ctx.physicalRoute) {
    args.push(`--proxy-server=socks5://127.0.0.1:${ctx.relayPort}`,
      '--disable-quic',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost');
  } else if (ctx.relayPort) args.push(`--proxy-server=http://127.0.0.1:${ctx.relayPort}`);
  if (ctx.cdpPort) args.push(`--remote-debugging-port=${ctx.cdpPort}`);

  if (profile.deviceMode === 'native') {
    if (ctx.physicalRoute) args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    if (ctx.locale) args.push(`--lang=${ctx.locale.lang}`, `--accept-lang=${ctx.locale.acceptLang}`);
    args.push('--', ctx.deferStartUrl ? 'about:blank' : profile.startUrl || 'about:blank');
    return args;
  }
  if (engine.kind === 'fingerprint') {
    // 源码级指纹改造：种子决定 canvas / webgl / 音频 / 字体 / clientRects 噪声
    args.push(`--fingerprint=${fp.seed}`);
    args.push(`--fingerprint-platform=${fp.platform}`);
    if (fp.platformVersion) args.push(`--fingerprint-platform-version=${fp.platformVersion}`);
    args.push(`--fingerprint-brand=${fp.brand}`);
    if (fp.brandVersion) args.push(`--fingerprint-brand-version=${fp.brandVersion}`);
    if (fp.hardwareConcurrency) args.push(`--fingerprint-hardware-concurrency=${fp.hardwareConcurrency}`);
    if (fp.disableSpoofing?.length) args.push(`--disable-spoofing=${fp.disableSpoofing.join(',')}`);
    if (fp.webrtc === 'disabled' || ctx.physicalRoute) args.push('--disable-non-proxied-udp');
  } else {
    // 系统浏览器：只能做到这个程度，深度补丁靠 CDP 注入
    args.push(`--user-agent=${uaPreview(fp)}`);
    args.push('--disable-blink-features=AutomationControlled');
  }
  if (ctx.physicalRoute || (engine.kind === 'system' && fp.webrtc === 'disabled')) {
    args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
  }

  // 内核改了 WebGL 却没管 WebGPU：WebGL 报 "NVIDIA RTX 4060 / Direct3D11"，
  // WebGPU 却老实报 {vendor:"apple", architecture:"metal-3"} —— 自相矛盾，一查一个准。
  // 没有参数能改 WebGPU 的适配器信息，只能关掉适配器：navigator.gpu 还在，但
  // requestAdapter() 返回 null。这在真实世界很常见（老显卡、虚拟机、驱动不支持），
  // 比暴露 Apple GPU 安全得多。伪装成 macOS 时不用关 —— 那时报 apple 才是对的。
  if (fp.platform !== 'macos') args.push('--disable-features=WebGPUService');

  args.push(`--lang=${fp.lang}`);
  args.push(`--accept-lang=${fp.acceptLang}`);
  args.push(`--timezone=${fp.timezone}`);

  // 注意：ICU 默认 locale 不由 --lang 决定，见下面的 withAppleLanguages() 与 CDP setLocaleOverride

  if (fp.customArgs) {
    const extra = String(fp.customArgs).split(/\s+/).filter(Boolean);
    for (const arg of extra) {
      if (/^--?headless(?:=|$)/i.test(arg)) {
        if (ctx.explicitHeaded) {
          throw new Error('有界面启动与自定义 headless 参数冲突，请先移除自定义启动参数中的 headless 设置');
        }
        if (useHeadless && !['--headless', '--headless=new'].includes(arg.toLowerCase())) {
          throw new Error(ctx.background ? 'AI 后台启动与自定义 headless 参数冲突' : '无头模式与自定义 headless 参数冲突');
        }
      }
      if (ctx.physicalRoute && /^--?(?:proxy-[^=]+|no-proxy-server|host-resolver-rules|host-rules|enable-quic|force-webrtc-ip-handling-policy)(=|$)/i.test(arg)) {
        throw new Error('物理网卡直连与自定义网络启动参数冲突，请移除 ' + arg.split('=')[0]);
      }
      if (/^--?(user-data-dir|profile-directory|disk-cache-dir)(=|$)/i.test(arg)) {
        throw new Error('环境的数据和缓存目录由管理端分配，请移除自定义启动参数中的目录设置');
      }
    }
    args.push(...extra.filter((arg) => !(useHeadless && ['--headless', '--headless=new'].includes(arg.toLowerCase()))));
  }
  const startUrl = ctx.deferStartUrl ? 'about:blank' : profile.startUrl;
  if (startUrl) args.push('--', startUrl);
  return args;
}

/**
 * 修掉 macOS 上的 Intl 语言泄露。
 *
 * `--lang=en-US` 只改界面语言和 navigator.language，管不到 ICU 的默认 locale：
 * 中文系统上 Intl.DateTimeFormat().resolvedOptions().locale 仍然返回 zh-CN，
 * 月份名、货币名、时区名全渲染成中文 —— navigator.language 说 en-US、Intl 说 zh-CN，
 * 自相矛盾，BrowserScan 的 "Language mismatch" 扣分就是这个，CreepJS 也会记一笔。
 *
 * 只对我们自己打包的内核这么做 —— 系统 Chrome 的偏好域是用户自己的，不能碰（系统 Chrome 由 CDP setLocaleOverride 覆盖）。
 */
const langLock = { chain: Promise.resolve() };

function setAppleLanguages(bundleId, langs) {
  return new Promise((resolve) => {
    execFile('defaults', ['write', bundleId, 'AppleLanguages', '-array', ...langs], { timeout: 5000 }, (err) => {
      if (err) console.error(`[locale] 写入 ${bundleId} 失败，Intl 可能泄露系统语言: ${err.message}`);
      resolve();
    });
  });
}

function bundleIdOf(binPath) {
  const m = binPath.match(/^(.*\.app)\/Contents\/MacOS\//);
  if (!m) return '';
  try {
    return execFileSync('defaults', ['read', `${m[1]}/Contents/Info`, 'CFBundleIdentifier'], { timeout: 5000 })
      .toString().trim();
  } catch {
    return '';
  }
}

/**
 * 偏好域是按 bundle id 全局共享的，而每个 Chromium 进程在启动瞬间读一次。
 * 所以「写入 → 启动 → 等它读完」这三步必须串起来，否则并发打开两个不同语言的
 * 环境时，后写的值会串到先启动的进程里。
 */
function withAppleLanguages(engine, fp, spawnFn) {
  if (engine.kind !== 'fingerprint') return spawnFn();
  const bundleId = bundleIdOf(engine.path);
  if (!bundleId) return spawnFn();

  const langs = String(fp.acceptLang || fp.lang)
    .split(',')
    .map((s) => s.trim().split(';')[0])
    .filter(Boolean);
  if (!langs.length) return spawnFn();

  const run = langLock.chain.then(async () => {
    await setAppleLanguages(bundleId, langs);
    const result = await spawnFn();
    // 给子进程读完 NSUserDefaults 的时间，之后才允许下一个环境改写这个域
    await new Promise((r) => setTimeout(r, 700));
    return result;
  });
  langLock.chain = run.then(() => {}, () => {});
  return run;
}

export function isRunning(id) {
  const r = running.get(id);
  if (!r) return false;
  try {
    process.kill(r.pid, 0);
    return true;
  } catch {
    r.relay?.close();
    r.detachStealth?.();
    running.delete(id);
    releaseIcon(r.iconSession);
    return false;
  }
}

/**
 * 打开一个环境。
 * - 配置了上游代理时：先检测代理，不通则拒绝启动（除非显式 force），避免误用真实 IP 登店铺；
 * - 直连模式 / 物理网卡直连时：按实际走的本机出口检测当前 IP，自动对齐语言、Accept-Language、时区和 Geolocation 指纹。
 */
export async function launchProfile(profile, opts = {}) {
  if (closing.has(profile.id)) throw new Error('该环境正在关闭');
  if (starting.has(profile.id)) throw new Error('该环境正在启动');
  if (isRunning(profile.id)) throw new Error('该环境已经在运行中');

  const pending = startProfile(profile, opts);
  starting.set(profile.id, pending);
  try {
    return await pending;
  } finally {
    starting.delete(profile.id);
  }
}

async function startProfile(profile, opts) {
  const native = profile.deviceMode === 'native';
  const db = { settings: opts.settings };
  const engine = resolveEngine(opts.engineId || profile.engineId || (native ? 'system-chrome' : db.settings.defaultEngine));
  if (native && engine?.kind !== 'system') throw new Error('本机模式需要系统浏览器');
  if (!engine) throw new Error('没有可用的浏览器内核，请先到「内核管理」下载');

  const upstream = normalizeUpstream(profile.proxy);
  const isPhysical = Boolean(opts.physicalRoute);
  const relay = isPhysical ? new PhysicalRoute() : upstream ? new Relay(profile.proxy, profile.name) : null;
  let relayPort = 0;
  let ipInfo = null;
  let ipCheckFailed = false;
  const autoNative = native && profile.fingerprint?.autoLocale === true;
  let locale = null;
  let fp = native ? {} : { ...profile.fingerprint };
  let cdpPort = 0;
  let needCdpPatch = false;
  let deferStartUrl = false;
  let headless = false;
  let proc;
  let icon;

  try {
    if (relay) relayPort = await relay.listen();

    if (upstream) {
      try {
        ipInfo = await checkProxy(profile.proxy);
      } catch (err) {
        if (!opts.force) {
          throw new Error(`代理不可用，已阻止启动（避免用真实 IP 登录）：${err.message}`);
        }
        ipCheckFailed = true;
      }
    } else if (!opts.force && (!native || autoNative)) {
      try {
        ipInfo = isPhysical
          ? await checkProxy({ type: 'socks5', host: '127.0.0.1', port: relayPort }, 6000)
          : await checkDirectIp(6000);
      } catch {
        ipCheckFailed = true;
      }
    }

    if (autoNative) {
      locale = nativeLocale(ipInfo);
      fp = locale || {};
    } else if (ipInfo && !native) {
      fp = applyIpLocale(fp, ipInfo);
    }

    // 屏幕分辨率伪装和 Geolocation 覆盖都要靠 CDP，所以开着它们就必须有调试端口。
    const needScreenPatch = engine.kind === 'fingerprint' && fp.spoofScreen !== false && fp.screen?.w;
    const needGeoPatch = !native && Boolean(fp.geolocation);
    cdpPort = profile.automation || (!native && engine.kind === 'system') || needScreenPatch || needGeoPatch ? await freePort() : 0;
    needCdpPatch = Boolean(cdpPort && (native ? locale : engine.kind === 'system' || needScreenPatch || needGeoPatch));
    deferStartUrl = Boolean(needCdpPatch && profile.startUrl && profile.startUrl !== 'about:blank');

    const grid = { ...db.settings.windowGrid };
    if (profile.window?.width) {
      grid.width = profile.window.width;
      grid.height = profile.window.height;
    }
    const requestedHeadless = opts.background || (opts.headless ?? Boolean(profile.headless));
    const win = requestedHeadless
      ? { x: 0, y: 0, w: grid.width, h: grid.height }
      : await gridPosition(opts.index || 0, grid);

    const dir = profileDir(profile.id);
    fs.mkdirSync(dir, { recursive: true });
    if (!native) syncProfilePreferences(dir, fp);

    const args = buildArgs({ ...profile, fingerprint: fp }, engine, {
      relayPort,
      locale,
      cdpPort,
      win,
      physicalRoute: isPhysical,
      background: opts.background,
      headless: requestedHeadless,
      explicitHeaded: opts.headless === false,
      deferStartUrl,
    });
    headless = args.some((arg) => /^--headless(?:=|$)/i.test(arg));
    icon = headless ? { path: engine.path } : await dockBrowser(engine.path, profile);
    const executable = icon.path;
    const childEnv = { ...process.env };
    if (fp.timezone) childEnv.TZ = fp.timezone;

    proc = await withAppleLanguages(engine, fp, async () => {
      const child = spawn(executable, args, { stdio: 'ignore', detached: false, env: childEnv });
      child.once('exit', () => releaseIcon(icon.session));
      await once(child, 'spawn');
      return child;
    });
    if (isPhysical) {
      relay.onExit = () => proc.kill();
      if (relay.exited) {
        proc.kill();
        throw new Error('物理网卡直连服务已停止');
      }
    }
    if (proc.exitCode !== null || proc.signalCode !== null) throw new Error('浏览器进程启动后立即退出');
  } catch (err) {
    relay?.close();
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) await releaseIcon(icon?.session);
    throw err;
  }

  const state = {
    pid: proc.pid,
    background: Boolean(opts.background),
    headless,
    proc,
    relay,
    relayPort,
    cdpPort,
    engineId: engine.id,
    engineName: engine.name,
    startedAt: Date.now(),
    ipInfo,
    detachStealth: null,
    iconSession: icon.session,
    settingsWarning: [
      icon.warning,
      autoNative && !locale && '未获得有效出口地区，使用浏览器和系统的区域设置',
      !native && ipCheckFailed && fp.autoLocale !== false && '未能检测出口 IP，沿用现有语言、时区和位置',
    ].filter(Boolean).join('；'),
  };
  running.set(profile.id, state);

  proc.on('exit', () => {
    const cur = running.get(profile.id);
    if (cur && cur.pid === proc.pid) {
      cur.relay?.close();
      cur.detachStealth?.();
      running.delete(profile.id);
    }
  });
  proc.on('error', () => {
    relay?.close();
    running.delete(profile.id);
  });

  if (needCdpPatch) {
    // Native mode uses an already authorized connection only, without any device scripts.
    const mode = native ? 'locale' : engine.kind === 'system' ? 'full' : 'screen';
    try {
      const detach = await attachPatches(cdpPort, fp, native ? '' : uaPreview(fp), mode, deferStartUrl ? profile.startUrl : '');
      if (running.get(profile.id) === state) state.detachStealth = detach;
      else detach();
    } catch (err) {
      state.settingsWarning = '部分浏览器设置未能应用';
      console.error(`[patch] ${profile.name}: ${err.message}`);
    }
  }

  return {
    pid: proc.pid,
    cdpPort,
    relayPort,
    engine: engine.name,
    settingsWarning: state.settingsWarning,
    headless,
    ipInfo,
    fingerprint: {
      lang: fp.lang,
      acceptLang: fp.acceptLang,
      timezone: fp.timezone,
      ...(fp.geolocation ? { geolocation: fp.geolocation } : {}),
    },
  };
}

export async function closeProfile(id) {
  if (closing.has(id)) return closing.get(id);
  const pending = stopProfile(id);
  closing.set(id, pending);
  try {
    return await pending;
  } finally {
    closing.delete(id);
  }
}

async function stopProfile(id) {
  await starting.get(id)?.catch(() => {});
  const r = running.get(id);
  if (!r) return { ok: false, message: '环境未在运行' };

  try {
    process.kill(r.pid, 'SIGTERM');
  } catch {
    /* 进程已经没了 */
  }

  // 给 Chromium 一点时间把 cookie / localStorage 落盘，硬杀会丢登录态
  await new Promise((resolve) => setTimeout(resolve, 1500));
  try {
    if (running.get(id) === r) process.kill(r.pid, 'SIGKILL');
  } catch {
    /* 已正常退出 */
  }

  r.relay?.close();
  r.detachStealth?.();
  running.delete(id);
  await releaseIcon(r.iconSession);
  return { ok: true };
}

export async function closeAll() {
  const ids = new Set([...running.keys(), ...starting.keys(), ...closing.keys()]);
  const results = await Promise.all([...ids].map(closeProfile));
  return results.filter((result) => result.ok).length;
}

/**
 * 管理端重启后，之前开着的浏览器还活着但没人管了。
 * 用 user-data-dir 把它们认领回来，避免「明明开着却显示未运行」。
 */
export function adoptOrphans() {
  return new Promise((resolve) => {
    execFile('ps', ['-axo', 'pid=,command='], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(0);
      let adopted = 0;
      for (const line of String(stdout).split('\n')) {
        const m = line.match(/^\s*(\d+)\s+(.*)$/);
        if (!m) continue;
        const [, pid, cmd] = m;
        // 只认主进程：渲染进程也带 user-data-dir，但它们有 --type=
        if (cmd.includes('--type=')) continue;
        const dirMatch = cmd.match(new RegExp(`--user-data-dir=${escapeRe(PROFILE_DIR)}/([\\w-]+)`));
        if (!dirMatch) continue;
        const profileId = dirMatch[1];
        if (running.has(profileId)) continue;
        const portMatch = cmd.match(/--remote-debugging-port=(\d+)/);
        let cdpPort = portMatch ? Number(portMatch[1]) : 0;
        if (portMatch?.[1] === '0') {
          try {
            const file = path.join(profileDir(profileId), 'DevToolsActivePort');
            const [port, browser] = fs.readFileSync(file, 'utf8').split('\n');
            if (browser?.startsWith('/devtools/browser/') && +port > 0 && +port <= 65535) cdpPort = +port;
          } catch { /* 端口文件可能尚未生成 */ }
        }
        running.set(profileId, {
          pid: Number(pid),
          proc: null,
          relay: null,
          relayPort: 0,
          cdpPort,
          engineId: '',
          engineName: '（重启前已打开）',
          startedAt: 0,
          ipInfo: null,
          adopted: true,
          headless: /(?:^|\s)--headless(?:=|\s|$)/i.test(cmd),
        });
        adopted += 1;
      }
      resolve(adopted);
    });
  });
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function runtimeInfo(id) {
  const r = running.get(id);
  if (!r) return null;
  return {
    pid: r.pid,
    startedAt: r.startedAt,
    cdpPort: r.cdpPort,
    engineName: r.engineName,
    adopted: !!r.adopted,
    background: !!r.background,
    headless: !!r.headless,
    settingsWarning: r.settingsWarning || '',
    traffic: r.relay?.stats ? { up: r.relay.stats.up, down: r.relay.stats.down, errors: r.relay.stats.errors, lastError: r.relay.stats.lastError } : null,
  };
}

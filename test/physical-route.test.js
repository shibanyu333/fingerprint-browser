import test from 'node:test';
import assert from 'node:assert/strict';
import { buildArgs } from '../server/launcher.js';
import { buildFingerprint } from '../server/fingerprint.js';

const profile = { id: 'test', fingerprint: buildFingerprint({ webrtc: 'real' }) };
const win = { x: 0, y: 0, w: 800, h: 600 };

test('physical routing uses a single SOCKS endpoint and resolves names there on both engines', () => {
  for (const kind of ['system', 'fingerprint']) {
    const args = buildArgs(profile, { kind }, { win, relayPort: 12345, physicalRoute: true });
    assert.deepEqual(args.filter((a) => a.startsWith('--proxy-server')), ['--proxy-server=socks5://127.0.0.1:12345']);
    assert.ok(args.includes('--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'));
    assert.ok(args.includes('--disable-quic'));
    assert.ok(args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
  }
});

test('system settings and existing upstream relays keep their original network arguments', () => {
  const system = buildArgs(profile, { kind: 'system' }, { win });
  const upstream = buildArgs(profile, { kind: 'system' }, { win, relayPort: 12345 });
  assert.ok(!system.some((a) => a.startsWith('--proxy-server')));
  assert.ok(upstream.includes('--proxy-server=http://127.0.0.1:12345'));
  assert.ok(!upstream.some((a) => a.startsWith('--host-resolver-rules')));
});

test('conflicting custom switches cannot override the physical route', () => {
  for (const customArgs of ['--no-proxy-server', '--proxy-pac-url=http://localhost/test', '--proxy-bypass-list=*']) {
    const edited = { ...profile, fingerprint: { ...profile.fingerprint, customArgs } };
    assert.throws(() => buildArgs(edited, { kind: 'system' }, { win, relayPort: 12345, physicalRoute: true }), /冲突/);
  }
});

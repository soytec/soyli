import { expect, test } from 'bun:test';
import { WEBRTC_REMOVAL, nappletPrelude } from '../prelude.ts';
import { DOMAIN_METADATA, RUNTIME_DOMAINS, describeDomain } from '../capabilities.ts';

test('interim WebRTC removal pins every RTC global and vendor alias as undefined', () => {
  const realm: Record<string, unknown> = {
    RTCPeerConnection: class {},
    RTCDataChannel: class {},
    RTCSessionDescription: class {},
    RTCIceCandidate: class {},
    webkitRTCPeerConnection: class {},
    MessageChannel: class {},
  };
  new Function('globalThis', WEBRTC_REMOVAL)(realm);
  for (const name of [
    'RTCPeerConnection',
    'RTCDataChannel',
    'RTCSessionDescription',
    'RTCIceCandidate',
    'webkitRTCPeerConnection',
    'mozRTCPeerConnection',
    'mozRTCIceCandidate',
  ]) {
    expect(realm[name]).toBeUndefined();
    const descriptor = Object.getOwnPropertyDescriptor(realm, name)!;
    expect(descriptor.writable).toBe(false);
    expect(descriptor.configurable).toBe(false);
    expect(() => {
      'use strict';
      realm[name] = class {};
    }).toThrow();
    expect(Reflect.deleteProperty(realm, name)).toBe(false);
  }
  expect(realm.MessageChannel).toBeFunction();
});

test('the bootstrap removes WebRTC first and leaves all messaging, including SHELL, to the port shim', () => {
  const prelude = nappletPrelude('/*shim*/');
  expect(prelude.indexOf(WEBRTC_REMOVAL)).toBe(0);
  expect(prelude.indexOf('/*shim*/')).toBeGreaterThan(WEBRTC_REMOVAL.length - 1);
  // Installation now includes an explicit experimental adapter function. Execute
  // the generated bootstrap instead of assuming its argument is one-line JSON.
  let installed: { domains: string[]; toolProfile: unknown; resourceProfile?: unknown; mouseCapture?: unknown } | undefined;
  const realm = { NappletShimPrelude: { install: (options: typeof installed) => { installed = options; } } };
  new Function('globalThis', 'window', prelude)(realm, { napplet: { config: {} } });
  expect(installed!.domains).toContain('shell');
  expect(installed!.domains).not.toContain('fips');
  expect(installed!.toolProfile).toBeFunction();
  expect(installed!.resourceProfile).toBeUndefined();
  expect(installed!.mouseCapture).toBeUndefined();
  expect(prelude).toContain('installNappletRealmLock');
  expect(prelude).not.toContain('soyFips');
  expect(prelude).not.toContain('soyMouse');
  expect(prelude).not.toContain('postMessage');
  expect(prelude).not.toContain("addEventListener('message'");
});

test('capability metadata covers all runtime domains and gracefully falls back for unknown IDs', () => {
  expect(RUNTIME_DOMAINS).toContain('count');
  for (const domain of RUNTIME_DOMAINS) {
    expect(DOMAIN_METADATA[domain]).toBeDefined();
    expect(describeDomain(domain)).toMatchObject({ id: domain, supported: true });
  }
  expect(describeDomain('inc')).toMatchObject({ id: 'inc', supported: false });
  expect(describeDomain('custom-experimental')).toEqual({
    id: 'custom-experimental',
    label: 'custom-experimental',
    summary: 'Capability domain "custom-experimental"',
    supported: false,
  });
});

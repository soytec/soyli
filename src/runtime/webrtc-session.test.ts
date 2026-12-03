import { test, expect } from 'bun:test';
import { PrivateKeySigner } from '@contextvm/sdk/signer';
import { NappletWebrtc, resolveSignalingRelays } from './webrtc-session.ts';

function fixture() {
  const events: any[] = [];
  const rtc: any = new NappletWebrtc(
    new PrivateKeySigner(),
    'fixture',
    [],
    (m) => events.push(m),
    async () => true,
  );
  const s: any = {
    id: 's',
    request: { scope: { type: 'room', room: 'test' }, channel: 'game', ordered: true },
    wire: 'test',
    nonce: 'local',
    self: 'f'.repeat(64),
    peers: new Map(),
    seen: new Set(),
    retired: new Set(),
    state: 'open',
    config: {},
    signals: 0,
    signalWindow: Date.now(),
    sendWindow: Date.now(),
    sent: 0,
    sentBytes: 0,
    pool: { disconnect: async () => {} },
  };
  rtc.sessions.set('s', s);
  rtc.publish = async () => {};
  const peer = (key: string, binary = true) => {
    const sent: any[] = [];
    const channel: any = {
      label: 'game',
      ordered: true,
      maxRetransmits: null,
      maxPacketLifeTime: null,
      readyState: 'open',
      bufferedAmount: 0,
      send: (data: unknown) => sent.push(data),
      close() {
        this.readyState = 'closed';
      },
    };
    const p: any = {
      pc: { close() {}, connectionState: 'connected' },
      nonce: key,
      binary,
      joined: false,
      outbound: [],
      outboundBytes: 0,
      window: Date.now(),
      received: 0,
      bytes: 0,
    };
    s.peers.set(key, p);
    rtc.channel(s, key, p, channel);
    channel.onopen();
    return { p, channel, sent };
  };
  return { rtc, s, events, peer };
}
test('broadcast preflights every peer; unsupported bytes and QUEUE_FULL cannot send to any peer', async () => {
  const f = fixture(),
    a = f.peer('a'),
    b = f.peer('b', false);
  try {
    await expect(
      f.rtc.handle({ type: 'webrtc.sendBytes', sessionId: 's', bytes: 'AA==' }),
    ).rejects.toThrow('unsupported');
    expect(a.sent).toEqual([]);
    expect(b.sent).toEqual([]);
    b.p.binary = true;
    b.channel.bufferedAmount = 262144;
    await expect(
      f.rtc.handle({ type: 'webrtc.send', sessionId: 's', payload: '😀' }),
    ).rejects.toThrow('QUEUE_FULL');
    expect(a.sent).toEqual([]);
    expect(b.sent).toEqual([]);
    b.channel.bufferedAmount = 0;
    await f.rtc.handle({ type: 'webrtc.sendBytes', sessionId: 's', bytes: 'AA==' });
    expect(a.sent[0]).toEqual(new Uint8Array([0]));
    expect(b.sent).toEqual(a.sent);
    a.channel.onmessage({ data: '"AA=="' });
    a.channel.onmessage({ data: new Uint8Array([0]).buffer });
    expect(f.events.slice(-2).map((m) => m.event)).toEqual([
      { type: 'message', sessionId: 's', from: 'a', payload: 'AA==' },
      { type: 'bytes', sessionId: 's', from: 'a', bytes: 'AA==' },
    ]);
  } finally {
    f.rtc.close();
  }
});
test('peer failure discards only that queue; stale callbacks cannot deliver after departure or teardown', async () => {
  const f = fixture(),
    a = f.peer('a'),
    b = f.peer('b');
  const stale = a.channel.onmessage;
  a.channel.send = () => {
    throw new DOMException('Gone', 'InvalidStateError');
  };
  await f.rtc.handle({ type: 'webrtc.send', sessionId: 's', payload: { from: 'spoof' } });
  expect(f.s.peers.has('a')).toBe(false);
  expect(f.s.peers.has('b')).toBe(true);
  expect(b.sent).toEqual(['{"from":"spoof"}']);
  const count = f.events.length;
  stale({ data: '{"from":"a"}' });
  expect(f.events).toHaveLength(count);
  b.channel.onmessage({ data: 'x'.repeat(16385) });
  expect(f.s.peers.size).toBe(0);
  expect(f.s.state).toBe('connecting');
  f.rtc.close();
  stale({ data: '{}' });
  expect(f.events.at(-1).event.type).toBe('closed');
});
test('authenticated host hello gates legacy bytes and late-join delivery; forged identities are rejected', async () => {
  const f = fixture(),
    remote = new PrivateKeySigner(),
    key = await remote.getPublicKey();
  // No browser doubles for authentication: signatures are real Nostr signatures.
  const old = globalThis.RTCPeerConnection;
  (globalThis as any).RTCPeerConnection = class {
    close() {}
  };
  const hello = async (rt?: unknown, nonce = 'remote') =>
    remote.signEvent({
      pubkey: key,
      kind: 25050,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['d', 'test']],
      content: JSON.stringify({
        v: 'soy-rtc/1',
        wire: 'test',
        nonce,
        type: 'hello',
        ...(rt ? { realtime: rt } : {}),
      }),
    });
  try {
    const event = JSON.parse(JSON.stringify(await hello()));
    await f.rtc.receive(f.s, { ...event, pubkey: 'a'.repeat(64) });
    expect(f.s.peers.size).toBe(0);
    await f.rtc.receive(f.s, event);
    expect(f.s.peers.get(key).binary).toBe(false);
    const rt = {
      profile: 'soy-rtc/realtime-1',
      bytes: true,
      ordered: false,
      maxRetransmits: 0,
      maxPayloadBytes: 16384,
    };
    await f.rtc.receive(f.s, await hello(rt, 'incompatible'));
    expect(f.s.peers.get(key).nonce).toBe('remote');
    await f.rtc.receive(f.s, await hello({ ...rt, ordered: true, maxRetransmits: null }, 'new'));
    expect(f.s.peers.get(key).binary).toBe(true);
    // A replay with a new event ID still cannot restore a retired incarnation.
    f.s.seen.clear();
    await f.rtc.receive(f.s, event);
    expect(f.s.peers.get(key).nonce).toBe('new');
  } finally {
    f.rtc.close();
    globalThis.RTCPeerConnection = old;
  }
});

test('a retired negotiation failure cannot remove the replacement peer incarnation', () => {
  const f = fixture(),
    old = f.peer('a');
  f.rtc.removePeer(f.s, 'a', old.p);
  const current = f.peer('a');
  f.rtc.removePeer(f.s, 'a', old.p);
  expect(f.s.peers.get('a')).toBe(current.p);
  expect(current.channel.readyState).toBe('open');
  f.rtc.close();
});

test('resolveSignalingRelays filters non-ephemeral relays, validates public hints, and preserves loopback isolation', () => {
  // Merges up to 4 validated public hints while rejecting loopback, LAN, invalid, and non-ephemeral relays.
  expect(
    resolveSignalingRelays(
      ['wss://relay.napplet.soy', 'wss://relay.nos.social', 'wss://relay.nostr.wirednet.jp'],
      [
        'ws://127.0.0.1:19347',
        'wss://192.168.1.5',
        'wss://router.local',
        'http://not-a-relay.example',
        'wss://purplepag.es',
        'wss://relay.nos.social',
        'wss://nos.lol',
        'wss://relay.damus.io',
        'wss://relay.primal.net',
        'wss://relay.nostr.net',
        'wss://nostr.mom',
      ],
    ),
  ).toEqual([
    'wss://relay.napplet.soy/',
    'wss://nos.lol/',
    'wss://relay.damus.io/',
    'wss://relay.primal.net/',
    'wss://relay.nostr.net/',
  ]);

  // Isolated loopback hosts never dial public hinted relays.
  expect(
    resolveSignalingRelays(['ws://127.0.0.1:41234'], ['wss://nos.lol', 'wss://relay.damus.io']),
  ).toEqual(['ws://127.0.0.1:41234/']);

  // Falls back to the configured relay if every configured relay is non-ephemeral and no valid hints exist.
  expect(resolveSignalingRelays(['wss://relay.nos.social'])).toEqual(['wss://relay.nos.social/']);
  // Drops non-ephemeral configured relay once a valid ephemeral hint is available.
  expect(resolveSignalingRelays(['wss://relay.nos.social'], ['wss://nos.lol'])).toEqual([
    'wss://nos.lol/',
  ]);
});

test('webrtc.open ignores unknown proposal fields, honors signaling.relays hints, and reports used relays', async () => {
  const events: any[] = [];
  const old = globalThis.RTCPeerConnection;
  (globalThis as any).RTCPeerConnection = class {
    createDataChannel(_label: string, init: any) {
      return { ordered: init?.ordered ?? true, maxRetransmits: init?.maxRetransmits ?? null };
    }
    close() {}
  };
  const rtc: any = new NappletWebrtc(
    new PrivateKeySigner(),
    'bbb5dda0e15567979f0543407bdc2033d6f0bbb30f72512a981cfdb2f09e2747:35129:doodleduo',
    ['wss://relay.napplet.soy', 'wss://relay.nos.social'],
    (m) => events.push(m),
    async () => true,
  );
  // Prevent live network activity from setTimeout(start) in unit test.
  rtc.start = async () => {};
  try {
    const result: any = await rtc.handle({
      type: 'webrtc.open',
      request: {
        scope: {
          type: 'room',
          room: '5052a15ff704c072a755ee855bc7977b7045c9dcf577cd9f0adb3965db19e3e1',
        },
        channel: 'doodleduo',
        protocol: 'doodleduo/1',
        identity: 'account',
        admission: 'napplet',
        signaling: {
          relays: ['wss://nos.lol', 'ws://127.0.0.1:9999', 'wss://relay.nos.social'],
          futureHint: true,
        },
      },
    });
    expect(result.session.channel).toBe('doodleduo');
    expect(result.session.protocol).toBe('doodleduo/1');
    expect(result.session.signaling).toEqual({
      relays: ['wss://relay.napplet.soy/', 'wss://nos.lol/'],
    });
    expect(result.session.identity).toBeUndefined();
    expect(result.session.admission).toBeUndefined();
    // Confirm soy-rtc/1 wire hash parity with kernl/Myco for <author>:35129:<d>.
    const session = rtc.sessions.get(result.session.id);
    expect(session.wire.slice(0, 16)).toBe('678459d4b465e1ec');
  } finally {
    rtc.close();
    globalThis.RTCPeerConnection = old;
  }
});

test('transient offer and answer publish failures do not tear down peer incarnations', async () => {
  const f = fixture();
  const remote = new PrivateKeySigner();
  const remoteKey = await remote.getPublicKey();
  // Force local peer (s.self) to be the offerer: remoteKey > s.self.
  f.s.self = '0'.repeat(64);
  const old = globalThis.RTCPeerConnection;
  (globalThis as any).RTCPeerConnection = class {
    iceGatheringState = 'complete';
    localDescription = { sdp: 'v=0-offer' };
    remoteDescription: any = null;
    createDataChannel() {
      return {
        label: 'game',
        ordered: true,
        maxRetransmits: null,
        maxPacketLifeTime: null,
        close() {},
      };
    }
    async createOffer() {
      return { type: 'offer', sdp: 'v=0-offer' };
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0-answer' };
    }
    async setLocalDescription(desc: any) {
      this.localDescription = desc;
    }
    async setRemoteDescription(desc: any) {
      this.remoteDescription = desc;
    }
    addEventListener() {}
    removeEventListener() {}
    close() {}
  };
  f.rtc.publish = async () => {
    throw new Error('Relay rejected publish');
  };
  try {
    const hello = await remote.signEvent({
      pubkey: remoteKey,
      kind: 25050,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['d', 'test']],
      content: JSON.stringify({
        v: 'soy-rtc/1',
        wire: 'test',
        nonce: 'remote-offer-test',
        type: 'hello',
      }),
    });
    await f.rtc.receive(f.s, hello);
    const peer = f.s.peers.get(remoteKey);
    expect(peer).toBeDefined();
    await peer.chain;
    // Peer stays alive with cached offer so the 2s retry loop can resend it.
    expect(f.s.peers.get(remoteKey)).toBe(peer);
    expect(peer.offer).toBe('v=0-offer');

    // Now test the answerer path: remoteKey < s.self.
    f.s.peers.clear();
    f.s.seen.clear();
    f.s.self = 'f'.repeat(64);
    const hello2 = await remote.signEvent({
      pubkey: remoteKey,
      kind: 25050,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['d', 'test']],
      content: JSON.stringify({
        v: 'soy-rtc/1',
        wire: 'test',
        nonce: 'remote-answer-test',
        type: 'hello',
      }),
    });
    await f.rtc.receive(f.s, hello2);
    const answerPeer = f.s.peers.get(remoteKey);
    expect(answerPeer).toBeDefined();
    // Deliver encrypted offer to trigger answer creation + failing publish.
    const rawOffer = JSON.stringify({
      v: 'soy-rtc/1',
      wire: 'test',
      nonce: 'remote-answer-test',
      to: 'local',
      type: 'offer',
      sdp: 'v=0-remote-offer',
    });
    f.rtc.signer = {
      ...f.rtc.signer,
      nip44: {
        decrypt: async () => rawOffer,
        encrypt: async () => rawOffer,
      },
    };
    const offerEvent = await remote.signEvent({
      pubkey: remoteKey,
      kind: 25050,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['d', 'test'],
        ['p', f.s.self],
      ],
      content: 'ciphertext',
    });
    await f.rtc.receive(f.s, offerEvent);
    await answerPeer.chain;
    expect(f.s.peers.get(remoteKey)).toBe(answerPeer);
    expect(answerPeer.answer).toBe('v=0-answer');
  } finally {
    f.rtc.close();
    globalThis.RTCPeerConnection = old;
  }
});

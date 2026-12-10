import { test, expect } from 'bun:test';
import { base64 } from '@scure/base';
import { attachNappletHost, type NappletRevocation } from '../host.ts';
import type { NappletMedia } from '../media-session.ts';
import { fakeNappletFrame, withGlobals } from '../host-test-support.ts';

const base = {
  manifestId: 'a'.repeat(64),
  relays: [],
  pubkey: null,
  prompt() {},
  files() {},
};

test('NAP traffic is bound to the hello port and replies never use the frame Window', () => {
  const napplet = fakeNappletFrame();
  const restore = withGlobals({ window: napplet.window, localStorage: {} });
  const revoked: NappletRevocation[] = [];
  const host = attachNappletHost({
    ...base,
    frame: napplet.frame,
    identity: 'port-test',
    revoked: (reason) => revoked.push(reason),
  });
  try {
    // Before the handoff there is no channel; nothing can be delivered.
    host.updateIdentity('b'.repeat(64));
    expect(napplet.sent).toEqual([]);
    // Other frames' window-level traffic is not this napplet's concern.
    napplet.post({ type: 'napplet.hello' }, { source: {}, ports: [{}] });
    napplet.post({ type: 'identity.getPublicKey', id: 'other' }, { source: {} });
    expect(revoked).toEqual([]);
    napplet.hello();
    napplet.load();
    napplet.deliver({ type: 'identity.getPublicKey', id: 'bound' });
    expect(napplet.sent).toEqual([
      { type: 'identity.getPublicKey.result', id: 'bound', pubkey: 'b'.repeat(64) },
    ]);
    napplet.deliver({ type: 'shell.ready' });
    expect(napplet.sent.map((m) => m.type)).toContain('shell.init');
    expect(revoked).toEqual([]);
  } finally {
    host.close();
    restore();
  }
  // Closing without evidence tears the port down without reporting a revocation.
  expect(napplet.port.closed).toBe(true);
  expect(napplet.listening()).toBe(0);
  expect(revoked).toEqual([]);
});

for (const [name, evidence, reason] of [
  [
    'any later window-level message',
    (napplet: ReturnType<typeof fakeNappletFrame>) =>
      napplet.post({ type: 'identity.getPublicKey', id: 'legacy' }),
    'window-message',
  ],
  [
    'a second hello',
    (napplet: ReturnType<typeof fakeNappletFrame>) => napplet.hello(),
    'second-hello',
  ],
  [
    'a second load',
    (napplet: ReturnType<typeof fakeNappletFrame>) => {
      napplet.load();
      napplet.load();
    },
    'second-load',
  ],
  [
    'a failed port',
    (napplet: ReturnType<typeof fakeNappletFrame>) => napplet.port.onmessageerror?.(),
    'port-closed',
  ],
] as const) {
  test(`replacement evidence (${name}) closes the port and revokes every grant once`, () => {
    const napplet = fakeNappletFrame();
    const restore = withGlobals({ window: napplet.window, localStorage: {} });
    const revoked: NappletRevocation[] = [];
    let configuration: unknown = 'unset';
    const host = attachNappletHost({
      ...base,
      frame: napplet.frame,
      identity: 'revocation-test',
      configuration: (value) => (configuration = value),
      revoked: (value) => revoked.push(value),
    });
    try {
      napplet.hello();
      napplet.deliver({ type: 'identity.getPublicKey', id: 'before' });
      expect(napplet.sent).toHaveLength(1);
      evidence(napplet);
      expect(revoked).toEqual([reason]);
      expect(napplet.port.closed).toBe(true);
      expect(napplet.listening()).toBe(0);
      expect(configuration).toBeNull();
      // A port that was transferred out of the document has no surviving authority.
      napplet.port.closed = false;
      napplet.deliver({ type: 'identity.getPublicKey', id: 'after' });
      expect(napplet.sent).toHaveLength(1);
      napplet.hello();
      evidence(napplet);
      host.close();
      expect(revoked).toEqual([reason]);
    } finally {
      host.close();
      restore();
    }
  });
}

test('the bootstrap handoff must be the first frame message and carry exactly one port', () => {
  const cases: Array<[string, (napplet: ReturnType<typeof fakeNappletFrame>) => void]> = [
    ['NAP before hello', (n) => n.post({ type: 'identity.getPublicKey', id: 'early' })],
    ['hello without a port', (n) => n.post({ type: 'napplet.hello' })],
    ['hello with two ports', (n) => n.post({ type: 'napplet.hello' }, { ports: [n.port, {}] })],
    [
      'hello from a real origin',
      (n) => n.post({ type: 'napplet.hello' }, { origin: 'https://evil.example', ports: [n.port] }),
    ],
    ['malformed data', (n) => n.post(null)],
  ];
  for (const [name, attempt] of cases) {
    const napplet = fakeNappletFrame();
    const restore = withGlobals({ window: napplet.window, localStorage: {} });
    const revoked: NappletRevocation[] = [];
    const host = attachNappletHost({
      ...base,
      frame: napplet.frame,
      identity: 'handoff-test',
      revoked: (reason) => revoked.push(reason),
    });
    try {
      attempt(napplet);
      expect({ name, revoked }).toEqual({ name, revoked: ['invalid-hello'] });
      napplet.hello();
      napplet.deliver({ type: 'identity.getPublicKey', id: 'late' });
      expect(napplet.sent).toEqual([]);
    } finally {
      host.close();
      restore();
    }
  }
});

test('media reports are port/account bound without SHELL and cannot exhaust lifecycle commands', () => {
  const napplet = fakeNappletFrame();
  const restore = withGlobals({ window: napplet.window, localStorage: {} });
  const sent = napplet.sent;
  let media: NappletMedia | null = null;
  const host = attachNappletHost({
    ...base,
    frame: napplet.frame,
    identity: 'media-test',
    media(value) {
      media = value;
    },
  });
  napplet.hello();
  const deliver = napplet.deliver;
  const create = (id: string) => {
    deliver({
      type: 'media.session.create',
      id,
      owner: 'napplet',
      capabilities: ['pause', 'stop'],
    });
    return sent.find((m) => m.id === id)?.sessionId;
  };
  try {
    const sessionId = create('first');
    expect(sessionId).toBeString();
    // Another frame's window-level message carries no napplet authority.
    napplet.post({ type: 'media.state', sessionId, status: 'playing' }, { source: {} });
    expect(media!.getSnapshot()[0].status).toBe('stopped');
    deliver({ type: 'media.state', sessionId, status: 'playing' });
    expect(media!.getSnapshot()[0].status).toBe('playing');
    host.updateIdentity('b'.repeat(64));
    expect(sent).toContainEqual({ type: 'media.command', sessionId, action: 'stop' });
    deliver({ type: 'media.state', sessionId, status: 'playing' });
    expect(media!.getSnapshot()).toEqual([]);
    const replacement = create('replacement');
    expect(replacement).toBeString();
    for (let i = 0; i < 500; i++)
      deliver({ type: 'media.state', sessionId: replacement, status: 'playing', position: i });
    deliver({ type: 'media.session.destroy', sessionId: replacement });
    expect(media!.getSnapshot()).toEqual([]);
    expect(create('after-flood')).toBeString();
    expect(sent.some((m) => m.type === 'shell.init')).toBe(false);
    host.close();
    const count = sent.length;
    create('closed');
    expect(sent).toHaveLength(count);
  } finally {
    host.close();
    restore();
  }
});

test('retiring an account aborts resources and suppresses late replies even when request IDs are reused', async () => {
  const napplet = fakeNappletFrame();
  const sent = napplet.sent;
  const requests: { signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  const restore = withGlobals({
    window: napplet.window,
    localStorage: {},
    fetch: (_: unknown, init: RequestInit) =>
      new Promise<Response>((resolve) => requests.push({ signal: init.signal!, resolve })),
  });
  const host = attachNappletHost({ ...base, frame: napplet.frame, identity: 'verified-napplet' });
  napplet.hello();
  const deliver = napplet.deliver;
  try {
    host.updateIdentity('b'.repeat(64));
    expect(sent).toEqual([{ type: 'identity.changed', pubkey: 'b'.repeat(64) }]);
    deliver({ type: 'identity.getPublicKey', id: 'before-ready' });
    expect(sent.at(-1)).toEqual({
      type: 'identity.getPublicKey.result',
      id: 'before-ready',
      pubkey: 'b'.repeat(64),
    });
    deliver({ type: 'resource.bytes', id: 'reused', url: 'https://assets.example/file' });
    await Bun.sleep(0);
    expect(requests).toHaveLength(1);
    host.updateIdentity('c'.repeat(64));
    expect(requests[0].signal.aborted).toBe(true);
    expect(sent.slice(-2)).toMatchObject([
      { type: 'resource.bytes.error', id: 'reused' },
      { type: 'identity.changed', pubkey: 'c'.repeat(64) },
    ]);
    host.updateIdentity('c'.repeat(64));
    deliver({ type: 'shell.ready' });
    deliver({ type: 'shell.ready' });
    expect(sent.filter((m) => m.type === 'identity.changed')).toHaveLength(2);
    expect(sent.filter((m) => m.type === 'shell.init')).toHaveLength(1);
    deliver({ type: 'resource.bytes', id: 'reused', url: 'https://assets.example/new' });
    await Bun.sleep(0);
    requests[0].resolve(new Response('old account data'));
    await Bun.sleep(0);
    expect(sent.filter((m) => m.type === 'resource.bytes.result')).toHaveLength(0);
    expect(requests[1].signal.aborted).toBe(false);
    requests[1].resolve(new Response('new account data'));
    await Bun.sleep(0);
    const results = sent.filter((m) => m.type === 'resource.bytes.result');
    expect(results).toHaveLength(1);
    expect(typeof results[0].blob).toBe('string');
    expect(new TextDecoder().decode(base64.decode(results[0].blob as string))).toBe(
      'new account data',
    );
    for (let i = 0; i < 650; i++) deliver({ type: 'theme.get', id: `quota-${i}` });
    deliver({ type: 'identity.getPublicKey', id: 'key-after-quota' });
    expect(sent.at(-1)).toEqual({
      type: 'identity.getPublicKey.result',
      id: 'key-after-quota',
      pubkey: 'c'.repeat(64),
    });
  } finally {
    host.close();
    restore();
  }
});

test('theme requests and notifications work without SHELL and stop on close', async () => {
  const napplet = fakeNappletFrame();
  const sent = napplet.sent;
  const restore = withGlobals({ window: napplet.window, localStorage: {} });
  let changed: () => void = () => {};
  let unsubscribed = 0;
  const theme = {
    title: 'Test host',
    colors: { background: '#171e1a', text: '#f5f1e5', primary: '#9ad4bb' },
  };
  const host = attachNappletHost({
    ...base,
    frame: napplet.frame,
    identity: 'theme-test',
    theme: {
      get: () => theme,
      subscribe(fn) {
        changed = fn;
        return () => {
          unsubscribed++;
        };
      },
    },
  });
  try {
    changed();
    expect(sent).toEqual([]);
    napplet.hello();
    changed();
    expect(sent).toEqual([{ type: 'theme.changed', theme }]);
    napplet.deliver({ type: 'shell.ready' });
    changed();
    expect(sent.at(-1)).toEqual({ type: 'theme.changed', theme });
    napplet.deliver({ type: 'theme.get', id: 'theme' });
    await Bun.sleep(0);
    expect(sent.at(-1)).toEqual({ type: 'theme.get.result', id: 'theme', theme });
    host.updateIdentity('b'.repeat(64));
    changed();
    expect(sent.filter((m) => m.type === 'theme.changed')).toHaveLength(3);
    expect(sent.filter((m) => m.type === 'shell.init')).toHaveLength(1);
    host.close();
    expect(unsubscribed).toBe(1);
    const count = sent.length;
    changed();
    host.close();
    expect(sent).toHaveLength(count);
    expect(unsubscribed).toBe(1);
  } finally {
    host.close();
    restore();
  }
});

test('keyboard actions are port bound without SHELL, survive account switches, and stop with the frame', () => {
  const napplet = fakeNappletFrame();
  const sent = napplet.sent;
  const restore = withGlobals({ window: napplet.window, localStorage: {} });
  const host = attachNappletHost({ ...base, frame: napplet.frame, identity: 'keyboard-test' });
  napplet.hello();
  const data = {
    type: 'keys.registerAction',
    id: 'r1',
    action: { id: 'hop', label: 'Hop', defaultKey: 'ArrowUp' },
  };
  const deliver = napplet.deliver;
  try {
    deliver(data);
    expect(sent.at(-1)).toMatchObject({ type: 'keys.registerAction.result', binding: 'ArrowUp' });
    deliver({ type: 'keys.unregisterAction', actionId: 'hop' });
    deliver({ type: 'shell.ready' });
    expect(sent.find((m) => m.type === 'shell.init')).toMatchObject({
      type: 'shell.init',
      capabilities: { domains: expect.arrayContaining(['keys']) },
    });
    const initial = sent.length;
    napplet.post(data, { source: {} });
    expect(sent).toHaveLength(initial);
    deliver(data);
    expect(sent.at(-1)).toMatchObject({
      type: 'keys.registerAction.result',
      id: 'r1',
      binding: 'ArrowUp',
    });
    host.updateIdentity('b'.repeat(64));
    deliver(data);
    expect(sent.at(-1)).toMatchObject({ error: 'duplicate action ID' });
    deliver({ type: 'keys.unregisterAction', actionId: 'hop' });
    expect(sent.at(-1)).toEqual({ type: 'keys.bindings', bindings: [] });
    host.close();
    const count = sent.length;
    deliver(data);
    expect(sent).toHaveLength(count);
  } finally {
    host.close();
    restore();
  }
});

test('draft inference wire rejects foreign frames, revokes handles on account switch and returns typed errors', async () => {
  const napplet = fakeNappletFrame();
  const restore = withGlobals({ window: napplet.window, localStorage: {} });
  const sent = napplet.sent as any[];
  const model = {
    handle: 'private',
    name: 'Fixture',
    model: 'fixture',
    route: 'Test',
    images: false,
    json: false,
    tools: false,
    toolChoiceModes: [],
  };
  const host = attachNappletHost({
    frame: napplet.frame,
    identity: 'verified-app',
    manifestId: 'a'.repeat(64),
    relays: [],
    pubkey: null,
    prompt() {},
    files() {},
    llm: {
      select: async () => model,
      describe: async () => model,
      generate: async () => ({ content: [{ type: 'text', text: 'hello' }], finish: 'stop' }),
    },
  });
  const send = napplet.deliver;
  napplet.hello();
  try {
    napplet.post({ type: 'llm.select', id: 'foreign' }, { source: {} });
    await Bun.sleep(0);
    expect(sent).toEqual([]);
    send({ type: 'llm.select', id: 'select' });
    await Bun.sleep(0);
    const h = sent.find((r) => r.id === 'select').model.handle;
    host.updateIdentity('b'.repeat(64));
    send({ type: 'llm.describe', id: 'old', handle: h });
    await Bun.sleep(0);
    expect(sent.find((r) => r.id === 'old').error.code).toBe('selection-expired');
    send({
      type: 'llm.select',
      id: 'malformed',
      requirements: { providerUrl: 'https://evil.test' },
    });
    await Bun.sleep(0);
    expect(sent.find((r) => r.id === 'malformed').error.code).toBe('invalid-request');
  } finally {
    host.close();
    restore();
  }
});

test('resolveResource serves hash-verified private assets, rejects tampered or oversized bytes, respects abort, and falls back when undefined', async () => {
  const napplet = fakeNappletFrame();
  const png = new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
    0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 255, 255, 63, 0, 5, 254,
    2, 254, 167, 53, 129, 132, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
  ]);
  const fallbackBytes = new TextEncoder().encode('from-blossom');
  const cancelBytes = new TextEncoder().encode('cancelled-asset');
  const { sha256 } = await import('#src/protocol/artifact.ts');
  const { MAX_RESOURCE_BYTES } = await import('#src/helpers/resource-limits.ts');
  const goodHash = await sha256(png);
  const fallbackHash = await sha256(fallbackBytes);
  const cancelHash = await sha256(cancelBytes);
  const badHash = 'b'.repeat(64);
  const oversizedHash = 'd'.repeat(64);
  let abortSignal: AbortSignal | undefined;
  let resolveAborted!: (value: Uint8Array | undefined) => void;
  const fetched: string[] = [];
  const restore = withGlobals({
    window: napplet.window,
    localStorage: {},
    fetch: async (input: unknown) => {
      const url = String(input);
      fetched.push(url);
      if (url.endsWith('/' + fallbackHash)) return new Response(fallbackBytes);
      return new Response('not found', { status: 404 });
    },
  });
  const host = attachNappletHost({
    ...base,
    frame: napplet.frame,
    identity: 'private-preview-assets',
    servers: ['https://blossom.example'],
    resolveResource: async (hash, signal) => {
      if (hash === goodHash) return png;
      if (hash === badHash) return new Uint8Array([1, 2, 3]);
      if (hash === oversizedHash) return new Uint8Array(MAX_RESOURCE_BYTES + 1);
      if (hash === cancelHash) {
        abortSignal = signal;
        return new Promise<Uint8Array | undefined>((resolve) => {
          resolveAborted = resolve;
        });
      }
      return undefined;
    },
  });
  napplet.hello();
  try {
    napplet.deliver({ type: 'resource.bytes', id: 'good', url: 'blossom:sha256:' + goodHash });
    napplet.deliver({ type: 'resource.bytes', id: 'bad', url: 'blossom:sha256:' + badHash });
    napplet.deliver({
      type: 'resource.bytes',
      id: 'oversized',
      url: 'blossom:sha256:' + oversizedHash,
    });
    napplet.deliver({
      type: 'resource.bytes',
      id: 'fallback',
      url: 'blossom:sha256:' + fallbackHash,
    });
    napplet.deliver({ type: 'resource.bytes', id: 'cancel', url: 'blossom:sha256:' + cancelHash });
    for (let i = 0; i < 40 && !abortSignal; i++) await Bun.sleep(10);
    expect(abortSignal?.aborted).toBe(false);
    napplet.deliver({ type: 'resource.cancel', id: 'cancel' });
    expect(abortSignal?.aborted).toBe(true);
    resolveAborted(cancelBytes);
    for (let i = 0; i < 40 && napplet.sent.length < 5; i++) await Bun.sleep(10);
    const good = napplet.sent.find((m) => m.id === 'good');
    const bad = napplet.sent.find((m) => m.id === 'bad');
    const oversized = napplet.sent.find((m) => m.id === 'oversized');
    const fallback = napplet.sent.find((m) => m.id === 'fallback');
    const cancelled = napplet.sent.find((m) => m.id === 'cancel');
    expect(good?.type).toBe('resource.bytes.result');
    expect(good?.mime).toBe('image/png');
    expect(typeof good?.blob).toBe('string');
    expect(base64.decode(good!.blob as string)).toEqual(png);
    expect(bad?.type).toBe('resource.bytes.error');
    expect(bad?.error).toBe('blocked-by-policy');
    expect(oversized?.type).toBe('resource.bytes.error');
    expect(oversized?.error).toBe('quota-exceeded');
    expect(fallback?.type).toBe('resource.bytes.result');
    expect(typeof fallback?.blob).toBe('string');
    expect(base64.decode(fallback!.blob as string)).toEqual(fallbackBytes);
    expect(fetched).toEqual(['https://blossom.example/' + fallbackHash]);
    expect(cancelled?.type).toBe('resource.bytes.error');
  } finally {
    host.close();
    restore();
  }
});

test('shim 0.43.1 resource wire: base64 ResourceBytes, bytesMany urls, BUD-10 blossom hints, host data: URLs, and count domain', async () => {
  const napplet = fakeNappletFrame();
  const payload = new TextEncoder().encode('hello-bud10');
  const { sha256 } = await import('#src/protocol/artifact.ts');
  const hash = await sha256(payload);
  const fetched: string[] = [];
  const restore = withGlobals({
    window: napplet.window,
    localStorage: {},
    fetch: async (input: unknown) => {
      const url = String(input);
      fetched.push(url);
      if (url === `https://hint.example/${hash}`) return new Response(payload);
      return new Response('not found', { status: 404 });
    },
  });
  const host = attachNappletHost({
    ...base,
    frame: napplet.frame,
    identity: 'shim-043-resource-test',
  });
  napplet.hello();
  try {
    napplet.deliver({ type: 'shell.ready' });
    const init = napplet.sent.find((m) => m.type === 'shell.init');
    expect((init?.capabilities as { domains: string[] }).domains).toContain('count');

    napplet.deliver({ type: 'resource.info', id: 'info-1' });
    napplet.deliver({
      type: 'resource.bytes',
      id: 'bud10',
      url: `blossom:${hash}.txt?xs=hint.example`,
    });
    napplet.deliver({
      type: 'resource.bytes',
      id: 'data-ok',
      url: 'data:text/plain;base64,SGVsbG8h',
    });
    napplet.deliver({
      type: 'resource.bytes',
      id: 'data-html',
      url: 'data:text/html,%3Cscript%3Ealert(1)%3C/script%3E',
    });
    napplet.deliver({
      type: 'resource.bytes',
      id: 'bad-scheme',
      url: 'ftp://files.example/a.bin',
    });
    napplet.deliver({
      type: 'resource.bytesMany',
      id: 'many-1',
      urls: ['data:text/plain,abc', 'ftp://files.example/nope'],
    });
    napplet.deliver({
      type: 'count.query',
      id: 'count-bad',
      filters: [],
    });

    for (let i = 0; i < 40 && napplet.sent.length < 8; i++) await Bun.sleep(10);

    const info = napplet.sent.find((m) => m.id === 'info-1') as { info: Record<string, unknown> };
    expect(info.info.maxServers).toBeUndefined();
    expect(info.info.maxUrls).toBe(16);

    const bud10 = napplet.sent.find((m) => m.id === 'bud10');
    expect(bud10).toEqual({
      type: 'resource.bytes.result',
      id: 'bud10',
      blob: base64.encode(payload),
      mime: 'text/plain',
    });
    expect(fetched).toEqual([`https://hint.example/${hash}`]);

    const dataOk = napplet.sent.find((m) => m.id === 'data-ok');
    expect(dataOk).toEqual({
      type: 'resource.bytes.result',
      id: 'data-ok',
      blob: 'SGVsbG8h',
      mime: 'text/plain',
    });

    const dataHtml = napplet.sent.find((m) => m.id === 'data-html');
    expect(dataHtml?.type).toBe('resource.bytes.error');
    expect(dataHtml?.error).toBe('blocked-by-policy');

    const badScheme = napplet.sent.find((m) => m.id === 'bad-scheme');
    expect(badScheme?.type).toBe('resource.bytes.error');
    expect(badScheme?.error).toBe('unsupported-scheme');

    const many = napplet.sent.find((m) => m.id === 'many-1') as {
      type: string;
      items: Array<Record<string, unknown>>;
    };
    expect(many.type).toBe('resource.bytesMany.result');
    expect(many.items).toEqual([
      { ok: true, url: 'data:text/plain,abc', blob: base64.encode(new TextEncoder().encode('abc')), mime: 'text/plain' },
      { ok: false, url: 'ftp://files.example/nope', error: 'unsupported-scheme' },
    ]);
    expect('blob' in many.items[1]).toBe(false);

    const badCount = napplet.sent.find((m) => m.id === 'count-bad');
    expect(badCount).toMatchObject({
      type: 'count.query.result',
      id: 'count-bad',
      ok: false,
      error: 'invalid-request',
    });
  } finally {
    host.close();
    restore();
  }
});

test('nested browsing contexts (contentWindow.length > 0) revoke on hello, load, and port messages', () => {
  // 1. Nested context already present at napplet.hello
  {
    const napplet = fakeNappletFrame();
    const restore = withGlobals({ window: napplet.window, localStorage: {} });
    const revoked: NappletRevocation[] = [];
    const host = attachNappletHost({
      ...base,
      frame: napplet.frame,
      identity: 'nested-hello',
      revoked: (reason) => revoked.push(reason),
    });
    try {
      napplet.contentWindow.length = 1;
      napplet.hello();
      expect(revoked).toEqual(['nested-context']);
      expect(napplet.port.closed).toBe(true);
    } finally {
      host.close();
      restore();
    }
  }

  // 2. Nested context present on first load
  {
    const napplet = fakeNappletFrame();
    const restore = withGlobals({ window: napplet.window, localStorage: {} });
    const revoked: NappletRevocation[] = [];
    const host = attachNappletHost({
      ...base,
      frame: napplet.frame,
      identity: 'nested-load',
      revoked: (reason) => revoked.push(reason),
    });
    try {
      napplet.hello();
      napplet.contentWindow.length = 1;
      napplet.load();
      expect(revoked).toEqual(['nested-context']);
      expect(napplet.port.closed).toBe(true);
    } finally {
      host.close();
      restore();
    }
  }

  // 3. Nested context created dynamically before a port message
  {
    const napplet = fakeNappletFrame();
    const restore = withGlobals({ window: napplet.window, localStorage: {} });
    const revoked: NappletRevocation[] = [];
    const host = attachNappletHost({
      ...base,
      frame: napplet.frame,
      identity: 'nested-port',
      revoked: (reason) => revoked.push(reason),
    });
    try {
      napplet.hello();
      napplet.deliver({ type: 'identity.getPublicKey', id: 'ok' });
      expect(napplet.sent).toHaveLength(1);
      napplet.contentWindow.length = 1;
      napplet.deliver({ type: 'identity.getPublicKey', id: 'blocked' });
      expect(revoked).toEqual(['nested-context']);
      expect(napplet.port.closed).toBe(true);
      expect(napplet.sent).toHaveLength(1);
    } finally {
      host.close();
      restore();
    }
  }
});

test('rejected window messages close transferred ports and already-bound ports cannot be reused across frames', () => {
  const shell = {
    listeners: new Set<(event: MessageEvent) => void>(),
    window: {
      addEventListener(type: string, listener: (event: MessageEvent) => void) {
        if (type === 'message') shell.listeners.add(listener);
      },
      removeEventListener(type: string, listener: (event: MessageEvent) => void) {
        if (type === 'message') shell.listeners.delete(listener);
      },
    },
  };
  const first = fakeNappletFrame(shell);
  const second = fakeNappletFrame(shell);
  const restore = withGlobals({ window: shell.window, localStorage: {} });
  const revokedFirst: NappletRevocation[] = [];
  const revokedSecond: NappletRevocation[] = [];
  const host1 = attachNappletHost({
    ...base,
    frame: first.frame,
    identity: 'port-hygiene-1',
    revoked: (reason) => revokedFirst.push(reason),
  });
  const host2 = attachNappletHost({
    ...base,
    frame: second.frame,
    identity: 'port-hygiene-2',
    revoked: (reason) => revokedSecond.push(reason),
  });
  try {
    first.hello();
    expect(revokedFirst).toEqual([]);

    // Reusing first.port in second frame is rejected and closed.
    second.post({ type: 'napplet.hello' }, { ports: [first.port] });
    expect(revokedSecond).toEqual(['invalid-hello']);
    expect(first.port.closed).toBe(true);

    // Extra port sent in a second hello on first frame is also closed.
    const extraPort = { closed: false, close() { extraPort.closed = true; } };
    first.post({ type: 'napplet.hello' }, { ports: [extraPort] });
    expect(revokedFirst).toEqual(['second-hello']);
    expect(extraPort.closed).toBe(true);
  } finally {
    host1.close();
    host2.close();
    restore();
  }
});

import { test, expect } from 'bun:test';
import { runInNewContext } from 'node:vm';

// Exercise the real patched bundle, not a second application-owned transport.
async function fixture() {
  const sent: any[] = [],
    deltas: any[] = [];
  let receive!: (message: unknown) => void;
  class Port {
    onmessage?: (event: MessageEvent) => void;
    postMessage(m: any) {
      sent.push(m);
    }
  }
  class Channel {
    port1 = new Port();
    port2 = new Port();
    constructor() {
      receive = (m) => this.port1.onmessage?.(new MessageEvent('message', { data: m }));
    }
  }
  const window: any = {
    parent: { postMessage: (_m: unknown, _origin: string, _ports: unknown[]) => {} },
  };
  const shim = await Bun.file(
    Bun.resolveSync('@napplet/shim/prelude.global', import.meta.dir),
  ).text();
  const context: Record<string, unknown> = {
    window,
    MessageChannel: Channel,
    MessagePort: Port,
    MessageEvent,
    TextDecoder,
    TextEncoder,
    crypto,
    setTimeout,
    clearTimeout,
  };
  runInNewContext(`${shim}\nNappletShimPrelude.install({domains:['llm']});`, context);
  expect('NappletShimPrelude' in context).toBe(false);
  expect(window.napplet.soyMouse).toBeUndefined();
  return { api: window.napplet.llm, sent, deltas, reply: (m: unknown) => receive(m) };
}

test('LLM-C01/C09/C18: private-port binding delivers interleaved blocks and ignores late/foreign results', async () => {
  const f = await fixture();
  const selected = f.api.select({ tools: true });
  f.reply({ type: 'llm.select.result', id: f.sent[0].id, model: { handle: 'fixture' } });
  expect(await selected).toEqual({ handle: 'fixture' });
  const pending = f.api.generate(
    { handle: 'fixture' },
    { onDelta: (d: unknown) => f.deltas.push(d) },
  );
  const id = pending.requestId;
  const blocks = [
    { event: 'start', block: 'thinking', blockIndex: 0 },
    { event: 'start', block: 'toolCall', blockIndex: 1, toolCallId: 'call1', name: 'lookup' },
    { event: 'delta', block: 'thinking', blockIndex: 0, text: 'Checking.' },
    { event: 'delta', block: 'toolCall', blockIndex: 1, text: '{}' },
    { event: 'end', block: 'toolCall', blockIndex: 1 },
    { event: 'end', block: 'thinking', blockIndex: 0 },
  ];
  f.reply({ type: 'llm.delta', requestId: 'foreign', sequence: 0, ...blocks[0] });
  blocks.forEach((b, sequence) => f.reply({ type: 'llm.delta', requestId: id, sequence, ...b }));
  const result = {
    content: [
      { type: 'thinking', text: 'Checking.' },
      { type: 'toolCall', toolCallId: 'call1', name: 'lookup', arguments: {} },
    ],
    finish: 'toolUse',
  };
  f.reply({ type: 'llm.generate.result', id, result });
  expect(await pending).toEqual(result);
  f.reply({ type: 'llm.delta', requestId: id, sequence: 6, ...blocks[0] });
  expect(f.deltas).toEqual(blocks.map((b, sequence) => ({ requestId: id, sequence, ...b })));
});

test('LLM binding does not dispatch pre-aborted work, cancels an active call and suppresses out-of-order deltas', async () => {
  const f = await fixture(),
    controller = new AbortController();
  const pending = f.api.generate(
    {},
    { signal: controller.signal, onDelta: (d: unknown) => f.deltas.push(d) },
  );
  const failure = pending.catch((e: unknown) => e);
  const id = pending.requestId;
  f.reply({
    type: 'llm.delta',
    requestId: id,
    sequence: 1,
    event: 'start',
    block: 'text',
    blockIndex: 0,
  });
  f.reply({
    type: 'llm.delta',
    requestId: id,
    sequence: 0,
    event: 'start',
    block: 'text',
    blockIndex: 0,
  });
  expect(f.deltas).toEqual([]);
  controller.abort();
  expect(f.sent[1]).toMatchObject({ type: 'llm.cancel', requestId: id });
  f.reply({ type: 'llm.cancel.result', id: f.sent[1].id, cancelled: true });
  f.reply({ type: 'llm.generate.result', id, error: { code: 'cancelled', message: 'Cancelled' } });
  expect(await failure).toMatchObject({ code: 'cancelled' });
  await expect(f.api.generate({}, { signal: controller.signal })).rejects.toMatchObject({
    code: 'cancelled',
  });
  expect(f.sent).toHaveLength(2);
});

test('patched @napplet/shim 0.43.1 decodes ResourceBytes base64, routes selector cvm.registry, media.onEnded, and count.query', async () => {
  const sent: any[] = [];
  let receive!: (message: unknown) => void;
  class Port {
    onmessage?: (event: MessageEvent) => void;
    postMessage(m: any) {
      sent.push(m);
    }
  }
  class Channel {
    port1 = new Port();
    port2 = new Port();
    constructor() {
      receive = (m) => this.port1.onmessage?.(new MessageEvent('message', { data: m }));
    }
  }
  const window: any = {
    parent: { postMessage: (_m: unknown, _origin: string, _ports: unknown[]) => {} },
  };
  const shim = await Bun.file(
    Bun.resolveSync('@napplet/shim/prelude.global', import.meta.dir),
  ).text();
  const context: Record<string, unknown> = {
    window,
    MessageChannel: Channel,
    MessagePort: Port,
    MessageEvent,
    TextDecoder,
    TextEncoder,
    Blob,
    atob,
    btoa,
    crypto,
    setTimeout,
    clearTimeout,
  };
  runInNewContext(
    `${shim}\nNappletShimPrelude.install({domains:['resource','cvm','media','count']});`,
    context,
  );
  expect('NappletShimPrelude' in context).toBe(false);

  // 1. resource.bytes decodes canonical padded base64 into Blob
  const blobPromise = window.napplet.resource.bytes('https://assets.example/a.txt');
  expect(sent.at(-1)).toMatchObject({ type: 'resource.bytes', url: 'https://assets.example/a.txt' });
  receive({
    type: 'resource.bytes.result',
    id: sent.at(-1).id,
    blob: btoa('hello 0.43'),
    mime: 'text/plain',
  });
  const blob = (await blobPromise) as Blob;
  expect(blob.type.startsWith('text/plain')).toBe(true);
  expect(await blob.text()).toBe('hello 0.43');

  // 2. resource.bytesMany sends urls: string[]
  const manyPromise = window.napplet.resource.bytesMany(['data:text/plain,ok']);
  expect(sent.at(-1)).toMatchObject({ type: 'resource.bytesMany', urls: ['data:text/plain,ok'] });
  receive({
    type: 'resource.bytesMany.result',
    id: sent.at(-1).id,
    items: [{ ok: true, url: 'data:text/plain,ok', blob: btoa('ok'), mime: 'text/plain' }],
  });
  const items = await manyPromise;
  expect(items).toHaveLength(1);
  expect(await items[0].blob.text()).toBe('ok');

  // 3. cvm.registry.has sends selector
  const hasPromise = window.napplet.cvm.registry.has({ family: 'soy.boards.v2' });
  expect(sent.at(-1)).toMatchObject({
    type: 'cvm.registry.has',
    selector: { family: 'soy.boards.v2' },
  });
  receive({ type: 'cvm.registry.has.result', id: sent.at(-1).id, has: true });
  expect(await hasPromise).toBe(true);

  // 4. media.onEnded receives media.session.ended
  const ended: unknown[] = [];
  window.napplet.media.onEnded('sess-1', (record: unknown) => ended.push(record));
  receive({ type: 'media.session.ended', sessionId: 'sess-1', reason: 'destroyed' });
  expect(ended).toEqual([{ sessionId: 'sess-1', reason: 'destroyed' }]);

  // 5. count.query roundtrip
  const countPromise = window.napplet.count.query({ kinds: [1] });
  expect(sent.at(-1)).toMatchObject({ type: 'count.query', filters: [{ kinds: [1] }] });
  receive({
    type: 'count.query.result',
    id: sent.at(-1).id,
    ok: true,
    count: 42,
    approximate: false,
    relays: ['wss://relay.example/'],
  });
  expect(await countPromise).toEqual({
    ok: true,
    count: 42,
    approximate: false,
    relays: ['wss://relay.example/'],
  });
});

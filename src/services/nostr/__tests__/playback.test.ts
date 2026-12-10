import { expect, test } from 'bun:test';
import { finalizeEvent, generateSecretKey, matchFilters, type Filter, type NostrEvent } from 'nostr-tools';
import { Observable } from 'rxjs';
import { PlaybackNostr, type PlaybackReadPool, type ReadMessage } from '../playback.ts';

function signedProfile(kind = 0, extraTags: string[][] = [], key = generateSecretKey()) {
  return finalizeEvent(
    {
      kind,
      content: JSON.stringify({ name: 'test' }),
      tags: extraTags,
      created_at: Math.floor(Date.now() / 1000),
    },
    key,
  );
}

test('multi-relay relay.query settles quickly after first healthy EOSE with events even if another relay hangs', async () => {
  const event = signedProfile();
  const fast = 'wss://fast.example/';
  const hung = 'wss://hung.example/';
  const pool: PlaybackReadPool = {
    req(relays) {
      return new Observable<ReadMessage>((observer) => {
        if (relays.includes(fast)) {
          setTimeout(() => {
            observer.next({ type: 'EVENT', from: fast, event });
            observer.next({ type: 'EOSE', from: fast });
          }, 15);
        }
        // `hung` never responds.
      });
    },
    close() {},
  };

  const nostr = new PlaybackNostr([fast, hung], () => {}, () => null, pool);
  try {
    const started = Date.now();
    const reply = (await nostr.handle({
      type: 'relay.query',
      id: 'q1',
      filters: [{ kinds: [0], limit: 1 }],
    })) as { events: { event: { id: string } }[]; error?: string };
    const elapsed = Date.now() - started;

    expect(reply.error).toBeUndefined();
    expect(reply.events).toHaveLength(1);
    expect(reply.events[0].event.id).toBe(event.id);
    // Must finish well before the 4000ms default readBudget and Security Lab's 1600ms timeout.
    expect(elapsed).toBeLessThan(800);
  } finally {
    nostr.close();
  }
});

test('multi-relay outbox.query reports complete when all relays finish and incomplete when a slow relay misses the grace window', async () => {
  const event = signedProfile();
  const fast = 'wss://fast.example/';
  const slow = 'wss://slow.example/';
  let stallSlow = false;
  const pool: PlaybackReadPool = {
    req(relays) {
      return new Observable<ReadMessage>((observer) => {
        if (relays.includes(fast)) {
          setTimeout(() => {
            observer.next({ type: 'EVENT', from: fast, event });
            observer.next({ type: 'EOSE', from: fast });
          }, 10);
        }
        if (relays.includes(slow) && !stallSlow) {
          setTimeout(() => {
            observer.next({ type: 'EOSE', from: slow });
          }, 20);
        }
      });
    },
    close() {},
  };

  const nostr = new PlaybackNostr([fast, slow], () => {}, () => null, pool);
  try {
    const complete = (await nostr.handle({
      type: 'outbox.query',
      id: 'q-complete',
      filters: [{ kinds: [0], limit: 1 }],
      options: { relays: [fast, slow] },
    })) as { events: unknown[]; incomplete: boolean; error?: string };
    expect(complete.incomplete).toBe(false);
    expect(complete.error).toBeUndefined();
    expect(complete.events).toHaveLength(1);

    stallSlow = true;
    const partial = (await nostr.handle({
      type: 'outbox.query',
      id: 'q-partial',
      filters: [{ kinds: [0], limit: 1 }],
      options: { relays: [fast, slow] },
    })) as { events: unknown[]; incomplete: boolean; error?: string };
    expect(partial.incomplete).toBe(true);
    expect(partial.error).toBeUndefined();
    expect(partial.events).toHaveLength(1);
  } finally {
    nostr.close();
  }
});

test('PlaybackNostr normalizes bare relay URLs without trailing slash to match pool message.from', async () => {
  const event = signedProfile();
  const pool: PlaybackReadPool = {
    req() {
      return new Observable<ReadMessage>((observer) => {
        setTimeout(() => {
          observer.next({ type: 'EVENT', from: 'wss://relay.example/', event });
          observer.next({ type: 'EOSE', from: 'wss://relay.example/' });
        }, 5);
      });
    },
    close() {},
  };

  const nostr = new PlaybackNostr(['wss://relay.example'], () => {}, () => null, pool);
  try {
    const reply = (await nostr.handle({
      type: 'relay.query',
      id: 'q-bare',
      filters: [{ kinds: [0], limit: 1 }],
    })) as { events: { event: { id: string } }[]; error?: string };
    expect(reply.error).toBeUndefined();
    expect(reply.events).toHaveLength(1);
    expect(reply.events[0].event.id).toBe(event.id);
  } finally {
    nostr.close();
  }
});

test('Report Globe outbox.query supports limit 500/5000, timeoutMs 15000, propagates options.limit, and debounces post-EOSE grace while streaming', async () => {
  const key = generateSecretKey();
  const events = Array.from({ length: 260 }, (_, i) =>
    signedProfile(30166, [['d', `relay-${i}`]], key),
  );
  const fastEmpty = 'wss://empty.example/';
  const streaming = 'wss://stream.example/';
  const hung = 'wss://hung.example/';
  let observedFilters: Filter[] = [];
  const pool: PlaybackReadPool = {
    req(relays, filters) {
      observedFilters = filters;
      return new Observable<ReadMessage>((observer) => {
        if (relays.includes(fastEmpty)) {
          // Sends EOSE immediately with 0 events.
          setTimeout(() => observer.next({ type: 'EOSE', from: fastEmpty }), 10);
        }
        if (relays.includes(streaming)) {
          // Streams 260 events in 6 batches spanning ~540ms (> 400ms single grace window).
          const batchSize = 44;
          for (let batch = 0; batch * batchSize < events.length; batch++) {
            const slice = events.slice(batch * batchSize, (batch + 1) * batchSize);
            setTimeout(() => {
              for (const event of slice) observer.next({ type: 'EVENT', from: streaming, event });
              if ((batch + 1) * batchSize >= events.length) {
                observer.next({ type: 'EOSE', from: streaming });
              }
            }, 40 + batch * 100);
          }
        }
        // `hung` never responds.
      });
    },
    close() {},
  };

  const nostr = new PlaybackNostr([fastEmpty, streaming, hung], () => {}, () => null, pool);
  try {
    const reply = (await nostr.handle({
      type: 'outbox.query',
      id: 'globe-monitors',
      filters: { kinds: [30166], authors: [events[0].pubkey] },
      options: { relays: [fastEmpty, streaming, hung], limit: 5000, timeoutMs: 15000 },
    })) as { events: { event: NostrEvent }[]; incomplete: boolean; error?: string };

    expect(observedFilters).toEqual([
      { kinds: [30166], authors: [events[0].pubkey], limit: 5000 },
    ]);
    expect(reply.error).toBeUndefined();
    expect(reply.events).toHaveLength(260);
    expect(reply.incomplete).toBe(true);
  } finally {
    nostr.close();
  }
});

test('Report Globe outbox.subscribe with limit: 0 is live-only (drops backfill, delivers post-EOSE events)', async () => {
  const key = generateSecretKey();
  const backfill = signedProfile(30166, [['d', 'old']], key);
  const liveEvent = signedProfile(30166, [['d', 'live']], key);
  const relayUrl = 'wss://monitor.example/';
  const sent: Record<string, unknown>[] = [];
  let observedFilters: Filter[] = [];
  const pool: PlaybackReadPool = {
    req(_relays, filters) {
      observedFilters = filters;
      return new Observable<ReadMessage>((observer) => {
        setTimeout(() => {
          observer.next({ type: 'EVENT', from: relayUrl, event: backfill });
          observer.next({ type: 'EOSE', from: relayUrl });
          observer.next({ type: 'EVENT', from: relayUrl, event: liveEvent });
        }, 10);
      });
    },
    close() {},
  };

  const nostr = new PlaybackNostr([relayUrl], (m) => sent.push(m), () => null, pool);
  try {
    await nostr.handle({
      type: 'outbox.subscribe',
      id: 'sub-req',
      subId: 'globe-live',
      filters: { kinds: [30166, 1066], authors: [backfill.pubkey] },
      options: { relays: [relayUrl], limit: 0 },
    });
    await Bun.sleep(40);
    expect(observedFilters).toEqual([
      { kinds: [30166, 1066], authors: [backfill.pubkey], limit: 0 },
    ]);
    const delivered = sent
      .filter((m) => m.type === 'outbox.event')
      .map((m) => (m.result as { event: NostrEvent }).event.id);
    expect(delivered).toEqual([liveEvent.id]);
    expect(sent.some((m) => m.type === 'outbox.closed')).toBe(false);
  } finally {
    nostr.close();
  }
});

test('NAP-COUNT count.query executes NIP-45 COUNT against a real local WebSocket relay', async () => {
  const key = generateSecretKey();
  const stored = [signedProfile(1, [], key), signedProfile(1, [], key), signedProfile(7, [], key)];
  const observedCounts: Filter[][] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, srv) {
      if (srv.upgrade(request)) return;
      return new Response('ok');
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw));
        if (msg[0] === 'COUNT') {
          const [, subId, ...filters] = msg as [string, string, ...Filter[]];
          observedCounts.push(filters);
          if (filters.some((f) => f.kinds?.includes(9999))) {
            ws.send(JSON.stringify(['CLOSED', subId, 'unsupported: count refused for kind 9999']));
            return;
          }
          const count = stored.filter((ev) => matchFilters(filters, ev)).length;
          ws.send(JSON.stringify(['COUNT', subId, { count, approximate: false }]));
        }
      },
    },
  });
  const relayUrl = `ws://127.0.0.1:${server.port}/`;
  const nostr = new PlaybackNostr([relayUrl], () => {}, () => null);
  try {
    const exact = await nostr.count({
      type: 'count.query',
      id: 'c1',
      filters: [{ kinds: [1], authors: [stored[0].pubkey] }],
      options: { approximate: false },
    });
    expect(exact).toEqual({
      ok: true,
      count: 2,
      approximate: false,
      relays: [relayUrl],
    });
    // COUNT filters must not have default limit: 50 injected.
    expect(observedCounts[0]).toEqual([{ kinds: [1], authors: [stored[0].pubkey] }]);

    const refused = await nostr.count({
      type: 'count.query',
      id: 'c2',
      filters: [{ kinds: [9999] }],
    });
    expect(refused).toMatchObject({ ok: false, error: 'unsupported' });

    const invalid = await nostr.count({
      type: 'count.query',
      id: 'c3',
      filters: [{ badKey: ['x'] }],
    });
    expect(invalid).toMatchObject({ ok: false, error: 'invalid-request' });
  } finally {
    nostr.close();
    server.stop(true);
  }
});

test('NAP-COUNT aggregates multi-relay counts (HLL merge, max fallback, exact refusal)', async () => {
  const r1 = 'wss://r1.example/';
  const r2 = 'wss://r2.example/';
  const hllA = '01'.repeat(256);
  const hllB = '02'.repeat(256);
  let mode: 'hll' | 'approx' = 'hll';
  const pool: PlaybackReadPool = {
    req() {
      return new Observable<ReadMessage>();
    },
    count() {
      return new Observable((observer) => {
        if (mode === 'hll') {
          observer.next({
            [r1]: { ok: true, value: { count: 120, approximate: true, hll: hllA } },
            [r2]: { ok: true, value: { count: 180, approximate: true, hll: hllB } },
          });
        } else {
          observer.next({
            [r1]: { ok: true, value: { count: 40, approximate: true } },
            [r2]: { ok: true, value: { count: 65, approximate: false } },
          });
        }
        observer.complete();
      });
    },
    close() {},
  };
  const nostr = new PlaybackNostr([r1, r2], () => {}, () => null, pool);
  try {
    const merged = await nostr.count({
      type: 'count.query',
      id: 'c-hll',
      filters: [{ kinds: [1] }],
      options: { hll: true },
    });
    expect(merged).toMatchObject({
      ok: true,
      approximate: true,
      hll: hllB,
      relays: [r1, r2],
    });
    expect(typeof merged.count).toBe('number');

    const exactRefused = await nostr.count({
      type: 'count.query',
      id: 'c-exact-fail',
      filters: [{ kinds: [1] }],
      options: { approximate: false },
    });
    expect(exactRefused).toMatchObject({ ok: false, error: 'approximate-unavailable' });

    mode = 'approx';
    const maxApprox = await nostr.count({
      type: 'count.query',
      id: 'c-max',
      filters: [{ kinds: [1] }],
    });
    expect(maxApprox).toEqual({
      ok: true,
      count: 65,
      approximate: true,
      relays: [r1, r2],
    });

    const exactFromSingleExactRelay = await nostr.count({
      type: 'count.query',
      id: 'c-exact-one',
      filters: [{ kinds: [1] }],
      options: { approximate: false },
    });
    expect(exactFromSingleExactRelay).toEqual({
      ok: true,
      count: 65,
      approximate: false,
      relays: [r2],
    });
  } finally {
    nostr.close();
  }
});

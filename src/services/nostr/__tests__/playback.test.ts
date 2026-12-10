import { expect, test } from 'bun:test';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { Observable } from 'rxjs';
import { PlaybackNostr, type PlaybackReadPool, type ReadMessage } from '../playback.ts';

function signedProfile() {
  return finalizeEvent(
    {
      kind: 0,
      content: JSON.stringify({ name: 'test' }),
      tags: [],
      created_at: Math.floor(Date.now() / 1000),
    },
    generateSecretKey(),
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

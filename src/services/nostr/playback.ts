import { bech32 } from '@scure/base';
import { RelayPool, type RelayCountOutcomes } from 'applesauce-relay';
import { matchFilters, nip19, type Filter } from 'nostr-tools';
import { defer, NEVER, Subscription, take, takeUntil, timer, type Observable } from 'rxjs';
import { z } from 'zod';
import { verifiedEvent, type SignedEvent } from '#src/protocol/events.ts';
import { readRelayUrl } from './relay-policy.ts';
import { OutboxRelayPlanner } from './outbox-routing.ts';
import { OutboxEventStore } from './outbox-store.ts';
import { diagnose, DiagnosticError, formatDiagnostic } from '#src/diagnostics.ts';
import { APP_DATA_KIND, APP_DATA_PROFILE } from '#src/creator/helpers/app-data-contract.ts';

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const hexes = z.array(hex).max(256);
const MAX_PLAYBACK_LIMIT = 5000;
const filterSchema = z
  .object({
    ids: hexes.optional(),
    authors: hexes.optional(),
    kinds: z.array(z.number().int().min(0).max(65535)).max(32).optional(),
    since: z.number().int().nonnegative().optional(),
    until: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(0).max(MAX_PLAYBACK_LIMIT).optional(),
    search: z.string().max(256).optional(),
  })
  .catchall(z.array(z.string().max(256)).max(64));
export function playbackFilters(input: unknown, defaultLimit: number | null = 50): Filter[] {
  const filters = z
    .array(filterSchema)
    .min(1)
    .max(4)
    .parse(Array.isArray(input) ? input : [input]);
  for (const filter of filters)
    for (const key of Object.keys(filter))
      if (
        !['ids', 'authors', 'kinds', 'since', 'until', 'limit', 'search'].includes(key) &&
        !/^#[A-Za-z]$/.test(key)
      )
        throw new Error('Invalid filter');
  if (defaultLimit === null) return filters;
  return filters.map((filter) =>
    filter.limit === undefined ? { ...filter, limit: defaultLimit } : filter,
  );
}
const HLL_HEX = /^[a-f0-9]{512}$/;
function mergeHll(values: string[]): { hll: string; estimate: number } {
  const registers = new Uint8Array(256);
  for (const hexValue of values) {
    for (let i = 0; i < 256; i++) {
      const reg = Number.parseInt(hexValue.slice(i * 2, i * 2 + 2), 16);
      if (reg > registers[i]) registers[i] = reg;
    }
  }
  const m = 256;
  const alpha = 0.7213 / (1 + 1.079 / m);
  let sum = 0;
  let zeros = 0;
  for (let i = 0; i < m; i++) {
    sum += 2 ** -registers[i];
    if (registers[i] === 0) zeros++;
  }
  let estimate = alpha * m * m / sum;
  if (estimate <= 2.5 * m && zeros > 0) estimate = m * Math.log(m / zeros);
  const hll = Array.from(registers, (b) => b.toString(16).padStart(2, '0')).join('');
  return { hll, estimate: Math.max(0, Math.round(estimate)) };
}
type Result = { event: SignedEvent; sidecar?: { relayHints: string[] } };
type Send = (message: Record<string, unknown>) => void;
function readFailure(message: string, relays: string[], cause?: unknown) {
  return formatDiagnostic(
    diagnose(
      new DiagnosticError('OUTBOX_READ', message, {
        operation: 'Read Nostr events',
        target: relays.join(', '),
        cause,
        recovery:
          'Check selected relay availability and policy, then retry with a narrower query if needed.',
      }),
    ),
  ).slice(0, 1800);
}

export type ReadMessage = {
  type: string;
  from: string;
  event?: unknown;
  reason?: string;
  error?: unknown;
};
export interface PlaybackReadPool {
  req(
    relays: string[],
    filters: Filter[],
    options: { live: boolean; timeoutMs: number },
  ): Observable<ReadMessage>;
  count?(
    relays: string[],
    filters: Filter[],
    options: { timeoutMs: number },
  ): Observable<RelayCountOutcomes>;
  close(): void;
}
export function directReadPool(pool = new RelayPool()): PlaybackReadPool {
  return {
    req: (relays, filters) => pool.req(relays, filters),
    count: (relays, filters, options) =>
      pool.count(relays, filters, undefined, { timeout: options.timeoutMs }),
    close: () => pool.close(),
  };
}

function canonicalRelayUrl(raw: string): string {
  try {
    return new URL(raw).href;
  } catch {
    return raw;
  }
}

/** Discovery relays are fallbacks. Public runtime hints are mediated by the host transport. */
export class PlaybackNostr {
  private subscriptions = new Map<string, Subscription>();
  private scope = new Subscription();
  private closeReasons = new Map<string, string>();
  private closedIds = new Set<string>();
  readonly relays: string[];
  readonly planner: OutboxRelayPlanner;
  readonly events: OutboxEventStore;
  constructor(
    relays: string[],
    private send: Send,
    private pubkey: () => string | null,
    private pool: PlaybackReadPool = directReadPool(),
    private policy: { discloseRelayHints?: boolean; refreshMs?: number } = {},
  ) {
    this.relays = [...new Set(relays.map(canonicalRelayUrl))];
    this.events = new OutboxEventStore(pool, this.relays);
    this.planner = new OutboxRelayPlanner(this.relays, async (authors, timeoutMs, signal) => {
      const result = await this.collect(
        [{ kinds: [10002], authors, limit: 32 }],
        this.relays,
        timeoutMs,
        signal,
      );
      return { events: result.events.map(({ event }) => event), incomplete: result.incomplete };
    });
  }
  close() {
    this.scope.unsubscribe();
    this.planner.close();
    this.events.close();
    this.subscriptions.clear();
    this.pool.close();
  }
  private read(
    filters: Filter[],
    relays: string[],
    callback: (result: Result) => void,
    done: (incomplete: boolean, error?: string) => void,
    live = false,
    timeout = 5000,
    seen = new Set<string>(),
    terminal?: (reason: string) => void,
    backfillLimit = 200,
    backfilled = { count: 0 },
    maxEvents = 200,
  ) {
    const canonicalRelays = [...new Set(relays.map(canonicalRelayUrl))];
    const group = new Subscription(),
      eose = new Set<string>(),
      healthyEose = new Set<string>(),
      closedRelays = new Set<string>();
    const singleLimit =
      !live && filters.length === 1 && typeof filters[0].limit === 'number'
        ? filters[0].limit
        : undefined;
    const boundedEvents = Math.min(MAX_PLAYBACK_LIMIT, Math.max(1, maxEvents));
    const maxMessages = Math.max(2000, boundedEvents * Math.max(4, canonicalRelays.length + 1));
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearSettle = () => {
      if (settleTimer !== undefined) {
        clearTimeout(settleTimer);
        settleTimer = undefined;
      }
    };
    group.add(clearSettle);
    if (this.scope.closed || !canonicalRelays.length) {
      queueMicrotask(() => {
        done(
          true,
          readFailure(
            this.scope.closed
              ? 'Player closed or account changed.'
              : 'No policy-allowed relay destinations are available.',
            canonicalRelays,
          ),
        );
        if (live)
          terminal?.(
            'No policy-allowed relay destinations are available. Check relay configuration.',
          );
      });
      return group;
    }
    const started = Date.now();
    let messages = 0;
    let complete = false,
      failed = false,
      truncated = false,
      backfill = true,
      failureReason =
        'Relay subscriptions closed before completing. Retry or select another relay.';
    if (live) {
      const timerId = setTimeout(() => {
        backfill = false;
      }, timeout);
      group.add(() => clearTimeout(timerId));
    }
    const finish = (incomplete = true, error?: string) => {
      clearSettle();
      if (!complete) {
        complete = true;
        done(incomplete, error);
      }
    };
    // For multi-relay one-shot reads, once a healthy relay completes EOSE and verified
    // events have arrived, give slower peers a bounded idle grace window instead of
    // waiting out the entire request deadline on a stalled relay, while debouncing on
    // active incoming events so a fast empty relay never cuts off a streaming peer.
    let satisfiedArmed = false;
    const armGrace = () => {
      if (live || complete || canonicalRelays.length <= 1 || healthyEose.size === 0 || seen.size === 0)
        return;
      const satisfied =
        (singleLimit !== undefined && seen.size >= singleLimit) || seen.size >= boundedEvents;
      if (satisfied && satisfiedArmed) return;
      const desired = satisfied ? 150 : 400;
      if (satisfied) satisfiedArmed = true;
      clearSettle();
      const remaining = Math.max(1, timeout - (Date.now() - started));
      const delay = Math.min(desired, remaining);
      settleTimer = setTimeout(() => {
        finish(true);
        group.unsubscribe();
      }, delay);
    };
    const stream = defer(() => this.pool.req(canonicalRelays, filters, { live, timeoutMs: timeout }))
      .pipe(take(live ? Infinity : maxMessages), takeUntil(live ? NEVER : timer(timeout)))
      .subscribe({
        next: (message) => {
          const from = canonicalRelayUrl(message.from);
          if (!canonicalRelays.includes(from)) return;
          messages++;
          if (message.type === 'EOSE' || message.type === 'CLOSED' || message.type === 'ERROR') {
            if (message.type === 'CLOSED' || message.type === 'ERROR') {
              failed = true;
              closedRelays.add(from);
              failureReason =
                message.type === 'ERROR'
                  ? readFailure('Relay request failed.', [from], message.error)
                  : readFailure(
                      'Relay closed subscription.',
                      [from],
                      message.reason ? new Error(message.reason) : undefined,
                    );
            } else {
              healthyEose.add(from);
            }
            eose.add(from);
            if (eose.size >= canonicalRelays.length) {
              backfill = false;
              finish(failed || truncated, failed ? failureReason : undefined);
              if (!live || closedRelays.size >= canonicalRelays.length) {
                group.unsubscribe();
                if (live) terminal?.(failureReason);
              }
            } else if (!live) {
              armGrace();
            }
          }
          if (message.type !== 'EVENT') return;
          try {
            const event = verifiedEvent(message.event);
            if (!matchFilters(filters, event) || event.created_at > Date.now() / 1000 + 600) return;
            this.events.ingest(event, from);
            if (seen.has(event.id)) {
              if (!live && this.policy.discloseRelayHints)
                callback({ event, sidecar: { relayHints: [from] } });
              return;
            }
            if (!live && seen.size >= boundedEvents) {
              truncated = true;
              if (canonicalRelays.length <= 1) {
                finish(true);
                group.unsubscribe();
              } else {
                armGrace();
              }
              return;
            }
            seen.add(event.id);
            if (live && seen.size > 2048) seen.delete(seen.values().next().value!);
            if (live && backfill && !eose.has(from) && backfilled.count++ >= backfillLimit) return;
            callback({
              event,
              ...(this.policy.discloseRelayHints ? { sidecar: { relayHints: [from] } } : {}),
            });
            if (!live) {
              armGrace();
            }
          } catch {}
        },
        error: (cause) => {
          const error = readFailure('Relay subscription transport failed.', relays, cause);
          finish(true, error);
          group.unsubscribe();
          if (live) terminal?.(error ?? 'Relay transport ended before completing.');
        },
        complete: () => {
          const error = failed
            ? failureReason
            : seen.size > 0 && messages >= maxMessages
              ? undefined
              : readFailure(
                  messages >= maxMessages
                    ? `Relay message quota of ${maxMessages} reached before EOSE.`
                    : Date.now() - started >= timeout - 5
                      ? 'Relay read timed out before EOSE.'
                      : 'Relay transport ended before all selected relays reached EOSE.',
                  relays,
                );
          finish(true, error);
          group.unsubscribe();
          if (live) terminal?.(error ?? 'Relay transport ended before completing.');
        },
      });
    group.add(stream);
    this.scope.add(group);
    return group;
  }
  query(filters: Filter[], relays = this.relays, timeout = 5000): Promise<Result[]> {
    return this.collect(filters, relays, timeout).then((result) => result.events);
  }
  private collect(
    filters: Filter[],
    relays = this.relays,
    timeout = 5000,
    signal?: AbortSignal,
    maxEvents = 200,
  ): Promise<{ events: Result[]; incomplete: boolean; error?: string }> {
    return new Promise((resolve) => {
      const events: Result[] = [];
      const index = new Map<string, Result>();
      const sub = this.read(
        filters,
        relays,
        (result) => {
          const previous = index.get(result.event.id);
          if (previous) {
            if (result.sidecar && previous.sidecar)
              previous.sidecar.relayHints = [
                ...new Set([...previous.sidecar.relayHints, ...result.sidecar.relayHints]),
              ];
          } else {
            events.push(result);
            index.set(result.event.id, result);
          }
        },
        (incomplete, error) => resolve({ events, incomplete, ...(error ? { error } : {}) }),
        false,
        timeout,
        undefined,
        undefined,
        undefined,
        undefined,
        maxEvents,
      );
      if (signal?.aborted) sub.unsubscribe();
      else if (signal) {
        const abort = () => sub.unsubscribe();
        signal.addEventListener('abort', abort, { once: true });
        sub.add(() => signal.removeEventListener('abort', abort));
      }
      // Closing a player also settles its outstanding requests.
      sub.add(() =>
        resolve({
          events,
          incomplete: true,
          error: readFailure(
            'Read cancelled because the player closed or account changed.',
            relays,
          ),
        }),
      );
    });
  }
  /** NAP-COUNT (`count.query`): bounded NIP-45 COUNT across host-allowed relays. */
  async count(message: Record<string, unknown>): Promise<Record<string, unknown>> {
    let filters: Filter[];
    let options: { approximate?: boolean; hll?: boolean };
    try {
      filters = playbackFilters(message.filters, null);
      options = z
        .object({
          approximate: z.boolean().optional(),
          hll: z.boolean().optional(),
        })
        .strict()
        .parse(message.options ?? {});
    } catch {
      return { ok: false, error: 'invalid-request', reason: 'Invalid count filter or options.' };
    }
    if (this.scope.closed) {
      return { ok: false, error: 'cancelled', reason: 'Player closed or account changed.' };
    }
    if (!this.pool.count) {
      return { ok: false, error: 'unsupported', reason: 'COUNT is not supported by this host.' };
    }
    const relays = this.relays
      .map((r) => {
        try {
          return canonicalRelayUrl(readRelayUrl(r, this.relays, true));
        } catch {
          return null;
        }
      })
      .filter((r): r is string => !!r)
      .slice(0, 8);
    if (!relays.length) {
      return {
        ok: false,
        error: 'unsupported',
        reason: 'No policy-allowed relay destinations are available.',
      };
    }
    const timeoutMs = 5000;
    return await new Promise<Record<string, unknown>>((resolve) => {
      const group = new Subscription();
      let settled = false;
      let latest: RelayCountOutcomes = {};
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const clearGrace = () => {
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
      };
      group.add(clearGrace);
      const finalize = (timedOut = false, cancelled = false) => {
        if (settled) return;
        settled = true;
        clearGrace();
        group.unsubscribe();
        if (cancelled) {
          resolve({ ok: false, error: 'cancelled', reason: 'Player closed or account changed.' });
          return;
        }
        const okResults: { url: string; count: number; approximate?: boolean; hll?: string }[] = [];
        const errors: string[] = [];
        for (const [url, outcome] of Object.entries(latest)) {
          const canonical = canonicalRelayUrl(url);
          if (!relays.includes(canonical)) continue;
          if (outcome.ok) {
            const c = outcome.value?.count;
            if (typeof c === 'number' && Number.isSafeInteger(c) && c >= 0) {
              okResults.push({
                url: canonical,
                count: c,
                ...(typeof outcome.value.approximate === 'boolean'
                  ? { approximate: outcome.value.approximate }
                  : {}),
                ...(typeof outcome.value.hll === 'string' && HLL_HEX.test(outcome.value.hll)
                  ? { hll: outcome.value.hll }
                  : {}),
              });
            }
          } else if (outcome.error instanceof Error) {
            errors.push(outcome.error.message);
          }
        }
        if (!okResults.length) {
          const allTimeout = timedOut && errors.length === 0;
          resolve({
            ok: false,
            error: allTimeout ? 'timeout' : 'unsupported',
            reason: allTimeout
              ? 'Relay count request timed out.'
              : errors[0] || 'Configured relays did not return a NIP-45 COUNT result.',
          });
          return;
        }
        if (options.approximate === false) {
          const exact = okResults.filter((item) => item.approximate !== true);
          if (exact.length === 1 || (exact.length > 1 && exact.every((item) => item.count === exact[0].count))) {
            resolve({
              ok: true,
              count: exact[0].count,
              approximate: false,
              ...(options.hll && exact.length === 1 && exact[0].hll ? { hll: exact[0].hll } : {}),
              relays: exact.map((item) => item.url),
            });
            return;
          }
          resolve({
            ok: false,
            error: 'approximate-unavailable',
            reason: 'An exact count could not be verified across the configured relays.',
          });
          return;
        }
        if (okResults.length === 1) {
          const only = okResults[0];
          resolve({
            ok: true,
            count: only.count,
            ...(only.approximate !== undefined ? { approximate: only.approximate } : {}),
            ...(options.hll && only.hll ? { hll: only.hll } : {}),
            relays: [only.url],
          });
          return;
        }
        const respondingRelays = okResults.map((item) => item.url);
        if (okResults.every((item) => item.hll !== undefined)) {
          const merged = mergeHll(okResults.map((item) => item.hll!));
          resolve({
            ok: true,
            count: merged.estimate,
            approximate: true,
            ...(options.hll ? { hll: merged.hll } : {}),
            relays: respondingRelays,
          });
          return;
        }
        resolve({
          ok: true,
          count: Math.max(...okResults.map((item) => item.count)),
          approximate: true,
          relays: respondingRelays,
        });
      };
      const stream = defer(() => this.pool.count!(relays, filters, { timeoutMs }))
        .pipe(takeUntil(timer(timeoutMs)))
        .subscribe({
          next: (outcomes) => {
            latest = outcomes;
            const okCount = Object.values(outcomes).filter((o) => o.ok).length;
            if (relays.length > 1 && okCount > 0 && graceTimer === undefined) {
              graceTimer = setTimeout(() => finalize(false), 400);
            }
          },
          error: () => finalize(false),
          complete: () => finalize(Object.keys(latest).length < relays.length),
        });
      group.add(stream);
      group.add(() => finalize(false, this.scope.closed));
      this.scope.add(group);
    });
  }
  async plan(authors: string[], direction = 'read', timeout = 2000) {
    const { incomplete, limited, ...plan } = await this.planner.resolve(
      authors,
      direction === 'read' ? 'author-read' : 'recipient-inbox',
      timeout,
    );
    return plan;
  }

  async handle(message: Record<string, unknown>) {
    if (!String(message.type).endsWith('.subscribe')) return this.handleMessage(message);
    const subId = z.string().min(1).max(128).parse(message.subId);
    if (this.scope.closed) throw new Error('Player closed');
    if (this.subscriptions.has(subId) || this.subscriptions.size >= 8)
      throw new Error('Subscription quota exceeded');
    const pending = new Subscription();
    this.closedIds.delete(subId);
    this.subscriptions.set(subId, pending);
    this.closeReasons.set(
      subId,
      'Player closed or account changed. Reopen the subscription if needed.',
    );
    this.scope.add(pending);
    pending.add(() => {
      if (this.subscriptions.get(subId) === pending) this.subscriptions.delete(subId);
      this.send({
        type: `${String(message.type).split('.')[0]}.closed`,
        subId,
        reason: this.closeReasons.get(subId) ?? 'Subscription closed',
      });
      this.closeReasons.delete(subId);
      this.closedIds.add(subId);
      while (this.closedIds.size > 128)
        this.closedIds.delete(this.closedIds.values().next().value!);
    });
    try {
      return await this.handleMessage(message, pending);
    } catch (error) {
      this.closeReasons.set(subId, readFailure('Subscription setup failed.', this.relays, error));
      pending.unsubscribe();
      return {};
    }
  }
  private async handleMessage(message: Record<string, unknown>, pending?: Subscription) {
    const cancellation = new AbortController();
    pending?.add(() => cancellation.abort());
    const type = String(message.type),
      domain = type.split('.')[0];
    if (type.endsWith('.publish') || type.endsWith('.publishEncrypted'))
      throw new Error('Publishing is disabled in this playback client.');
    if (type.endsWith('.close')) {
      const id = z.string().max(128).parse(message.subId);
      if (this.subscriptions.has(id)) {
        this.closeReasons.set(id, 'Closed by napplet.');
        this.subscriptions.get(id)?.unsubscribe();
        this.subscriptions.delete(id);
      } else if (!this.closedIds.has(id)) {
        this.closedIds.add(id);
        while (this.closedIds.size > 128)
          this.closedIds.delete(this.closedIds.values().next().value!);
        this.send({
          type: `${domain}.closed`,
          subId: id,
          reason: 'Subscription already closed or unknown.',
        });
      }
      return {};
    }
    if (type === 'outbox.resolveRelays') {
      const target = z
        .object({
          authors: hexes.optional(),
          pubkey: hex.optional(),
          direction: z.enum(['read', 'write']).optional(),
        })
        .strict()
        .parse(message.target);
      return {
        plan: await this.plan(
          target.authors ?? (target.pubkey ? [target.pubkey] : []),
          target.direction,
        ),
      };
    }
    const options = z
      .object({
        authors: hexes.optional(),
        author: hex.optional(),
        relays: z.array(z.string().max(256)).max(8).optional(),
        timeoutMs: z.number().int().min(100).max(30000).optional(),
        limit: z.number().int().min(0).max(MAX_PLAYBACK_LIMIT).optional(),
      })
      .strict()
      .parse(message.options ?? {});
    const defaultFilterLimit = options.limit !== undefined ? options.limit : 50;
    const filters =
      type === 'outbox.getEvent'
        ? [{ ids: [hex.parse(message.eventId)], limit: 1 }]
        : playbackFilters(message.filters, defaultFilterLimit);
    // The SDK starts its timer before posting to the host. Its timeout covers
    // discovery, reads AND delivery of our result, not just network activity.
    // Keep a response margin so a slow relay cannot discard already verified
    // events by making our reply race the SDK's rejection.
    const requestTimeout = options.timeoutMs ?? 5000;
    const readBudget = requestTimeout - Math.min(1000, Math.max(25, Math.ceil(requestTimeout / 5)));
    const deadline = Date.now() + readBudget;
    const hints = (options.relays ?? []).map((r) => readRelayUrl(r, this.relays, true));
    const explicit = message.relay
      ? readRelayUrl(z.string().parse(message.relay), this.relays, true)
      : undefined;
    let relays = this.relays;
    let incomplete = false;
    // These app records live on explicitly chosen storage relays. Unrelated
    // discovery/NIP-65 relays must not make every storage read partial or slow.
    const appStorage =
      domain === 'outbox' &&
      hints.length > 0 &&
      filters.every(
        (f) =>
          f.kinds?.length === 1 &&
          f.kinds[0] === APP_DATA_KIND &&
          (f['#L']?.includes(APP_DATA_PROFILE) ||
            f['#d']?.every((d) => d.startsWith(`${APP_DATA_PROFILE}:`))),
      );
    if (domain === 'outbox' && !explicit && !appStorage) {
      const authors = [
        ...new Set([
          ...(options.authors ?? []),
          ...(options.author ? [options.author] : []),
          ...filters.flatMap((f) => f.authors ?? []),
        ]),
      ];
      const plan = await this.planner.resolve(
        authors,
        'author-read',
        Math.min(2000, Math.floor(readBudget / 3)),
        false,
        cancellation.signal,
      );
      relays = plan.relays;
      // Explicit application/storage relays are a usable read plan even when
      // the author has never published NIP-65 metadata. Actual relay failures
      // still mark the result incomplete below.
      incomplete =
        plan.limited ||
        (plan.incomplete && !(hints.length && plan.missingAuthors.length === authors.length));
    }
    const candidates = [...new Set([...hints, ...relays])];
    if (!explicit && !appStorage && candidates.length > 8) incomplete = true;
    relays = explicit ? [explicit] : appStorage ? [...new Set(hints)] : candidates.slice(0, 8);
    if (this.scope.closed) throw new Error('Player closed');
    if (type.endsWith('.subscribe')) {
      const subId = z.string().max(128).parse(message.subId);
      if (!pending || pending.closed) return {};
      const seen = new Set<string>();
      const backfilled = { count: 0 };
      let current: Subscription | undefined;
      let previous = '';
      const replace = (next: string[]) => {
        if (pending.closed || JSON.stringify(next) === previous) return;
        previous = JSON.stringify(next);
        current?.unsubscribe();
        current = this.read(
          filters,
          next,
          (result) => this.send({ type: `${domain}.event`, subId, result }),
          () => {
            if (domain === 'relay') this.send({ type: 'relay.eose', subId });
          },
          true,
          requestTimeout,
          seen,
          (reason) => {
            this.closeReasons.set(subId, reason);
            pending.unsubscribe();
          },
          options.limit ??
            Math.min(
              MAX_PLAYBACK_LIMIT,
              filters.reduce((sum, filter) => sum + (filter.limit ?? 50), 0),
            ),
          backfilled,
        );
        pending.add(current);
      };
      replace(relays);
      if (domain === 'outbox' && !explicit && !appStorage) {
        const authors = [
          ...new Set([
            ...(options.authors ?? []),
            ...(options.author ? [options.author] : []),
            ...filters.flatMap((f) => f.authors ?? []),
          ]),
        ];
        let refreshing = false;
        const refresh = async () => {
          if (pending.closed || refreshing) return;
          refreshing = true;
          try {
            const plan = await this.planner.resolve(
              authors,
              'author-read',
              Math.min(2000, readBudget),
              true,
              cancellation.signal,
            );
            replace([...new Set([...hints, ...plan.relays])].slice(0, 8));
          } catch {
            /* A refresh failure retains the existing policy-checked route. */
          } finally {
            refreshing = false;
          }
        };
        const interval = setInterval(() => void refresh(), this.policy.refreshMs ?? 60000);
        pending.add(() => clearInterval(interval));
        pending.add(
          this.events.changes$.subscribe((event) => {
            if (event.kind === 10002 && authors.includes(event.pubkey)) {
              if (!this.planner.observe(event)) return;
              void this.planner
                .resolve(
                  authors,
                  'author-read',
                  Math.min(2000, readBudget),
                  false,
                  cancellation.signal,
                )
                .then((plan) => replace([...new Set([...hints, ...plan.relays])].slice(0, 8)))
                .catch(() => {});
            }
          }),
        );
      }
      return {};
    }
    if (type === 'outbox.getEvent' || type.endsWith('.query')) {
      const maximum =
        options.limit ??
        Math.min(
          MAX_PLAYBACK_LIMIT,
          filters.reduce((sum, filter) => sum + (filter.limit ?? 50), 0),
        );
      if (type.endsWith('.query') && maximum === 0) {
        return { events: [], ...(domain === 'outbox' ? { incomplete: false } : {}) };
      }
      const collected =
        type === 'outbox.getEvent'
          ? await this.events
              .loadEventWithCoverage(
                String(message.eventId),
                relays,
                Math.max(1, deadline - Date.now()),
                cancellation.signal,
              )
              .then((loaded) => ({
                events: loaded.events.map((event) => ({
                  event,
                  ...(this.policy.discloseRelayHints
                    ? { sidecar: { relayHints: this.events.observedRelays(event.id) } }
                    : {}),
                })),
                incomplete: loaded.incomplete,
                ...(loaded.error ? { error: loaded.error } : {}),
              }))
          : await this.collect(
              filters,
              relays,
              Math.max(1, deadline - Date.now()),
              cancellation.signal,
              Math.max(200, maximum),
            );
      const events = (
        collected.events.length > maximum
          ? collected.events.sort(
              (a, b) =>
                b.event.created_at - a.event.created_at || a.event.id.localeCompare(b.event.id),
            )
          : collected.events
      ).slice(0, maximum);
      incomplete ||= collected.incomplete;
      return type === 'outbox.getEvent'
        ? {
            result: events[0],
            incomplete,
            ...(collected.error
              ? { error: collected.error }
              : collected.incomplete && !events.length
                ? { error: 'Relay read did not complete. Please retry.' }
                : {}),
          }
        : {
            events,
            ...(domain === 'outbox' ? { incomplete } : {}),
            ...(collected.error
              ? { error: collected.error }
              : collected.incomplete && !events.length
                ? { error: 'Relay read did not complete. Please retry.' }
                : {}),
          };
    }
    throw new Error('Unsupported relay operation');
  }
  async identity(action: string) {
    const pubkey = this.pubkey() ?? '';
    if (action === 'getPublicKey') return { pubkey };
    if (action === 'getRelays') {
      const records = pubkey
        ? await this.query([{ authors: [pubkey], kinds: [10002], limit: 1 }])
        : [];
      const latest = records.sort(
        (a, b) => b.event.created_at - a.event.created_at || a.event.id.localeCompare(b.event.id),
      )[0]?.event;
      const relays: Record<string, { read: boolean; write: boolean }> = {};
      for (const tag of latest?.tags ?? []) {
        if (tag[0] !== 'r' || (tag[2] && !['read', 'write'].includes(tag[2]))) continue;
        try {
          const url = new URL(tag[1]);
          if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash)
            continue;
          const previous = relays[url.href];
          relays[url.href] = {
            read: !!previous?.read || tag[2] !== 'write',
            write: !!previous?.write || tag[2] !== 'read',
          };
        } catch {}
      }
      // These are the user's advertised preferences, not permission to contact
      // these servers. plan()/handle() still enforce the host's relay policy.
      return { relays };
    }
    if (action === 'getProfile')
      return { profile: pubkey ? (await this.profile(pubkey)).profile : null };
    if (action === 'getFollows') return { pubkeys: pubkey ? await this.tags(pubkey, 3) : [] };
    if (action === 'getMutes') return { pubkeys: pubkey ? await this.tags(pubkey, 10000) : [] };
    if (action === 'getBlocked')
      throw new Error('Block lists are not supported by the playback policy');
    // These extended list projections are explicitly unavailable, never invented empty successes.
    throw new Error('This identity list is not supported by the playback policy');
  }
  private async tags(pubkey: string, kind: number) {
    const events = await this.query([{ authors: [pubkey], kinds: [kind], limit: 1 }]);
    return (
      events
        .sort(
          (a, b) => b.event.created_at - a.event.created_at || a.event.id.localeCompare(b.event.id),
        )[0]
        ?.event.tags.filter((t) => t[0] === 'p' && hex.safeParse(t[1]).success)
        .map((t) => t[1]) ?? []
    );
  }
  async profile(target: string) {
    let pubkey = target;
    if (!hex.safeParse(target).success) {
      const decoded = nip19.decode(target);
      if (decoded.type === 'npub') pubkey = decoded.data;
      else if (decoded.type === 'nprofile') pubkey = decoded.data.pubkey;
      else throw new Error('Expected a public profile');
    }
    hex.parse(pubkey);
    const records = await this.query([{ authors: [pubkey], kinds: [0], limit: 1 }]);
    const result = records.sort(
      (a, b) => b.event.created_at - a.event.created_at || a.event.id.localeCompare(b.event.id),
    )[0];
    let profile = null;
    try {
      profile = result ? JSON.parse(result.event.content) : null;
    } catch {}
    return { ok: true, pubkey, profile, result };
  }
  async common(message: Record<string, unknown>) {
    if (message.type === 'common.getProfile')
      return this.profile(z.string().max(4096).parse(message.target));
    if (message.type === 'common.follows')
      return { ok: true, pubkeys: this.pubkey() ? await this.tags(this.pubkey()!, 3) : [] };
    if (message.type === 'common.decodeNip19') {
      const value = z.string().max(4096).parse(message.value);
      if (value.toLowerCase().startsWith('nrelay1')) {
        const decoded = bech32.decode(value as `nrelay1${string}`, 4096);
        const bytes = bech32.fromWords(decoded.words);
        let relay: string | undefined;
        for (let offset = 0; offset < bytes.length;) {
          if (offset + 2 > bytes.length || offset + 2 + bytes[offset + 1] > bytes.length)
            throw new Error('invalid-nip19');
          const type = bytes[offset],
            length = bytes[offset + 1];
          if (type === 0) {
            if (relay !== undefined) throw new Error('invalid-nip19');
            relay = new TextDecoder('utf-8', { fatal: true }).decode(
              bytes.slice(offset + 2, offset + 2 + length),
            );
          }
          offset += length + 2;
        }
        if (!relay || !/^wss?:\/\//.test(relay)) throw new Error('invalid-nip19');
        const url = new URL(relay);
        if (url.username || url.password || url.hash) throw new Error('invalid-nip19');
        return { ok: true, nip19Type: 'nrelay', relay };
      }
      const decoded = nip19.decode(value);
      if (decoded.type === 'nsec') throw new Error('Secret identifiers are not supported');
      if (decoded.type === 'note' || decoded.type === 'npub')
        return { ok: true, nip19Type: decoded.type, hex: decoded.data };
      if (decoded.type === 'nevent') {
        const { id, ...rest } = decoded.data;
        return { ok: true, nip19Type: decoded.type, eventId: id, ...rest };
      }
      return { ok: true, nip19Type: decoded.type, ...decoded.data };
    }
    if (message.type === 'common.encodeNip19') {
      const input = z
        .object({
          type: z.enum(['npub', 'note', 'nprofile', 'nevent', 'naddr', 'nrelay']),
          relay: z.string().max(255).optional(),
          hex: hex.optional(),
          pubkey: hex.optional(),
          eventId: hex.optional(),
          identifier: z.string().max(256).optional(),
          author: hex.optional(),
          kind: z.number().int().min(0).max(65535).optional(),
          relays: z.array(z.string().max(256)).max(8).optional(),
        })
        .parse(message.input);
      let value: string;
      switch (input.type) {
        case 'nrelay': {
          const relay = z.string().min(1).parse(input.relay),
            url = new URL(relay);
          const bytes = new TextEncoder().encode(relay);
          if (
            !['ws:', 'wss:'].includes(url.protocol) ||
            url.username ||
            url.password ||
            url.hash ||
            bytes.length > 255
          )
            throw new Error('invalid-nip19');
          value = bech32.encode(
            'nrelay',
            bech32.toWords(new Uint8Array([0, bytes.length, ...bytes])),
            4096,
          );
          break;
        }
        case 'npub':
          value = nip19.npubEncode(hex.parse(input.hex));
          break;
        case 'note':
          value = nip19.noteEncode(hex.parse(input.hex));
          break;
        case 'nprofile':
          value = nip19.nprofileEncode({ pubkey: hex.parse(input.pubkey), relays: input.relays });
          break;
        case 'nevent':
          value = nip19.neventEncode({
            id: hex.parse(input.eventId),
            author: input.author,
            kind: input.kind,
            relays: input.relays,
          });
          break;
        case 'naddr':
          value = nip19.naddrEncode({
            pubkey: hex.parse(input.pubkey),
            identifier: z.string().parse(input.identifier),
            kind: z.number().parse(input.kind),
            relays: input.relays,
          });
          break;
      }
      return { ok: true, value, nip19Type: input.type };
    }
    throw new Error('Account changes and publishing are disabled in this playback client.');
  }
}

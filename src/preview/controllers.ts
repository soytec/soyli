import { PLAYER_ALLOW, PLAYER_SANDBOX, verifiedDocument } from '#src/runtime/artifact.ts';
import { attachNappletHost } from '#src/runtime/host.ts';
import shim from '@napplet/shim/prelude.global?raw';
import { nappletPrelude } from '#src/runtime/prelude.ts';
import { sha256 } from '#src/protocol/artifact.ts';

declare const SOYLI_CONTROLLER_TESTER: string;
export function setupControllers(signal: AbortSignal) {
  const details = document.querySelector<HTMLDetailsElement>('#controller-details')!;
  const stage = document.querySelector<HTMLElement>('#controller-stage')!;
  let generation = 0;
  let detach: (() => void) | undefined;
  const clear = () => {
    detach?.();
    detach = undefined;
    stage.replaceChildren();
  };
  details.addEventListener(
    'toggle',
    async () => {
      const turn = ++generation;
      clear();
      if (!details.open || signal.aborted) return;
      const bytes = new TextEncoder().encode(SOYLI_CONTROLLER_TESTER);
      // The tester reads controllers exactly as a napplet does: through the shell's broker.
      const doc = await verifiedDocument(bytes, await sha256(bytes), nappletPrelude(shim));
      if (turn !== generation || !details.open || signal.aborted) return;
      const frame = document.createElement('iframe');
      frame.title = 'Controller bench';
      frame.sandbox.value = PLAYER_SANDBOX;
      frame.allow = PLAYER_ALLOW;
      frame.referrerPolicy = 'no-referrer';
      frame.srcdoc = doc;
      frame.style.cssText =
        'display:block;width:100%;height:640px;border:1px solid #c8cbbf;border-radius:12px;margin:12px 0';
      stage.replaceChildren(frame);
      const host = attachNappletHost({
        frame,
        identity: 'controller-bench',
        manifestId: 'controller-bench',
        pubkey: null,
        relays: [],
        prompt: (request) => request?.answer(false),
        files() {},
      });
      detach = () => host.close();
    },
    { signal },
  );
  signal.addEventListener(
    'abort',
    () => {
      generation++;
      clear();
    },
    { once: true },
  );
}

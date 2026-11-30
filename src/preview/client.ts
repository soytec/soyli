import { entryRef, joinConvention } from '#src/backend/multiplayer/directory.ts';
import { presentShellDialog } from '#src/runtime/shell-ui.ts';
import { fileDownloads } from '#src/runtime/file-downloads.ts';
import { inferenceService } from '#src/runtime/llm-service.ts';
import { ConnectionsDialog } from './inference/connections-ui.tsx';
import type { ConnectionState } from './inference/connections-model.ts';
import { previewIntents } from './intent-client.ts';
import { AppearanceControl } from '#src/runtime/components/appearance-control.tsx';
import { shellTheme } from '#src/runtime/appearance.ts';
import type { ExtensionSigner } from 'applesauce-signers';
import { setupManager } from './manager-client.ts';
import shim from '@napplet/shim/prelude.global?raw';
import { loadArtifact, PLAYER_ALLOW, PLAYER_SANDBOX } from '#src/runtime/artifact.ts';
import { nappletPrelude } from '#src/runtime/prelude.ts';
import { missingDomains } from '#src/runtime/capabilities.ts';
import {
  attachNappletHost,
  revocationMessage,
  type HostPrompt,
} from '#src/runtime/host.ts';
import type { ExportFile } from '#src/runtime/filesystem.ts';
import type { PreviewRevision } from './server.ts';
import { setupListing } from './listing-client.ts';
import { setupDiagnostics } from './diagnostics.ts';
import { setupControllers } from './controllers.ts';
import { createRoot } from 'react-dom/client';
import { createElement } from 'react';
import { AgentToolsControl } from '#src/runtime/webmcp/control.tsx';
import { SettingsControl } from '#src/runtime/components/settings-panel.tsx';
import { MediaControls } from '#src/runtime/components/media-controls.tsx';
import { declaredConfig } from '#src/runtime/config-schema.ts';
import { FipsSettings } from '#src/runtime/fips/settings.tsx';
import { MultiplayerSettings } from '#src/runtime/components/multiplayer-settings.tsx';

createRoot(document.querySelector('#appearance')!).render(createElement(AppearanceControl));

const inferenceApi = async <T>(path: string, body?: unknown): Promise<T> => {
  const response = await fetch('/inference/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'X-Soyli-Token': document.querySelector<HTMLMetaElement>('meta[name="soyli-token"]')!.content,
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'Inference settings unavailable.');
  return result;
};
const inferenceRootNode = document.createElement('div');
document.body.append(inferenceRootNode);
const inferenceRoot = createRoot(inferenceRootNode);
const openInference = async () => {
  try {
    const state = await inferenceApi<{ connections: ConnectionState }>('state');
    inferenceRoot.render(
      createElement(ConnectionsDialog, {
        state: state.connections,
        busy: false,
        api: inferenceApi,
        refresh: openInference,
        close: () => inferenceRoot.render(null),
      }),
    );
  } catch (error) {
    window.alert(error instanceof Error ? error.message : 'Could not open AI connections.');
  }
};
const inferenceButton = document.createElement('button');
inferenceButton.textContent = 'AI connections';
inferenceButton.onclick = () => {
  void openInference();
};
document.querySelector('header')?.append(inferenceButton);
const llm = inferenceService(
  inferenceApi,
  () => {
    void openInference();
  },
  'Local soyLI service',
);
const stage = document.querySelector<HTMLElement>('#stage')!;
const status = document.querySelector<HTMLElement>('#status')!;
const dialog = document.querySelector<HTMLDialogElement>('#prompt')!;
const detail = document.querySelector<HTMLElement>('#prompt-detail')!;
const confirm = document.querySelector<HTMLButtonElement>('#confirm')!;
const cancel = document.querySelector<HTMLButtonElement>('#cancel')!;
const later = document.querySelector<HTMLButtonElement>('#later')!;
const link = document.querySelector<HTMLAnchorElement>('#open-link')!;
const exports = document.querySelector<HTMLElement>('#files')!;
const toolsSlot = document.createElement('span');
document.querySelector('#settings')!.before(toolsSlot);
const toolsRoot = createRoot(toolsSlot);
const settingsRoot = createRoot(document.querySelector('#settings')!);
const mediaRoot = createRoot(document.querySelector('#media')!);
const networkRoot = createRoot(document.querySelector('#network-settings')!);
networkRoot.render(
  createElement('div', null, createElement(MultiplayerSettings), createElement(FipsSettings)),
);
let settingsOpen = false;
function settingsChanged(open: boolean) {
  settingsOpen = open;
  if (frame) frame.inert = choice !== null || open;
}
let host: ReturnType<typeof attachNappletHost> | undefined;
let frame: HTMLIFrameElement | undefined;
let choice: HostPrompt | null = null;

let loaded = '';
let pubkey: string | null = null;
let viewerSigner: ExtensionSigner | undefined;
const lifetime = new AbortController();
let previewInfo: PreviewRevision | undefined;
const intents = previewIntents({
  signal: lifetime.signal,
  sourceFrame: () => frame,
  hostOptions: () => ({
    llm,
    theme: shellTheme,
    relays: previewInfo?.relays ?? [],
    servers: previewInfo?.servers ?? [],
    localServers: previewInfo?.servers ?? [],
    uploadServers: previewInfo?.uploadServers ?? [],
    backend: previewInfo?.backend,
    pubkey,
    sign: async (key, template) => {
      const signer = viewerSigner;
      if (!signer || pubkey !== key) throw new Error('Identity changed');
      const event = await signer.signEvent(template);
      if (signer !== viewerSigner || pubkey !== key) throw new Error('Identity changed');
      return event;
    },
    prompt: showPrompt,
    files: showFiles,
  }),
});
setupListing(lifetime.signal);
setupManager(lifetime.signal);
const diagnostics = () => host?.diagnostics() ?? Promise.resolve([]);
setupDiagnostics(diagnostics, lifetime.signal);
setupControllers(lifetime.signal);
// Only the trusted local preview/scenario runner can access this opaque-frame parent.
Object.assign(window, { soyliPreview: { diagnostics } });

const filePicker = document.createElement('input');
filePicker.type = 'file';
filePicker.setAttribute('aria-label', 'Choose files for napplet');
filePicker.hidden = true;
detail.after(filePicker);
detail.style.whiteSpace = 'pre-wrap';
detail.style.overflowWrap = 'anywhere';
detail.style.maxHeight = '50vh';
detail.style.overflowY = 'auto';
filePicker.onchange = () => choice?.selectFiles?.(Array.from(filePicker.files ?? []));
let closePrompt: (() => void) | undefined;
function showPrompt(prompt: HostPrompt | null) {
  choice = prompt;
  filePicker.value = '';
  filePicker.hidden = !prompt?.picker;
  filePicker.accept = prompt?.picker?.accept ?? '';
  filePicker.multiple = prompt?.picker?.multiple ?? false;
  if (prompt?.picker?.directory) filePicker.setAttribute('webkitdirectory', '');
  else filePicker.removeAttribute('webkitdirectory');
  if (frame) frame.inert = prompt !== null || settingsOpen;
  if (!prompt) {
    closePrompt?.();
    closePrompt = undefined;
    return;
  }
  detail.textContent =
    prompt.kind === 'save'
      ? `Save ${prompt.value}? A Download button will appear when the napplet writes the file.`
      : prompt.value;
  confirm.hidden = prompt.kind === 'link' || prompt.kind === 'files';
  confirm.textContent =
    prompt.kind === 'action'
      ? 'Approve & publish'
      : prompt.kind === 'upload'
        ? 'Approve upload'
        : prompt.kind === 'media'
          ? 'Play audio'
          : prompt.kind === 'multiplayer'
            ? 'Allow'
            : prompt.kind === 'network'
              ? 'Connect'
              : 'Save file';
  cancel.textContent = prompt.kind === 'multiplayer' ? 'Block' : 'Cancel';
  later.hidden = prompt.kind !== 'multiplayer';
  link.hidden = prompt.kind !== 'link';
  if (prompt.kind === 'link') link.href = prompt.value;
  closePrompt ??= presentShellDialog(dialog);
  cancel.focus();
}
confirm.onclick = () => choice?.answer(true);
cancel.onclick = () => choice?.answer(false);
later.onclick = () => choice?.dismiss();
link.onclick = () => choice?.answer(true);
dialog.oncancel = (event) => {
  event.preventDefault();
  choice?.dismiss();
};

const downloads = fileDownloads(exports);
function showFiles(files: ExportFile[]) {
  downloads.update(files);
}
window.addEventListener('pagehide', () => downloads.close());

const connect = document.querySelector<HTMLButtonElement>('#connect')!;
connect.onclick = async () => {
  connect.disabled = true;
  try {
    if (pubkey) {
      pubkey = null;
      viewerSigner = undefined;
    } else {
      const { ExtensionSigner } = await import('applesauce-signers');
      const signer = new ExtensionSigner();
      const key = await signer.getPublicKey();
      if (!/^[a-f0-9]{64}$/.test(key))
        throw new Error('The extension returned an invalid public key.');
      pubkey = key;
      viewerSigner = signer;
    }
    host?.updateIdentity(pubkey);
    intents.updateIdentity(pubkey);
    connect.textContent = pubkey ? 'Disconnect' : 'Connect browser extension';
    status.textContent = pubkey ? 'Connected' : 'Guest preview';
  } catch {
    status.textContent = 'Could not connect. Unlock a Nostr browser extension and try again.';
  } finally {
    connect.disabled = false;
  }
};
document.querySelector<HTMLButtonElement>('#reload')!.onclick = () => {
  loaded = '';
};
async function refresh() {
  try {
    const response = await fetch(new URL('revision', location.href), {
      cache: 'no-store',
      signal: lifetime.signal,
    });
    const info: PreviewRevision & { error?: string } = await response.json();
    if (!response.ok) throw new Error(info.error ?? 'Could not read local source.');
    if (info.id === loaded) return;
    previewInfo = info;
    intents.update(info);
    host?.close();
    host = undefined;
    stage.replaceChildren();
    frame = undefined;
    loaded = info.id;
    delete document.documentElement.dataset.nappletRevoked;
    status.textContent = 'Verifying preview…';
    const missing = missingDomains(info.requires);
    if (missing.length) throw new Error(`Unsupported required capabilities: ${missing.join(', ')}`);
    let declaration: ReturnType<typeof declaredConfig> = {};
    const doc = await loadArtifact(
      info.artifactHash,
      lifetime.signal,
      (verifiedHtml) => {
        declaration = declaredConfig(verifiedHtml);
        return nappletPrelude(shim, declaration, undefined, true);
      },
      {
        localUrl: new URL(`artifacts/${info.artifactHash}`, location.href).href,
        credentials: 'same-origin',
      },
    );
    frame = document.createElement('iframe');
    frame.title = 'Your napplet';
    frame.sandbox.value = PLAYER_SANDBOX;
    frame.allow = PLAYER_ALLOW;
    frame.referrerPolicy = 'no-referrer';
    frame.srcdoc = doc;
    // Attach before the child's bootstrap can post shell.ready.
    stage.replaceChildren(frame);
    host = attachNappletHost({
      mouseSurface: frame.parentElement ?? undefined,
      llm,
      intent: { workspace: intents.workspace, catalogId: info.intentCatalogId },
      theme: shellTheme,
      backend: info.backend,
      roomEntry: (() => {
        const q = new URLSearchParams(location.search);
        if (
          !info.backend ||
          !info.gameAddress ||
          !info.intentTags.some((t) => t[0] === 'z' && t[1] === 'game') ||
          !info.intentTags.some((t) => t[0] === 'i' && t[1] === joinConvention) ||
          info.backend.pubkey !== q.get('provider')
        )
          return;
        const ref = entryRef.safeParse({
          version: 1,
          provider: info.backend.pubkey,
          room: q.get('room'),
          protocol: q.get('protocol'),
          napplet: info.gameAddress,
        });
        return ref.success ? ref.data : undefined;
      })(),
      backendIdentity: info.backendIdentity,
      backendAliases: info.backendAliases,
      media: (session) =>
        mediaRoot.render(session ? createElement(MediaControls, { media: session }) : null),
      frame,
      // NIP-5D replacement evidence. Do not reload automatically: a self-navigating
      // napplet must not drive a reload loop. Saving or Reload creates a fresh frame.
      revoked: (reason) => {
        host = undefined;
        frame = undefined;
        stage.replaceChildren();
        document.documentElement.dataset.nappletRevoked = reason;
        status.textContent = revocationMessage(reason, 'creator');
      },
      identity: info.hostIdentity,
      manifestId: info.id,
      relays: info.relays,
      servers: info.servers,
      uploadServers: info.uploadServers,
      title: 'Local preview',
      sign: async (key, template) => {
        const signer = viewerSigner;
        if (!signer || pubkey !== key) throw new Error('Identity changed');
        const event = await signer.signEvent(template);
        if (signer !== viewerSigner || pubkey !== key) throw new Error('Identity changed');
        return event;
      },
      localServers: info.servers,
      pubkey,
      prompt: showPrompt,
      files: showFiles,
      declaration,
      agentTools: (session) => toolsRoot.render(createElement(AgentToolsControl, { session })),
      configuration: (session) =>
        settingsRoot.render(
          session
            ? createElement(SettingsControl, {
                session,
                title: 'Local preview',
                onOpenChange: settingsChanged,
              })
            : null,
        ),
    });
    status.textContent = 'Local preview · saved changes reload automatically';
  } catch (error) {
    host?.close();
    host = undefined;
    stage.replaceChildren();
    frame = undefined;
    // Retrying is safe and lets transient errors recover without another source edit.
    loaded = '';
    status.textContent = error instanceof Error ? error.message : 'Preview unavailable.';
  } finally {
    if (!lifetime.signal.aborted) setTimeout(() => void refresh(), 700);
  }
}
window.addEventListener('pagehide', () => {
  lifetime.abort();
  host?.close();
  toolsRoot.unmount();
  settingsRoot.unmount();
  mediaRoot.unmount();
  networkRoot.unmount();
  showFiles([]);
});
void refresh();

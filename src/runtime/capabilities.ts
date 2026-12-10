/** Implemented NAP surfaces. Individual operations remain subject to host policy. */
export const RUNTIME_DOMAINS = [
  'shell',
  'llm',
  'identity',
  'intent',
  'storage',
  'theme',
  'keys',
  'resource',
  'relay',
  'outbox',
  'count',
  'common',
  'link',
  'fs',
  'upload',
  'lists',
  'config',
  'media',
  'cvm',
  'webrtc',
  'gamepad',
] as const;
export const RUNTIME_PROFILE = 'space-playback-11-shim-043';

// Only request types understood by this host. Notifications, responses and future
// operations must be ignored, including unknown operations in supported domains.
export const HOST_REQUESTS = new Set(
  Object.entries({
    llm: ['select', 'describe', 'generate', 'cancel'],
    intent: ['invoke', 'available', 'handlers'],
    upload: ['info', 'upload', 'status'],
    lists: ['supported', 'add', 'remove'],
    cvm: [
      'discover',
      'request',
      'close',
      'registry.list',
      'registry.has',
      'registry.describe',
      'registry.call',
    ],
    webrtc: ['open', 'send', 'sendBytes', 'close'],
    config: ['registerSchema', 'get', 'subscribe', 'unsubscribe', 'openSettings'],
    identity: [
      'getPublicKey',
      'getRelays',
      'getProfile',
      'getFollows',
      'getList',
      'getZaps',
      'getMutes',
      'getBlocked',
      'getBadges',
    ],
    storage: ['get', 'set', 'remove', 'keys'],
    theme: ['get'],
    keys: ['registerAction', 'unregisterAction', 'forward'],
    resource: ['info', 'bytes', 'bytesMany', 'cancel'],
    relay: ['query', 'subscribe', 'close', 'publish', 'publishEncrypted'],
    outbox: ['getEvent', 'query', 'subscribe', 'close', 'publish', 'resolveRelays'],
    count: ['query'],
    common: [
      'encodeNip19',
      'decodeNip19',
      'getProfile',
      'follows',
      'follow',
      'unfollow',
      'react',
      'report',
    ],
    link: ['open'],
    gamepad: ['subscribe', 'unsubscribe'],
    fs: [
      'info',
      'pickFile',
      'pickFiles',
      'pickDirectory',
      'pickSaveFile',
      'stat',
      'list',
      'read',
      'write',
      'mkdir',
      'remove',
      'move',
      'watch',
      'unwatch',
    ],
  }).flatMap(([domain, actions]) => actions.map((action) => `${domain}.${action}`)),
);
export const missingDomains = (required: readonly string[]) =>
  required.filter((domain) => !(RUNTIME_DOMAINS as readonly string[]).includes(domain));

export type DomainMetadata = {
  /** Human-readable display label for the capability domain. */
  label: string;
  /** Concise plain-language summary of what the domain enables. */
  summary: string;
};

export type DomainDescription = DomainMetadata & {
  id: string;
  supported: boolean;
};

/**
 * Plain-language metadata for known NAP domains (all `@napplet/core@0.46.0`
 * domains plus notable upstream drafts). Consumers should fall back via
 * {@link describeDomain} for unknown third-party domain IDs.
 */
export const DOMAIN_METADATA: Readonly<Record<string, DomainMetadata>> = Object.freeze({
  shell: { label: 'Shell', summary: 'Host handshake and capability discovery' },
  identity: { label: 'Identity', summary: 'Signed-in Nostr public key, profile, and relay lists' },
  storage: { label: 'Storage', summary: 'Scoped local key-value saves' },
  theme: { label: 'Theme', summary: 'Host light/dark colors and live appearance updates' },
  keys: { label: 'Keyboard', summary: 'Named keyboard actions and focused Escape forwarding' },
  resource: { label: 'Resources', summary: 'Verified HTTPS, Blossom, and data byte fetching' },
  relay: { label: 'Relay', summary: 'Direct Nostr relay queries and live subscriptions' },
  outbox: { label: 'Outbox', summary: 'NIP-65 routed Nostr reads and consented publishing' },
  count: { label: 'Count', summary: 'NIP-45 aggregate event counts from relays' },
  common: { label: 'Social', summary: 'Profiles, follows, reactions, reports, and NIP-19 helpers' },
  link: { label: 'Links', summary: 'Host-confirmed external HTTPS link opening' },
  fs: { label: 'Files', summary: 'Session files, user-picked imports, and downloads' },
  upload: { label: 'Upload', summary: 'Consented Blossom file uploads' },
  lists: { label: 'Lists', summary: 'Public NIP-51 and NIP-65 list management' },
  config: { label: 'Settings', summary: 'Schema-validated napplet settings UI' },
  media: { label: 'Media', summary: 'Coordinated audio playback and host media controls' },
  intent: { label: 'Intents', summary: 'Cross-napplet action dispatch and handler routing' },
  cvm: { label: 'ContextVM', summary: 'Encrypted Nostr MCP backend and registry calls' },
  webrtc: { label: 'WebRTC', summary: 'Host-brokered peer-to-peer multiplayer data channels' },
  gamepad: { label: 'Gamepad', summary: 'Focus-scoped game controller input' },
  llm: { label: 'AI / LLM', summary: 'User-selected model inference with consent' },
  inc: { label: 'Inter-napplet comms', summary: 'Direct multi-pane messaging between running napplets' },
  dm: { label: 'Direct messages', summary: 'Encrypted Nostr direct messages' },
  notify: { label: 'Notifications', summary: 'Shell-rendered notifications and badges' },
  navigation: { label: 'Navigation', summary: 'Committed-location reporting and intent history' },
  catalog: { label: 'Catalog', summary: 'Installed napplet and handler catalog inspection' },
  blossom: { label: 'Blossom', summary: 'Low-level Blossom server and blob management' },
  ble: { label: 'Bluetooth LE', summary: 'Runtime-mediated Bluetooth LE device access' },
  serial: { label: 'Serial', summary: 'Runtime-mediated hardware serial ports' },
  torrent: { label: 'BitTorrent', summary: 'Host-managed BitTorrent downloads and seeding' },
  soulseek: { label: 'Soulseek', summary: 'Host-managed Soulseek file search and transfers' },
  neighbor: { label: 'Nearby peers', summary: 'Local-network peer discovery' },
  value: { label: 'Payments', summary: 'Host-mediated Lightning/Cashu payment requests' },
  mesh: { label: 'Mesh', summary: 'Retired experimental mesh transport' },
});

const SUPPORTED_DOMAIN_SET = new Set<string>(RUNTIME_DOMAINS);

export function describeDomain(id: string): DomainDescription {
  const known = Object.hasOwn(DOMAIN_METADATA, id) ? DOMAIN_METADATA[id] : undefined;
  return {
    id,
    label: known?.label ?? id,
    summary: known?.summary ?? `Capability domain "${id}"`,
    supported: SUPPORTED_DOMAIN_SET.has(id),
  };
}

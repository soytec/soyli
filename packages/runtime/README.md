# @soytec/runtime

Browser-safe pure-ESM NIP-5D napplet playback host, port-bound prelude, capability sessions (Storage, Filesystem, Intents, Outbox, Media, Keys, Config, Gamepad, Mouse Capture, WebRTC, CVM, FIPS, WebMCP, LLM), optional React shell controls, and shared Nostr/CVM client primitives.

- Zero Node.js or Bun-only imports (safe in browsers, Vite/TanStack Start, Bun, and Node).
- Depends on `@soytec/protocol`; `react` and `react-dom` are optional peer dependencies required only for `./components/*`, `./fips/settings`, and `./webmcp/control`.
- Built from `soytec/soyli` (`bun run packages:build`).
- Licensed under MIT.

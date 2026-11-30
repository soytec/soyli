# soyLI releases and update channel

Standalone soyLI binaries are distributed through GitHub Releases on
[`soytec/soyli`](https://github.com/soytec/soyli/releases) (GitHub repository ID
`1429634970`), while `https://napplet.soy/install.sh` and `/cli/download/*`
continue to serve the public installer and downloads.

## Release-channel migration (`soyli-v0.36.0` bridge plan)

Installations through `0.35.0` were published from `soytec/napplet-soy`
(repository ID `1370998066`). To move existing users cleanly onto `soytec/soyli`
without breaking `soyli update`:

1. **Channel cutover in source (`soytec/soyli`):**
   - `soyli update` and `soyli doctor` query
     `https://api.github.com/repositories/1429634970/releases/latest`
     (`soytec/soyli`), preserving repository-ID resilience across renames or
     transfers and refusing redirects.
   - `support/install.sh` downloads from
     `https://github.com/soytec/soyli/releases/download/soyli-v<version>` first
     and falls back on HTTP `404` only (when `NAPPLET_DOWNLOAD_BASE` is unset)
     to `https://github.com/soytec/napplet-soy/releases/download/soyli-v<version>`.
   - Release URL validation recognizes `soytec/soyli` as canonical and accepts
     the `soytec/napplet-soy` bridge URL without trusting arbitrary hosts.
2. **One dual-published bridge release (`soyli-v0.36.0`):**
   - Publish identical `soyli-v0.36.0` platform archives and checksums to both
     `soytec/soyli` and `soytec/napplet-soy`.
   - Existing `<= 0.35.0` users discover `0.36.0` on `soytec/napplet-soy`, verify
     its checksum, and install the `0.36.0` binary whose updater now points at
     `soytec/soyli` (`1429634970`).
   - Subsequent releases (`>= 0.37.0` / `0.36.1`) publish only to `soytec/soyli`.
3. **Public npm packages (`@soytec/*`):**
   - `@soytec/protocol`, `@soytec/runtime`, and `@soytec/creator` are built as
     pure-ESM packages (`bun run packages:build`, verified with
     `bun run packages:verify`) from `soytec/soyli` for downstream consumption by
     `soytec/napplet-services` (Bun 1.3.8+ `legacy-x64` and Bun 1.4.3) and
     `soytec/napplet-soy` (browser-safe SSR/SPA web shell).

## 0.35.0 baseline reconciled from `soytec/napplet-soy`

This branch reconciles `soytec/soyli` with `soytec/napplet-soy` `main` through
`a732a92` (`soyli-v0.35.0`), including:

- NIP-5D private `MessagePort` identity binding, port intrinsic capture, and
  `@napplet/shim@0.35.0`
- Brokered `NAP-GAMEPAD` isolation (`PLAYER_ALLOW`), CLI intent target isolation,
  draft #130 integration, and the non-`Navigator` runtime guard
- Player-activated relative mouse capture in preview
- Isolated `NAP-LLM` reference, native CVM checkout runtime (`@contextvm/sdk`
  `0.14.3`), and fullscreen shell dialogs/activity notifications
- Experimental shared FIPS resource sessions and connection dashboard (`soy.fips/1`)
- Experimental `NAP-WEBMCP` agent tools (`soy.webmcp/1`) and fullscreen file exports
- CEP-15 CVM schema discovery indexing and Playing Now opt-in room discovery
- Standalone HTML remix checks, workshop Git `GIT_OPTIONAL_LOCKS=0` read fix,
  portable icon validation fixtures, and archetype creator guidance
- Migrated `flake.nix` / `nix/*` packaging (Bun `1.4.3` hashes pinned; refresh
  `nodeModules.outputHash` on Linux via `bun run update:nix-hashes`)

## Automated release publication

Tagging `soyli-v<version>` on `soytec/soyli` triggers two workflows in parallel:

- `.github/workflows/soyli-release.yml`: validates `distribution/version.json`,
  `support/install.sh`, and `packages/{protocol,runtime,creator}/package.json`,
  runs typechecks, package verification (Bun `1.4.3` and `1.3.8`), and unit/browser
  tests, builds and smoke-tests all four native platform archives (`darwin-arm64`,
  `darwin-x64`, `linux-arm64`, `linux-x64` baseline), verifies archive path safety
  and checksums, and publishes the GitHub Release (`SHA256SUMS`, `release-manifest.json`,
  `install.sh`, and platform archives/checksums) via `scripts/cli-github-release.ts`.
- `.github/workflows/packages-publish.yml`: verifies and packs
  `@soytec/protocol`, `@soytec/runtime`, and `@soytec/creator` and publishes them
  to npmjs.org in dependency order with GitHub Actions OIDC provenance (`--provenance`).

# Standalone CLI migration

Imported from the local `napplet-soy` checkout at Git HEAD
`9895ad86b8cd3aed9d18908d9e8496e82f7981fe` on 2026-10-22. This identifies the
source checkout; the imported files reflect its working tree. Original MIT
license and bundled upstream license notices are preserved.

## Upstream sync

CLI, runtime, protocol, preview, creator guidance, and packaging changes through
upstream commit `a732a92986d8a375b45dcbb9cc048ab16631b310` (`soytec/napplet-soy`
`main`, `soyli-v0.35.0`) have been reconciled into `soytec/soyli`'s standalone
`src/` layout. This includes:

- NIP-5D port-bound identity, private port intrinsic capture, and `@napplet/shim@0.35.0`
- Brokered `NAP-GAMEPAD` isolation (`PLAYER_ALLOW`), CLI intent target isolation,
  draft #130 integration, and the non-`Navigator` runtime guard
- Player-activated relative mouse capture in preview
- Isolated `NAP-LLM` reference, native CVM checkout runtime (`@contextvm/sdk@0.14.3`),
  and fullscreen shell dialogs/exports
- Shared FIPS resource sessions and connection dashboard (`soy.fips/1`)
- Experimental `NAP-WEBMCP` preview agent tools (`soy.webmcp/1`)
- CEP-15 CVM schema discovery indexing and opt-in Playing Now room discovery
- Standalone HTML remix checks, workshop Git read lock fix (`GIT_OPTIONAL_LOCKS=0`),
  portable icon test fixtures, and 0.35.0 archetype/controller/FIPS/WebMCP guidance
- Pure-ESM `@soytec/protocol`, `@soytec/runtime`, and `@soytec/creator` package
  definitions (`packages/*`) verified with `bun run packages:verify`
- Migrated `flake.nix` / `nix/*` packaging targeting `.bun-version` (`1.4.3`)
  and updated release-channel prep (`soytec/soyli`, repo ID `1429634970`) with
  `soyli-v0.36.0` bridge-release compatibility; see [CLI-RELEASES.md](CLI-RELEASES.md)
  and [NIX.md](NIX.md).

The standalone paths, build scripts and exact Bun 1.4.3 build requirement are
preserved. Website, Studio, wallet, deployment and service/browser integration
suites remain outside this repository. This is a source port, not a Git-history
merge.

The CLI is the primary application: source lives in `src`, regression tests in
`src/__tests__`, and templates, support files, vendor snapshots, and distribution
metadata live at the repository root.

The CLI source, regression tests, templates, Rust helpers, distribution metadata,
vendor snapshots, and the shared source files it imports are local to this repo.
Creator guides and preview styles are included. The installer embedded by the
update command lives in `support`, with no dependency on a web app.
Dependency versions are retained from the source project and locked locally.

`bun run build` compiles for the host platform and embeds preview assets. It stages
both supported Playwright profiles and ws alongside the executable. Keep `dist/lib`
with the binary when relocating it. Browser installation is a separate, on-demand
operation, as in the original CLI.

The NIP-5D media/source migration ports behavior from napplet-soy's
`50005bf774c38a0e094e207e3c0f0779ce5a6c19`, with standalone imports and tests.
Fresh publication uses the `c041f84` screenshot/preview and HTTPS source-archive
forms. Legacy media and archives remain readable; frozen journal jobs preserve
their original signatures. Standard media readers also accept an omitted MIME
and retain the first eight usable screenshots. See [creator metadata](NIP5D-CREATOR.md).
This is a source change, not a standalone release or installer-channel cutover.

## Remaining release work

- Refresh `nodeModules.outputHash` in `nix/package.nix` on a Linux host with Nix
  (`bun run update:nix-hashes`) and run `bun run check:nix` before enabling Nix
  release gating.
- Cut the coordinated `soyli-v0.36.0` bridge release to both `soytec/soyli` and
  `soytec/napplet-soy` (see [CLI-RELEASES.md](CLI-RELEASES.md)), and publish
  `@soytec/protocol`, `@soytec/runtime`, and `@soytec/creator` to npm when
  authorized.
- Website, hosted Studio, and catalog/API deployment remain in `soytec/napplet-soy`
  and `soytec/napplet-services`.

Public network destinations and pinned downloads remain external services, as
required by the CLI's publishing and toolchain behavior. Self-contained here means
all CLI implementation and bundled resources belong to this repository.

## Verification

The 2026-11-09 media/source migration passes type checking, the full 188-test suite,
a native executable build and the relocated-distribution smoke test on Bun 1.4.3 /
macOS ARM64. The final shared-reader synchronization separately passes all 11
protocol tests, including optional MIME, duplicate fields, eight-item subsets and
legacy compatibility. Publication tests verify exact new tags, public archive hashes,
and both signed and unsigned frozen legacy media jobs. No public publication,
release or installer-channel change was performed.

The 2026-11-01 sync passes 154 tests across 29 files, type checking, a host
executable build and the relocated-distribution smoke test on Bun 1.4.3/Linux
x64. Tests used `TMPDIR=/var/tmp/soyli-validation` because this environment's
`/tmp/.git` causes account-safety checks to reject test account directories.

The imported CLI suite passes 87 tests. Type checking and a host executable build
pass on Bun 1.4.3/Linux x64. `bun scripts/smoke.ts` copies the built distribution
to a temporary directory outside this checkout, scaffolds a project, starts its
preview, and checks its HTTP response. Hosted publication and other platforms
have not been verified as part of this migration.

# soyLI with Nix

The repository is a Nix flake that builds soyLI from source for `x86_64-linux` and
`aarch64-linux`. macOS is not packaged yet: it needs the separate Playwright
compatibility build that the release archives ship for older Macs. Use the
[installer](https://napplet.soy/cli) there.

```sh
nix run github:soytec/soyli -- new my-napplet
nix profile install github:soytec/soyli
```

## NixOS

```nix
{
  inputs.soyli.url = "github:soytec/soyli";

  outputs = { nixpkgs, soyli, ... }: {
    nixosConfigurations.my-host = nixpkgs.lib.nixosSystem {
      modules = [
        soyli.nixosModules.default
        { programs.soyli.enable = true; }
      ];
    };
  };
}
```

| Option                          | Default       | Effect                                                                                                                                     |
| ------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `programs.soyli.enable`         | `false`       | Installs `soyli` (and the legacy `napplet-space` alias) system-wide.                                                                       |
| `programs.soyli.package`        | flake package | The soyLI package to install.                                                                                                              |
| `programs.soyli.keyring.enable` | `true`        | Enables GNOME Keyring as the Secret Service used for local private keys. Disable it when another provider such as KeePassXC is configured. |

The module adds no service. Without a desktop session, local private keys need an
unlocked Secret Service on a D-Bus session bus. Remote-signer file sessions need
neither, and `SOYLI_DANGEROUS_PLAINTEXT_KEYS=1` remains the explicit development
fallback. `overlays.default` provides `pkgs.soyli` for other configurations.

## What differs from the release archive

The package compiles `src/index.ts` with the exact pinned Bun version from
`.bun-version` (`1.4.3`) and the embedded preview as the release build, with
`--distribution nix`. The executable and its `lib/` support files live in the
store. The `soyli` wrapper supplies:

- **Project toolchain:** `SOYLI_NODE` and `SOYLI_PNPM` point at nixpkgs Node and the
  pinned pnpm tarball, so nothing is downloaded or extracted at runtime. The Node
  version is still checked against `vendor/toolchain.json`. The writable
  toolchain cache (`~/.cache/napplet-space/toolchains`) holds only the pnpm link
  and Rust helper tools.
- **Browser:** `PLAYWRIGHT_BROWSERS_PATH` defaults to nixpkgs' Playwright Chromium
  for the same Playwright version. `soyli run test:conformance` checks the
  project's own Playwright driver and reuses its compatible headless Chromium
  and FFmpeg without running the installer or writing into the store. A missing
  or mismatched browser reports `CONFORMANCE_BROWSER` before the project script
  starts. Update the flake/package and rebuild, align the project's Playwright
  version, or set `PLAYWRIGHT_BROWSERS_PATH` to an existing compatible cache.
  Nix builds never auto-download browsers for this command. Ordinary release
  installations still download missing compatible browsers automatically.
- **Credentials:** libsecret and glib are on the loader path that `Bun.secrets` uses.
  soyLI restores the caller's `LD_LIBRARY_PATH` for the programs it starts
  (Git, browser openers, coturn), so they do not inherit those libraries.
- **Git:** nixpkgs Git is appended to `PATH` as a fallback; a Git already on `PATH`
  is preferred.

`soyli update` refuses with `UPDATE_INSTALLATION` and points to the flake input or
profile instead; `soyli doctor` still reports the latest published release. Update
with `nix flake update soyli` and a rebuild, or `nix profile upgrade`.

## Maintaining the package

The build intentionally fails when nixpkgs drifts from the CLI's pins:
`nodejs_24` must equal the Node pin in `vendor/toolchain.json`, and
`playwright-driver` must equal `@playwright/test`. Update the pins and nixpkgs
together.

`soyli-node-modules` is a fixed-output derivation of `bun install --linker=hoisted`
over `package.json`, `bun.lock`, and `patches/`. The build verifies the pinned
`playwright` and `playwright-core` versions and pins duplicate `.bin` symlinks
(`playwright` and `playwright-core`) so identical locked dependencies hash
reproducibly across hosts and rebuilds.

> **Migration note:** After porting `flake.nix` and `nix/*` into `soytec/soyli`
> or changing dependencies/lockfiles, refresh `nodeModules.outputHash` on a Linux
> host with Nix (`bun run update:nix-hashes`) and verify with `bun run check:nix`.
> The Bun 1.4.3 Linux asset hashes (`x86_64-linux` baseline and `aarch64-linux`)
> are already pinned in `nix/package.nix`.

Before pushing changes to dependencies, Nix inputs, CLI/shared source, embedded
creator guides or preview assets, run the same deterministic validation as CI:

```sh
bun run check:nix
# Or without Bun installed:
bash scripts/nix-check.sh
```

After a dependency change causes a `nodeModules` hash mismatch:

```sh
bun run update:nix-hashes
# Or: bash scripts/nix-update-hashes.sh
```

Changing `.bun-version` also requires updating the two Bun release hashes in
`nix/package.nix`.

```sh
nix build .#soyli && ./result/bin/soyli doctor
nix flake check path:.   # ordinary check without forced rebuilds
```

The VM test (`nix/test.nix`) checks offline doctor, the Nix-managed update refusal,
the shell's browser check and the actual upstream `soyli run test:conformance`
command with packaged Chromium, actionable recovery for an incompatible browser
cache, setup and scripts with the store toolchain, and an account key stored
through GNOME Keyring.

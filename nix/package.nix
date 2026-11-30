{
  pkgs,
  src,
  systems,
}:
let
  inherit (pkgs) lib stdenvNoCC;

  version = (lib.importJSON ../distribution/version.json).version;
  toolchain = lib.importJSON ../vendor/toolchain.json;
  rootPackage = lib.importJSON ../package.json;
  bunVersion = lib.trim (builtins.readFile ../.bun-version);
  playwrightVersion = rootPackage.devDependencies."@playwright/test";

  # Release builds are pinned to .bun-version (scripts/cli-compile.ts); keep Nix on it.
  bun = pkgs.bun.overrideAttrs (
    finalAttrs: previous: {
      version = bunVersion;
      src =
        finalAttrs.passthru.sources.${stdenvNoCC.hostPlatform.system}
          or (throw "soyli: Bun ${bunVersion} is not packaged for ${stdenvNoCC.hostPlatform.system}");
      passthru = previous.passthru // {
        sources = {
          "x86_64-linux" = pkgs.fetchurl {
            url = "https://github.com/oven-sh/bun/releases/download/bun-v${finalAttrs.version}/bun-linux-x64-baseline.zip";
            hash = "sha256-H8LtrIQxApCeOhvh2NmALMYHHPB05n6IIx9P/g+LOXs=";
          };
          "aarch64-linux" = pkgs.fetchurl {
            url = "https://github.com/oven-sh/bun/releases/download/bun-v${finalAttrs.version}/bun-linux-aarch64.zip";
            hash = "sha256-76mBPaXtckI7+Ef5FujSxHwNd2rdlyNUAmp14Q2pqiE=";
          };
        };
      };
    }
  );

  # soyLI checks the exact Node version and Playwright browser revisions at runtime.
  nodejs =
    assert lib.assertMsg (pkgs.nodejs_24.version == toolchain.node.version)
      "soyli pins Node ${toolchain.node.version} (vendor/toolchain.json) but nixpkgs has ${pkgs.nodejs_24.version}.";
    pkgs.nodejs_24;
  playwrightBrowsers =
    assert lib.assertMsg (
      pkgs.playwright-driver.version == playwrightVersion
    ) "soyli pins Playwright ${playwrightVersion} but nixpkgs has ${pkgs.playwright-driver.version}.";
    pkgs.playwright-driver.browsers.override {
      withFirefox = false;
      withWebkit = false;
    };

  pnpm = stdenvNoCC.mkDerivation {
    pname = "soyli-pnpm";
    version = toolchain.pnpm.version;
    src = pkgs.fetchurl {
      url = toolchain.pnpm.url;
      hash = toolchain.pnpm.integrity;
    };
    dontBuild = true;
    dontFixup = true;
    installPhase = ''
      mkdir -p "$out"
      cp -R . "$out/package"
    '';
  };

  # Only manifests, dependency patches and the lockfile, so other source edits do not refetch dependencies.
  dependencySource = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../bun.lock
      ../patches
    ];
  };

  nodeModules = stdenvNoCC.mkDerivation {
    pname = "soyli-node-modules";
    inherit version;
    src = dependencySource;

    impureEnvVars = lib.fetchers.proxyImpureEnvVars ++ [
      "GIT_PROXY_COMMAND"
      "SOCKS_SERVER"
    ];

    nativeBuildInputs = [
      bun
      pkgs.writableTmpDirAsHomeHook
    ];

    dontConfigure = true;

    # Development dependencies are needed: the build bundles preview assets and
    # ships playwright-core next to the binary.
    buildPhase = ''
      runHook preBuild

      export BUN_INSTALL_CACHE_DIR="$(mktemp -d)"
      bun install \
        --cpu="*" \
        --os="*" \
        --linker=hoisted \
        --frozen-lockfile \
        --ignore-scripts \
        --no-progress

      # Verify hoisted Playwright packages match the pinned version and pin duplicate
      # .bin links (@playwright/test + playwright, playwright-core + playwright-core-mac-compat)
      # so fixed-output hashing is deterministic across hosts and rebuilds.
      for pkg in playwright playwright-core; do
        if [ ! -f "node_modules/$pkg/package.json" ]; then
          echo "soyli: locked $pkg ${playwrightVersion} is missing from node_modules" >&2
          exit 1
        fi
      done
      EXPECTED_PLAYWRIGHT_VERSION="${playwrightVersion}" bun -e '
        const expected = process.env.EXPECTED_PLAYWRIGHT_VERSION;
        for (const pkg of ["playwright", "playwright-core"]) {
          const actual = (await Bun.file("node_modules/" + pkg + "/package.json").json()).version;
          if (actual !== expected) {
            console.error("soyli: expected " + pkg + "@" + expected + ", got " + actual);
            process.exit(1);
          }
        }
      '
      if [ -d node_modules/.bin ]; then
        ln -sfn "../@playwright/test/cli.js" node_modules/.bin/playwright
        ln -sfn "../playwright-core/cli.js" node_modules/.bin/playwright-core
      fi

      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall

      mkdir -p "$out"
      cp -R node_modules "$out/"

      runHook postInstall
    '';

    # Fixup can embed host-specific Nix store paths in the fixed-output tree.
    dontFixup = true;

    # Refresh on Linux with `bun run update:nix-hashes` (or `bash scripts/nix-update-hashes.sh`)
    # after dependency/lockfile changes, then verify with `bun run check:nix`.
    outputHash = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    outputHashAlgo = "sha256";
    outputHashMode = "recursive";
  };

  soyli = stdenvNoCC.mkDerivation {
    pname = "soyli";
    inherit version src;

    nativeBuildInputs = [
      bun
      pkgs.makeWrapper
      pkgs.writableTmpDirAsHomeHook
    ];

    configurePhase = ''
      runHook preConfigure

      cp -R ${nodeModules}/. .
      chmod -R u+w node_modules

      runHook postConfigure
    '';

    buildPhase = ''
      runHook preBuild

      bun scripts/cli-compile.ts "$PWD/soyli" ${version} \
        --preview-assets \
        --distribution nix

      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall

      # Same layout as a release archive: lib/ sits next to the real executable.
      libexec="$out/libexec/soyli"
      mkdir -p "$libexec/lib" "$out/bin" "$out/share/doc/soyli"
      install -m 755 soyli "$libexec/soyli"
      cp -RL node_modules/playwright-core "$libexec/lib/playwright-core"
      cp -RL "$(dirname "$(bun -e 'console.log(require.resolve("ws/package.json"))')")" \
        "$libexec/lib/ws"
      cp LICENSE distribution/NOTICE.txt "$out/share/doc/soyli/"

      # Bun.secrets dlopens libsecret and glib. The loader reads LD_LIBRARY_PATH once at
      # startup; soyli then restores the caller's value so child processes (git, browsers,
      # xdg-open) do not inherit these libraries.
      makeWrapper "$libexec/soyli" "$out/bin/soyli" \
        --set SOYLI_NODE ${lib.getExe nodejs} \
        --set SOYLI_PNPM ${pnpm}/package/bin/pnpm.cjs \
        --set-default PLAYWRIGHT_BROWSERS_PATH ${playwrightBrowsers} \
        --run 'export SOYLI_HOST_LD_LIBRARY_PATH="''${LD_LIBRARY_PATH-}"' \
        --prefix LD_LIBRARY_PATH : ${
          lib.makeLibraryPath [
            pkgs.libsecret
            pkgs.glib
          ]
        } \
        --suffix PATH : ${lib.makeBinPath [ pkgs.git ]}
      # Older generated projects can keep using their original command.
      ln -s soyli "$out/bin/napplet-space"

      runHook postInstall
    '';

    # A compiled Bun executable carries its bundle after the ELF image; stripping drops it.
    dontStrip = true;

    passthru = {
      inherit
        bun
        nodeModules
        nodejs
        pnpm
        playwrightBrowsers
        ;
    };

    meta = {
      description = "soyLI, the napplet.soy creator CLI";
      homepage = "https://github.com/soytec/soyli";
      license = lib.licenses.mit;
      mainProgram = "soyli";
      platforms = systems;
    };
  };
in
{
  default = soyli;
  inherit soyli nodeModules;
}

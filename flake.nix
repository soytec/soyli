{
  description = "soyLI - the napplet.soy creator CLI";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs, ... }:
    let
      # Darwin needs the separate macOS-compatible Playwright build; not packaged yet.
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];

      forAllSystems =
        f:
        nixpkgs.lib.genAttrs systems (
          system:
          f system (
            import nixpkgs {
              inherit system;
            }
          )
        );

      sourceExclusions = [
        ".cache"
        ".git"
        ".github"
        ".local"
        "AGENDA.md"
        "dist"
        "node_modules"
        "output"
        "playwright-report"
        "result"
        "test-results"
      ];

      cleanSource = nixpkgs.lib.cleanSourceWith {
        src = ./.;
        filter = path: _type: !(nixpkgs.lib.elem (baseNameOf path) sourceExclusions);
      };

      # Only package inputs: unrelated docs, maintenance scripts and local files
      # should not invalidate the compiled CLI. Still exclude generated files.
      src = nixpkgs.lib.fileset.toSource {
        root = ./.;
        fileset = nixpkgs.lib.fileset.intersection (nixpkgs.lib.fileset.fromSource cleanSource) (
          nixpkgs.lib.fileset.unions [
            ./.bun-version
            ./LICENSE
            ./package.json
            ./bun.lock
            ./patches
            ./distribution
            ./examples
            ./src
            ./support
            ./templates
            ./vendor
            ./scripts/cli-compile.ts
            ./tests/fixtures/minicraft
            # These guides are embedded in generated creator workspaces.
            ./docs/NIP5D-CREATOR.md
            ./docs/RUNTIME-ACTIONS.md
            ./docs/CONTROLLERS.md
            ./docs/MOBILE.md
            ./docs/WASM.md
            ./docs/VISUAL-DESIGN.md
            ./docs/BACKEND-CREATOR.md
            ./docs/DYNAMIC-BACKENDS-CREATOR.md
            ./docs/SHARED-DATA.md
            ./docs/FIPS-CREATOR.md
            ./docs/WEBMCP.md
            ./docs/OUTBOX.md
            ./docs/examples/coordinated-audio.ts
          ]
        );
      };
    in
    {
      nixosModules = {
        soyli = import ./nix/module.nix self;
        default = self.nixosModules.soyli;
      };

      overlays.default = final: _prev: {
        soyli = self.packages.${final.stdenv.hostPlatform.system}.soyli;
      };

      packages = forAllSystems (
        _system: pkgs:
        import ./nix/package.nix {
          inherit pkgs src systems;
        }
      );

      apps = forAllSystems (
        system: _pkgs: {
          default = {
            type = "app";
            program = "${nixpkgs.lib.getExe self.packages.${system}.default}";
            meta.description = "Run soyLI";
          };
        }
      );

      devShells = forAllSystems (
        system: pkgs:
        let
          soyli = self.packages.${system}.soyli;
        in
        {
          default = pkgs.mkShell {
            packages = [
              soyli.passthru.bun
              soyli.passthru.nodejs
              pkgs.git
            ];
          };
        }
      );

      checks = forAllSystems (
        system: pkgs:
        {
          package = self.packages.${system}.default;
        }
        // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
          nixos-module = pkgs.testers.runNixOSTest (import ./nix/test.nix { inherit self; });
        }
      );
    };
}

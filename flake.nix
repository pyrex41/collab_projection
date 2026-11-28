{
  description = "CollabCanvas — Semantic Futamura Projection (tizoc/shen-jit v0.13 -> WASM) with Prolog Backpressure & NixOS VM Tests";

  inputs = {
    capcov.url = "github:pyrex41/capcov/23f7841ca7369bf793c633e682fb00c77afc644c";
    nixpkgs.follows = "capcov/nixpkgs";
  };

  outputs = { self, nixpkgs, ... }:
    let
      eachSystem = nixpkgs.lib.genAttrs [ "aarch64-darwin" "aarch64-linux" "x86_64-linux" ];
      linuxSystems = [ "aarch64-linux" "x86_64-linux" ];
    in {
      packages = eachSystem (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          shenJit = pkgs.callPackage ./nix/shen-jit.nix { };
        in {
          shen-jit = shenJit;
          default = pkgs.writeShellScriptBin "collab-canvas" ''
            exec ${pkgs.nodejs_24}/bin/node ${self}/server/index.js "$@"
          '';
        });

      devShells = eachSystem (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          shenJit = pkgs.callPackage ./nix/shen-jit.nix { };
        in {
          default = pkgs.mkShell {
            nativeBuildInputs = [
              shenJit
              pkgs.maude
              pkgs.clang
              pkgs.lld
              pkgs.nodejs_24
              pkgs.python3
            ];
            SHEN_JIT = "${shenJit}/bin/shen-jit";
            WASM_CLANG = "${pkgs.llvmPackages.clang-unwrapped}/bin/clang";
            PYTHONDONTWRITEBYTECODE = "1";
          };
        });

      checks = eachSystem (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          shenJit = pkgs.callPackage ./nix/shen-jit.nix { };
          baseChecks = {
            prolog-goals-syntax = pkgs.runCommand "prolog-goals-syntax" {
              nativeBuildInputs = [ shenJit ];
            } ''
              ${shenJit}/bin/shen-jit eval -q -l ${self}/spec/goals.shen \
                -e '(if (prolog? (valid_login_form [[0 100 100 280 44] [1 100 160 280 44] [2 100 220 280 44]])) true (simple-error "fail"))'
              touch "$out"
            '';
          };
          vmChecks =
            if builtins.elem system linuxSystems then {
              collab-vm = import ./nix/vm.nix { inherit pkgs; src = self; };
            } else {};
        in baseChecks // vmChecks);
    };
}

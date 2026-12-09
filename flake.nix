{
  description = "vkd3d-shader HLSL compiler as a standalone WebAssembly module";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {

      # nix build   ->  result/vkd3d-shader.wasm
      packages = forAll (pkgs: {
        default = pkgs.stdenvNoCC.mkDerivation {
          pname = "vkd3d-shader-wasm";
          version = pkgs.vkd3d.version;
          src = self;

          nativeBuildInputs = with pkgs; [
            flex
            bison
            perl
            python3
            nodejs
            emscripten
          ];

          dontConfigure = true;
          dontFixup = true;

          buildPhase = ''
            runHook preBuild
            export HOME=$TMPDIR
            export SRC=${pkgs.vkd3d.src}
            export WIDL=${pkgs.wineWow64Packages.minimal}/bin/widl
            export VULKAN=${pkgs.vulkan-headers}/include
            export SPIRV=${pkgs.spirv-headers}/include/spirv/unified1
            export JSONPM=$(dirname "$(find ${pkgs.perlPackages.JSON} -name JSON.pm | head -1)")
            VKW_INNER=1 bash scripts/build.sh "$PWD/vkd3d-shader.wasm"
            WASM="$PWD/vkd3d-shader.wasm" node test/job.mjs
            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall
            install -Dm644 vkd3d-shader.wasm $out/vkd3d-shader.wasm
            install -Dm644 LICENSE NOTICE -t $out/share/doc/vkd3d-shader-wasm
            runHook postInstall
          '';
        };
      });

      # nix develop   ->  shell with the toolchain, then scripts/build.sh as usual
      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            flex
            bison
            perl
            python3
            nodejs
            emscripten
          ];
        };
      });

    };
}

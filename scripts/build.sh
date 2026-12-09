#!/usr/bin/env bash

#
# Builds vkd3d-shader (HLSL -> D3D9 SM1-3 bytecode) to a standalone wasm module,
# MVP features only (Chrome 86 safe).
#
# Usage: scripts/build.sh [out.wasm]      ( default: build/vkd3d-shader.wasm )
#
# Needs nix ( it provides emscripten, flex, bison, perl, wine's widl, headers ).
#
# Env:
#   VKD3D_SRC   path to a vkd3d source tree ( default: nixpkgs#vkd3d.src, version 2.2 )
#

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${1:-$ROOT/build/vkd3d-shader.wasm}
WORK=$ROOT/build/work
mkdir -p "$WORK" "$(dirname "$OUT")"

if [ "${VKW_INNER:-}" != 1 ]; then
    SRC=${VKD3D_SRC:-$(nix build nixpkgs#vkd3d.src --no-link --print-out-paths | head -1)}
    EMSDK=$(nix build nixpkgs#emscripten --no-link --print-out-paths | head -1)
    WIDL=$(nix build nixpkgs#wineWow64Packages.minimal --no-link --print-out-paths | head -1)/bin/widl
    VULKAN=$(nix build nixpkgs#vulkan-headers --no-link --print-out-paths | head -1)/include
    SPIRV=$(nix build nixpkgs#spirv-headers --no-link --print-out-paths | head -1)/include/spirv/unified1
    JSONPM=$(dirname "$(find "$(nix build nixpkgs#perlPackages.JSON --no-link --print-out-paths | head -1)" -name JSON.pm | head -1)")
    exec env VKW_INNER=1 SRC="$SRC" WIDL="$WIDL" VULKAN="$VULKAN" SPIRV="$SPIRV" JSONPM="$JSONPM" \
        nix shell nixpkgs#flex nixpkgs#bison nixpkgs#perl nixpkgs#python3 nixpkgs#nodejs "$EMSDK" -c bash "$ROOT/scripts/build.sh" "$OUT"
fi

# --- inside the nix shell ---
export EM_CACHE=$WORK/emcache
T=$WORK/vkd3d
rm -rf "$T" && cp -r "$SRC" "$T" && chmod -R u+w "$T"
G=$WORK/gen && rm -rf "$G" && mkdir -p "$G/vulkan"
cd "$T"

# generated sources: lexers/parsers, headers from the IDLs, SPIR-V grammar tables
S=libs/vkd3d-shader
flex -o "$G/preproc.yy.c" $S/preproc.l
bison -d -o "$G/preproc.tab.c" $S/preproc.y
flex -o "$G/hlsl.yy.c" $S/hlsl.l
bison -d -o "$G/hlsl.tab.c" $S/hlsl.y
for f in d3d10_1shader d3d10shader d3d11shader d3d12shader d3d12 d3dcommon d3dx9shader dxgibase dxgi dxgi1_2 dxgi1_3 dxgi1_4 dxgiformat dxgitype unknown d3d12sdklayers; do
    "$WIDL" -I include -h -o include/vkd3d_$f.h include/vkd3d_$f.idl 2>/dev/null || true
done
test -s include/vkd3d_d3dx9shader.h && test -s include/vkd3d_d3d12.h
PERL5LIB=$JSONPM perl $S/make_spirv include/private/spirv.core.grammar.json > include/private/spirv_grammar.h
echo '#define VKD3D_VCS_ID ""' > include/private/vkd3d_version.h
cp "$SPIRV/spirv.h" "$SPIRV/GLSL.std.450.h" "$G/vulkan/"
cp "$ROOT/src/config.h" "$G/config.h"

SRCS="$S/checksum.c $S/d3d_asm.c $S/d3dbc.c $S/dxbc.c $S/dxil.c $S/fx.c $S/glsl.c $S/hlsl.c $S/hlsl_codegen.c $S/hlsl_constant_ops.c $S/ir.c $S/msl.c $S/spirv.c $S/tpf.c $S/vkd3d_shader_main.c
  libs/vkd3d-common/blob.c libs/vkd3d-common/debug.c libs/vkd3d-common/error.c libs/vkd3d-common/memory.c libs/vkd3d-common/string.c
  $G/preproc.yy.c $G/preproc.tab.c $G/hlsl.yy.c $G/hlsl.tab.c $ROOT/src/vkw.c"
# -mcpu=mvp: no SIMD / reference types / EH, GMod's Chromium is 86. Output is unminified exports + WASI imports.
emcc -O2 -mcpu=mvp -msign-ext -mnontrapping-fptoint -mbulk-memory -mmutable-globals -w \
    -I"$G" -I"$VULKAN" -Iinclude -Iinclude/private -I$S -I. \
    -DLIBVKD3D_SHADER_SOURCE -DVKD3D_DEBUG_ENV=VKD3D_SHADER_DEBUG -D_GNU_SOURCE \
    $SRCS -o "$OUT" --no-entry -sSTANDALONE_WASM -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=33554432 -sSTACK_SIZE=1048576 -sMIN_CHROME_VERSION=86 \
    -sEXPORTED_FUNCTIONS=_vkw_alloc,_vkw_free,_vkw_clear_files,_vkw_set_file,_vkw_compile,_vkw_job,_vkw_set_raw,_vkw_out,_vkw_out_size,_vkw_msgs,_vkw_msgs_size
ls -l "$OUT"

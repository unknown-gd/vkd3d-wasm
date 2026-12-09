# vkd3d-wasm

[vkd3d-shader](https://gitlab.winehq.org/wine/vkd3d)'s HLSL compiler as a standalone WebAssembly module, for compiling
HLSL to Direct3D 9 shader bytecode ( SM1-3, the bytecode inside Source engine `.vcs` files ) without a native compiler.

- MVP wasm only: no SIMD, no exception handling, no reference types, so it loads on Chromium 86 ( Garry's Mod CEF ).
- Imports are WASI ( `fd_write`, ... ) plus `env.emscripten_notify_memory_growth` ( a no-op ). No JS glue is needed.
- About 1.25 MB, 435 KB gzipped.

## Build

```sh
scripts/build.sh            # needs nix; writes build/vkd3d-shader.wasm ( ~25 s )
VKD3D_SRC=/path/to/vkd3d scripts/build.sh   # another vkd3d tree ( default: nixpkgs vkd3d 2.2 )
nix build                   # the same through the flake: result/vkd3d-shader.wasm ( runs test/job.mjs too )
nix develop                 # shell with the toolchain
```

## C API ( src/vkw.c )

One call per compile, `vkw_job`, takes a packed request ( `u32` little endian, strings NUL-terminated ):

```
u32 target          0 = bytecode, 1 = Direct3D assembly text
profile\0          ps_2_0, ps_2_b, ps_3_0, vs_2_0, vs_3_0 ( SM1 profiles too )
entry\0            empty = "main"
defines\0          "NAME=VALUE\n..." ( "NAME" alone is NAME=1 )
u32 file count, { name\0, u32 size, bytes } * count     include files of this job
u32 source size, source
```

| export                                           |                                                                                                                                  |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `vkw_alloc(n)` / `vkw_free(p)`                   | guest memory for the request                                                                                                     |
| `vkw_job(ptr, len)`                              | compiles a request, returns a `vkd3d_result` ( `< 0` on error, `-3` ( `VKD3D_ERROR_INVALID_ARGUMENT` ) for a malformed request ) |
| `vkw_out()` / `vkw_out_size()`                   | the bytecode or assembly, valid until the next compile                                                                           |
| `vkw_msgs()` / `vkw_msgs_size()`                 | diagnostics, warnings included ( NUL-terminated )                                                                                |
| `vkw_set_file`, `vkw_clear_files`, `vkw_compile` | the same in separate calls, include files persist until cleared                                                                  |

Include files are matched by full name or by the last path segment. Jobs clear the include table before and after.
vkd3d's debug logging is disabled ( its stderr output through WASI `fd_write` hangs some hosts ).

`ps_2_b` output carries version 2.1 ( `ps_2_x` ) like fxc / d3dcompiler write it,
vkd3d itself writes 2.2, which Direct3D 9 doesn't know.

## Test

```sh
node test/job.mjs                                                   # vkw_job checks
node test/compile.mjs test/fixtures tint_ps30 ps_3_0 /tmp/tint.o
node test/compare.mjs <dir with .h/.hlsl> <dir with reference .o>   # byte comparison with vkd3d-compiler output
```

## Known differences from fxc / d3dcompiler

Output has no `mad` fusion and is 1.5-2.4x larger than `d3dcompiler_43`, the uppercase `[BRANCH]` attribute is ignored,
and `( const T )` casts used by Valve's `common_vs_fxc.h` need the `const` removed.

## License

LGPL-2.1-or-later, see `LICENSE` and `NOTICE`.

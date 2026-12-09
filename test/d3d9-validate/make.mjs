// Builds the test package: compiles the shaders of CASES with the wasm build ( env WASM ), writes bins/ and hlsl/.
// Usage: node test/d3d9-validate/make.mjs <out dir>      then zip the directory ( see README.md )
import fs from "node:fs";
import path from "node:path";
import { WASI } from "node:wasi";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = process.argv[2];
if (!out) {
  console.error("usage: make.mjs <out dir>");
  process.exit(2);
}
const wasm =
  process.env.WASM || path.join(here, "../../build/vkd3d-shader.wasm");

const wasi = new WASI({ version: "preview1" });
const inst = await WebAssembly.instantiate(
  await WebAssembly.compile(fs.readFileSync(wasm)),
  { ...wasi.getImportObject(), env: { emscripten_notify_memory_growth() {} } },
);
wasi.initialize(inst);
const e = inst.exports,
  enc = new TextEncoder();
const put = (s) => {
  const b = enc.encode(s + "\0");
  const p = e.vkw_alloc(b.length);
  new Uint8Array(e.memory.buffer, p, b.length).set(b);
  return p;
};

function compile(source, profile) {
  const src = enc.encode(source),
    sp = e.vkw_alloc(src.length);
  new Uint8Array(e.memory.buffer, sp, src.length).set(src);
  const r = e.vkw_compile(
    sp,
    src.length,
    put(profile),
    put("main"),
    put(""),
    0,
  );
  if (r < 0) return null;
  return Buffer.from(
    new Uint8Array(e.memory.buffer, e.vkw_out(), e.vkw_out_size()),
  );
}

const HEAD =
  "float4 c : register( c0 );\nfloat4 d : register( c1 );\nsampler s0 : register( s0 );\nsampler s1 : register( s1 );\n";
const main = (body, uv = "float2 uv : TEXCOORD0") =>
  `${HEAD}float4 main( ${uv} ) : COLOR\n{\n    ${body}\n}\n`;

// name -> [ HLSL, profiles ]
const CASES = {
  color: [main("return c;"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  copy: [main("return tex2D( s0, uv );"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  tint: [main("return tex2D( s0, uv ) * c;"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  add_lit: [main("return c.x + 0.25;"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  mul_lit: [main("return c * 0.5;"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  mad_lit: [main("return c * 0.5 + 0.25;"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  two_consts: [main("return c + d;"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  two_consts_x: [main("return c.x + d.x;"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  two_consts_mad: [
    main("return c * d + c.yzwx;"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  swizzle_out: [
    main("return c.xxxx * d.xxxx;"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  swizzle_mov: [main("return c.wzyx;"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  negate: [main("return -c;"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  abs_sat: [
    main("return saturate( abs( c - 0.75 ) );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  sin: [main("return sin( c.x );"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  cos: [main("return cos( c );"), ["ps_2_0", "ps_2_b", "ps_3_0"]],
  sincos: [
    main("float s, k; sincos( c.x, s, k ); return float4( s, k, 0, 1 );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  sin_uv: [
    main("return sin( uv.x * 40.0 + c.x ) * 0.5 + 0.5;"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  frac_floor: [
    main("return frac( c.x * 3.3 ) + floor( c.y * 4.0 );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  pow_exp_log: [
    main(
      "return pow( abs( c ), 2.2 ) + exp2( c.x ) + log2( abs( c.y ) + 1.0 );",
    ),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  math: [
    main("return rsqrt( c + 1.0 ) + sqrt( d ) + 1.0 / ( d + 1.0 );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  minmax_lerp: [
    main("return lerp( min( c, d ), max( c, d ), uv.x );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  dot_len: [
    main(
      "return float4( dot( c.xyz, d.xyz ), length( c.xy ), distance( c.xy, d.xy ), 1 );",
    ),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  normalize: [
    main("return float4( normalize( c.xyz + 0.1 ), 1 );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  cross_reflect: [
    main(
      "return float4( cross( c.xyz, d.xyz ) + reflect( c.xyz, normalize( d.xyz + 0.1 ) ), 1 );",
    ),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  step_smooth: [
    main("return smoothstep( c.x, d.x, uv.x ) + step( c.y, uv.y );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  compare_sel: [
    main("return ( uv.x > c.x ) ? c : d;"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  tex_offset: [
    main("return tex2D( s0, uv + c.xy * 0.01 );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  tex_two: [
    main("return tex2D( s0, uv ) * tex2D( s1, uv * 2.0 );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  tex_dependent: [
    main("float2 p = tex2D( s0, uv ).xy; return tex2D( s1, p + c.xy );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  tex_bias: [
    main("return tex2Dbias( s0, float4( uv, 0, c.x ) );"),
    ["ps_2_b", "ps_3_0"],
  ],
  tex_lod: [
    main("return tex2Dlod( s0, float4( uv, 0, c.x * 4.0 ) );"),
    ["ps_3_0"],
  ],
  tex_grad: [
    main("return tex2Dgrad( s0, uv, ddx( uv ), ddy( uv ) );"),
    ["ps_2_b", "ps_3_0"],
  ],
  ddx_ddy: [
    main("return float4( ddx( uv.x ), ddy( uv.y ), 0, 1 );"),
    ["ps_2_b", "ps_3_0"],
  ],
  discard: [
    main("clip( uv.x - c.x ); return tex2D( s0, uv );"),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  blur5: [
    main(
      "float4 sum = 0; sum += tex2D( s0, uv ) * 0.4; sum += tex2D( s0, uv + float2( c.x, 0 ) ) * 0.2; sum += tex2D( s0, uv - float2( c.x, 0 ) ) * 0.2; sum += tex2D( s0, uv + float2( 0, c.y ) ) * 0.1; sum += tex2D( s0, uv - float2( 0, c.y ) ) * 0.1; return sum;",
    ),
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  loop_const: [
    main(
      "float4 sum = 0; for ( int i = 0; i < 4; i++ ) sum += tex2D( s0, uv + float2( i * 0.01, 0 ) ); return sum * 0.25 * c;",
    ),
    ["ps_2_b", "ps_3_0"],
  ],
  if_const: [
    main("if ( c.x > 0.5 ) return d; else return c * 2.0;"),
    ["ps_3_0"],
  ],
  loop_dynamic: [
    main(
      "float4 sum = 0; for ( int i = 0; i < 8; i++ ) { if ( i > ( int )( c.x * 8.0 ) ) break; sum += tex2D( s0, uv + float2( i * 0.01, 0 ) ); } return sum;",
    ),
    ["ps_3_0"],
  ],
  wave: [
    `sampler Frame : register( s0 );\nfloat4 params : register( c0 );\nfloat4 main( float2 uv : TEXCOORD0 ) : COLOR\n{\n    float2 center = uv - 0.5;\n    float wave = sin( uv.y * 40.0 + params.x * 4.0 ) * 0.003 * params.y;\n    float2 split = center * 0.012 * params.y;\n    float r = tex2D( Frame, uv + split + float2( wave, 0 ) ).r;\n    float g = tex2D( Frame, uv + float2( wave, 0 ) ).g;\n    float b = tex2D( Frame, uv - split + float2( wave, 0 ) ).b;\n    float vignette = 1.0 - dot( center, center ) * 1.2;\n    return float4( float3( r, g, b ) * vignette, 1 );\n}\n`,
    ["ps_3_0"],
  ],
  color_in: [
    `float4 c : register( c0 );\nfloat4 main( float4 color : COLOR0, float2 uv : TEXCOORD0 ) : COLOR\n{\n    return color * c + float4( uv, 0, 0 );\n}\n`,
    ["ps_2_0", "ps_2_b", "ps_3_0"],
  ],
  vs_pos: [
    `float4x4 m : register( c0 );\nfloat4 main( float4 pos : POSITION, inout float2 uv : TEXCOORD0 ) : POSITION\n{\n    return mul( pos, m );\n}\n`,
    ["vs_2_0", "vs_3_0"],
  ],
  vs_two: [
    `float4 a : register( c0 );\nfloat4 b : register( c1 );\nfloat4 main( float4 pos : POSITION ) : POSITION\n{\n    return pos * a + b;\n}\n`,
    ["vs_2_0", "vs_3_0"],
  ],
};

for (const dir of ["bins", "hlsl"])
  fs.mkdirSync(path.join(out, dir), { recursive: true });
let made = 0,
  failed = [];
for (const [name, [source, profiles]] of Object.entries(CASES)) {
  const only = profiles.length === 3 ? "" : `// only: ${profiles.join(" ")}\n`;
  fs.writeFileSync(path.join(out, "hlsl", name + ".hlsl"), only + source);
  for (const profile of profiles) {
    const code = compile(source, profile);
    if (code) {
      fs.writeFileSync(path.join(out, "bins", `${name}__${profile}.bin`), code);
      ++made;
    } else failed.push(`${name} ${profile}`);
  }
}

// controls: bytecode d3dcompiler_43 ( fxc ) made, must be created; bytecode that vkd3d 2.2 writes unchanged, must be refused
const hex = (s) => Buffer.from(s, "hex");
const w = (...v) =>
  Buffer.concat(
    v.map((x) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(x >>> 0);
      return b;
    }),
  );
const head2b = hex(
  "0102fffffeff2600435441421c000000610000000102ffff020000001c000000000100005a000000440000000200000001000200480000000000000058000000020001000100060048000000000000006300abab01000300010004000100000000000000640070735f325f62004d6963726f736f66742028522920484c534c2053686164657220436f6d70696c657220392e32392e3935322e3331313100abab",
);
const controls = {
  pos_fxc_two_consts__ps_2_b: hex(
    "0102fffffeff2600435441421c000000610000000102ffff020000001c000000000100005a000000440000000200000001000200480000000000000058000000020001000100060048000000000000006300abab01000300010004000100000000000000640070735f325f62004d6963726f736f66742028522920484c534c2053686164657220436f6d70696c657220392e32392e3935322e3331313100abab0100000200000880000000a00200000300000f800000ff80010000a00100000200080f800000e480ffff0000",
  ),
  pos_fxc_sin__ps_3_0: hex(
    "0003fffffeff2000435441421c0000004b0000000003ffff010000001c000000000100004400000030000000020000000100020034000000000000006300abab0100030001000400010000000000000070735f335f30004d6963726f736f66742028522920484c534c2053686164657220436f6d70696c657220392e32392e3935322e33313131005100000501000fa083f9223e0000003fdb0fc940db0f49c001000002000003800100e4a00400000400000180000000a000000080000055801300000200000180000000800400000400000180000000800100aaa00100ffa02500000201000280000000800400000400080f8001005580010055a0010055a0ffff0000",
  ),
  neg_vkd3d_two_consts__ps_3_0: hex(
    "0003fffffeff1700435441421c000000440000000003ffff010000001c000000000000000000000030000000020000000100000034000000000000006300abab01000300010004000100000001000000766b6433642d73686164657220322e3200ababab5100000501000fa00000803e0000000000000000000000000200000300000180000000a0010000a00100000200080f8000000080ffff0000",
  ),
  neg_mov_oC0_swizzle__ps_2_b: Buffer.concat([
    head2b,
    w(
      0x02000001,
      0x800f0001,
      0xa0e40001,
      0x03000002,
      0x80010000,
      0xa0000000,
      0x80000001,
      0x02000001,
      0x800f0800,
      0x80000000,
      0x0000ffff,
    ),
  ]),
  neg_mul_oC0_direct__ps_2_b: Buffer.concat([
    head2b,
    w(
      0x02000001,
      0x800f0001,
      0xa0000000,
      0x02000001,
      0x800f0002,
      0xa0000001,
      0x03000005,
      0x800f0800,
      0x80e40001,
      0x80e40002,
      0x0000ffff,
    ),
  ]),
};
for (const [name, bytes] of Object.entries(controls))
  fs.writeFileSync(path.join(out, "bins", name + ".bin"), bytes);

fs.copyFileSync(path.join(here, "test.ps1"), path.join(out, "test.ps1"));
fs.copyFileSync(path.join(here, "run.bat"), path.join(out, "run.bat"));
fs.writeFileSync(
  path.join(out, "README.txt"),
  [
    "Direct3D 9 shader test",
    "",
    "1. Unzip the folder anywhere.",
    "2. Double click run.bat ( Windows only, no installs, no admin ).",
    "3. Send back results.txt ( it appears in the same folder ).",
    "",
    "It creates every shader in bins\\ with the real Direct3D 9 runtime on this PC, and compiles hlsl\\ with",
    "Windows' own fxc for comparison. It does not touch the game or write outside this folder.",
    "",
  ].join("\r\n"),
);
console.log(
  `made ${made} shaders + ${Object.keys(controls).length} controls`,
  failed.length ? `\nvkd3d refused: ${failed.join(", ")}` : "",
);

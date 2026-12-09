import fs from "node:fs";
import { WASI } from "node:wasi";
const dir = process.argv[2],
  outdir = process.argv[3];
const wasi = new WASI({ version: "preview1", args: [], env: {} });
const t0 = performance.now();
const mod = await WebAssembly.compile(
  fs.readFileSync(process.env.WASM || "build/vkd3d-shader.wasm"),
);
const t1 = performance.now();
let inst;
const imports = {
  ...wasi.getImportObject(),
  env: { emscripten_notify_memory_growth() {} },
};
inst = await WebAssembly.instantiate(mod, imports);
wasi.initialize(inst);
const t2 = performance.now();
console.log(
  `compile ${(t1 - t0).toFixed(1)} ms, instantiate ${(t2 - t1).toFixed(1)} ms`,
);
const e = inst.exports;
const enc = new TextEncoder(),
  dec = new TextDecoder();
const put = (s) => {
  const b = enc.encode(s + "\0");
  const p = e.vkw_alloc(b.length);
  new Uint8Array(e.memory.buffer, p, b.length).set(b);
  return p;
};
for (const f of fs.readdirSync(dir))
  if (f.endsWith(".h")) {
    const d = fs.readFileSync(`${dir}/${f}`);
    const np = put(f);
    const dp = e.vkw_alloc(d.length);
    new Uint8Array(e.memory.buffer, dp, d.length).set(d);
    e.vkw_set_file(np, dp, d.length);
  }
let same = 0,
  diff = 0,
  fail = 0;
for (const f of fs
  .readdirSync(dir)
  .filter((f) => f.endsWith(".hlsl"))
  .sort()) {
  const name = f.replace(".hlsl", "");
  const src = fs.readFileSync(`${dir}/${f}`);
  const profile = name.endsWith("vs30") ? "vs_3_0" : "ps_3_0";
  const sp = e.vkw_alloc(src.length);
  new Uint8Array(e.memory.buffer, sp, src.length).set(src);
  const ts = performance.now();
  const r = e.vkw_compile(
    sp,
    src.length,
    put(profile),
    put("main"),
    put(""),
    0,
  );
  const dt = performance.now() - ts;
  const msgs = (() => {
    const p = e.vkw_msgs();
    const u = new Uint8Array(e.memory.buffer, p);
    let n = 0;
    while (u[n]) n++;
    return dec.decode(u.subarray(0, n));
  })();
  if (r < 0) {
    fail++;
    console.log(name, "FAIL", dt.toFixed(1), msgs.split("\n")[0]);
    continue;
  }
  const out = Buffer.from(
    new Uint8Array(e.memory.buffer, e.vkw_out(), e.vkw_out_size()),
  );
  let ref;
  for (const c of [`${outdir}/${name}.fixed.o`, `${outdir}/${name}.o`])
    if (fs.existsSync(c)) {
      ref = fs.readFileSync(c);
      break;
    }
  const eq = ref && Buffer.compare(out, ref) === 0;
  eq ? same++ : diff++;
  console.log(
    name,
    eq ? "IDENTICAL" : ref ? `DIFF (${out.length} vs ${ref.length})` : "noref",
    dt.toFixed(1) + " ms",
  );
}
console.log({ same, diff, fail });

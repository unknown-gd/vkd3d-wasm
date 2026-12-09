import fs from "node:fs";
import { WASI } from "node:wasi";
const [, , dir, name, profile, out] = process.argv;
const wasi = new WASI({ version: "preview1" });
const inst = await WebAssembly.instantiate(
  await WebAssembly.compile(
    fs.readFileSync(process.env.WASM || "build/vkd3d-shader.wasm"),
  ),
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
for (const f of fs.readdirSync(dir))
  if (f.endsWith(".h")) {
    const d = fs.readFileSync(`${dir}/${f}`);
    const dp = e.vkw_alloc(d.length);
    new Uint8Array(e.memory.buffer, dp, d.length).set(d);
    e.vkw_set_file(put(f), dp, d.length);
  }
const src = fs.readFileSync(`${dir}/${name}.hlsl`);
const sp = e.vkw_alloc(src.length);
new Uint8Array(e.memory.buffer, sp, src.length).set(src);
const r = e.vkw_compile(sp, src.length, put(profile), put("main"), put(""), 0);
fs.writeFileSync(
  out,
  new Uint8Array(e.memory.buffer, e.vkw_out(), e.vkw_out_size()),
);
console.log("ret", r);

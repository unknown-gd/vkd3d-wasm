// vkw_job: one packed request per compile. Usage: node test/job.mjs [fixtures dir]
import fs from "node:fs";
import assert from "node:assert/strict";
import { WASI } from "node:wasi";

const dir = process.argv[2] || new URL("fixtures", import.meta.url).pathname;
const wasi = new WASI({ version: "preview1" });
const inst = await WebAssembly.instantiate(
  await WebAssembly.compile(
    fs.readFileSync(process.env.WASM || "build/vkd3d-shader.wasm"),
  ),
  { ...wasi.getImportObject(), env: { emscripten_notify_memory_growth() {} } },
);
wasi.initialize(inst);
const e = inst.exports;

const u32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
};
const z = (s) => Buffer.from(s + "\0");
function request({
  target = 0,
  profile,
  entry = "main",
  defines = "",
  files = {},
  source,
}) {
  const parts = [
    u32(target),
    z(profile),
    z(entry),
    z(defines),
    u32(Object.keys(files).length),
  ];
  for (const [name, data] of Object.entries(files)) {
    const d = Buffer.from(data);
    parts.push(z(name), u32(d.length), d);
  }
  const s = Buffer.from(source);
  parts.push(u32(s.length), s);
  return Buffer.concat(parts);
}
function job(opts) {
  const req = request(opts);
  const p = e.vkw_alloc(req.length);
  new Uint8Array(e.memory.buffer, p, req.length).set(req);
  const status = e.vkw_job(p, req.length);
  e.vkw_free(p);
  const out = Buffer.from(
    new Uint8Array(e.memory.buffer, e.vkw_out(), e.vkw_out_size()),
  );
  const msgs = Buffer.from(
    new Uint8Array(e.memory.buffer, e.vkw_msgs(), e.vkw_msgs_size()),
  ).toString();
  return { status, out, msgs };
}

const source = fs.readFileSync(`${dir}/tint_ps30.hlsl`, "utf8");
const files = { "tint.h": fs.readFileSync(`${dir}/tint.h`, "utf8") };

const ok = job({ profile: "ps_3_0", files, source });
assert.equal(ok.status, 0, ok.msgs);
assert.equal(ok.out.readUInt32LE(0), 0xffff0300, "ps_3_0 version token");

const b = job({ profile: "ps_2_b", files, source });
assert.equal(b.status, 0, b.msgs);
assert.equal(
  b.out.readUInt32LE(0),
  0xffff0201,
  "ps_2_x version token ( 2.1 like d3dcompiler )",
);

// includes are per job: the second job has no tint.h
const missing = job({ profile: "ps_3_0", source });
assert.ok(missing.status < 0);
assert.match(missing.msgs, /tint\.h/);

// defines replace the include
const def = job({
  profile: "ps_3_0",
  defines: "TINT=float4(1,1,1,1)",
  files: { "tint.h": "" },
  source,
});
assert.equal(def.status, 0, def.msgs);

// asm target, warnings come back on success
const asm = job({
  target: 1,
  profile: "ps_3_0",
  files,
  source: source.replace(
    "return",
    "[BRANCH] if (uv.x > 0.5) discard;\n    return",
  ),
});
assert.equal(asm.status, 0, asm.msgs);
assert.match(asm.out.toString(), /ps_3_0/);
assert.match(asm.msgs, /BRANCH/);

// syntax error
const bad = job({
  profile: "ps_3_0",
  files,
  source: "float4 main( : COLOR { }",
});
assert.ok(bad.status < 0);
assert.ok(bad.msgs.length > 0);

// malformed request
const p = e.vkw_alloc(3);
assert.ok(e.vkw_job(p, 3) < 0);

console.log("job: ok");

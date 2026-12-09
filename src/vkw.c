/*

Thin C API over vkd3d-shader for wasm hosts.

LGPL-2.1-or-later like vkd3d, see LICENSE.

*/

#include "config.h"
#include "vkd3d_shader.h"
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define MAX_FILES 256
#define MAX_MACROS 256

struct file {
  char *name;
  char *data;
  size_t len;
};
static struct file files[MAX_FILES];
static int file_count;

static struct vkd3d_shader_code out;
static int raw_output;

/* 1 = skip the Direct3D 9 legalisation of the bytecode ( for comparing with
 * vkd3d's own output ). */
void vkw_set_raw(int raw) { raw_output = raw; }
static char *msgs;

static char *dupn(const char *s, size_t n) {
  char *p = malloc(n + 1);
  if (p) {
    memcpy(p, s, n);
    p[n] = 0;
  }
  return p;
}

void *vkw_alloc(size_t n) { return malloc(n ? n : 1); }
void vkw_free(void *p) { free(p); }

/* Drops every registered include file. */
void vkw_clear_files(void) {
  int i;
  for (i = 0; i < file_count; ++i) {
    free(files[i].name);
    free(files[i].data);
  }
  file_count = 0;
}

/* Registers ( or replaces ) an include file, matched by full name or basename.
 * Returns 0, or -1 when the table is full. */
int vkw_set_file(const char *name, const char *data, size_t len) {
  int i;
  for (i = 0; i < file_count; ++i)
    if (!strcmp(files[i].name, name)) {
      free(files[i].data);
      files[i].data = dupn(data, len);
      files[i].len = len;
      return 0;
    }
  if (file_count == MAX_FILES)
    return -1;
  files[file_count].name = dupn(name, strlen(name));
  files[file_count].data = dupn(data, len);
  files[file_count].len = len;
  ++file_count;
  return 0;
}

static int open_inc(const char *filename, bool local, const char *parent,
                    void *ctx, struct vkd3d_shader_code *o) {
  const char *base = strrchr(filename, '/');
  int i;
  base = base ? base + 1 : filename;
  for (i = 0; i < file_count; ++i)
    if (!strcmp(files[i].name, filename) || !strcmp(files[i].name, base)) {
      o->code = files[i].data;
      o->size = files[i].len;
      return VKD3D_OK;
    }
  return VKD3D_ERROR;
}

static void close_inc(const struct vkd3d_shader_code *c, void *ctx) {}

/* Legalised copy of the bytecode, see legalize(). */
static uint8_t *patched;
static size_t patched_size;

static uint32_t rd32(const uint8_t *p) {
  return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24;
}
static void wr32(uint8_t *p, uint32_t v) {
  p[0] = v;
  p[1] = v >> 8;
  p[2] = v >> 16;
  p[3] = v >> 24;
}

static uint32_t reg_type(uint32_t t) {
  return ((t >> 28) & 7) | ((t >> 8) & 0x18);
}
static bool is_const_type(uint32_t type) {
  return type == 2 || (type >= 11 && type <= 13);
}

/* True for instructions without a destination parameter ( every parameter is a
 * source ). */
static bool no_dest(uint32_t op) {
  switch (op) {
  case 0x00:
  case 0x19:
  case 0x1a:
  case 0x1b:
  case 0x1c:
  case 0x1d:
  case 0x1e:
  case 0x26:
  case 0x27:
  case 0x28:
  case 0x29:
  case 0x2a:
  case 0x2b:
  case 0x2c:
  case 0x2d:
  case 0x60:
  case 0xfffd:
  case 0x1f:
  case 0x51:
  case 0x52:
  case 0x53:
    return true;
  }
  return false;
}

/* Direct3D 9 is stricter than vkd3d's bytecode writer. Instructions that break
 * its rules are rewritten like fxc does:
 *  - one instruction reads one constant register at most ( the others go
 * through `mov rN, cK` )
 *  - sincos does not read the register it writes
 *  - ps_2_x: texture coordinate / input registers have no swizzle, texld
 * coordinates have no swizzle, instructions that write oC# / oDepth are only
 * `mov` and without swizzled sources ( the rest writes a temporary first )
 * Rewrites out.code into `patched`. Returns false when nothing had to change.
 */
#define MAXMOVES 8
enum { MOVE_KEEP_SWIZZLE, MOVE_FULL, MOVE_DOUBLE, MOVE_MASKED, MOVE_ARB };
struct move {
  uint32_t k;
  int kind;
};

/* ps_2_0 has no arbitrary source swizzles: builds the swizzled source into an
 * identity temporary with write-masked moves with replicate swizzles ( a source
 * from t# / v# is copied to a temporary first ). Returns the token count. */
static uint32_t emit_arb(uint32_t *dst, uint32_t src, uint32_t a,
                         bool copy_first, uint32_t dmask) {
  uint32_t n = 0, swz = (src >> 16) & 0xff, s, c, base = src & 0x70001fff,
           in = src, t_reg = copy_first ? a + 1 : a;
  if (copy_first) {
    if (dst) {
      dst[n] = 0x02000001;
      {
        uint32_t wm = 0, cc;
        for (cc = 0; cc < 4; ++cc)
          if (dmask >> cc & 1)
            wm |= 1u << ((swz >> (2 * cc)) & 3);
        dst[n + 1] = 0x80000000 | (wm << 16) | a;
      }
      dst[n + 2] = (src & 0x70001fff) | 0x80000000 | 0x00e40000;
    }
    n += 3;
    in = 0x80000000 | a;
    base = in;
  }
  for (s = 0; s < 4; ++s) {
    uint32_t mask = 0;
    for (c = 0; c < 4; ++c)
      if ((dmask >> c & 1) && ((swz >> (2 * c)) & 3) == s)
        mask |= 1u << c;
    if (!mask)
      continue;
    if (dst) {
      uint32_t rep = s | s << 2 | s << 4 | s << 6;
      bool ident = mask == (1u << s);
      dst[n] = 0x02000001;
      dst[n + 1] = 0x80000000 | (mask << 16) | t_reg;
      dst[n + 2] =
          (base & 0xf0001fff) | 0x80000000 | ((ident ? 0xe4 : rep) << 16);
    }
    n += 3;
  }
  (void)in;
  return n;
}

static bool per_component(uint32_t op) {
  switch (op) {
  case 0x01:
  case 0x02:
  case 0x03:
  case 0x04:
  case 0x05:
  case 0x0a:
  case 0x0b:
  case 0x0c:
  case 0x0d:
  case 0x12:
  case 0x13:
  case 0x23:
  case 0x58:
  case 0x50:
    return true;
  }
  return false;
}

static bool legalize(void) {
  const uint8_t *in = (const uint8_t *)out.code;
  size_t words = out.size / 4, i, extra = 0, o;
  uint32_t major, max_temp = 0;
  bool pixel2, pixel3;
  int pass;

  if (out.size < 8 || (out.size & 3))
    return false;
  major = (rd32(in) >> 8) & 0xff;
  pixel2 = (rd32(in) >> 16) == 0xffff && major == 2;
  pixel3 = (rd32(in) >> 16) == 0xffff && major == 3;

  for (pass = 0; pass < 2; ++pass) {
    uint8_t *dst = NULL;
    o = 1;
    if (pass) {
      dst = malloc((words + extra) * 4);
      if (!dst)
        return false;
      wr32(dst, rd32(in));
    }
    for (i = 1; i < words;) {
      uint32_t tok = rd32(in + i * 4), op = tok & 0xffff, len, k;
      if (op == 0xffff) {
        if (pass)
          wr32(dst + o * 4, tok);
        ++i;
        ++o;
        break;
      }
      len = op == 0xfffe ? (tok >> 16) & 0x7fff : (tok >> 24) & 0xf;
      if (i + 1 + len > words) {
        free(dst);
        return false;
      }

      if (pixel2 && op == 0x41 && len == 1 &&
          reg_type(rd32(in + (i + 1) * 4)) == 0 &&
          ((rd32(in + (i + 1) * 4) >> 16) & 0xf) != 0xf &&
          ((rd32(in + (i + 1) * 4) >> 16) & 0xf)) {
        /* texkill with a partial write mask: copy the tested components into a
         * temporary and kill on that */
        uint32_t dt = rd32(in + (i + 1) * 4), mask = (dt >> 16) & 0xf, f = 0,
                 swz = 0, c;
        if (!pass) {
          if ((dt & 0x7ff) > max_temp)
            max_temp = dt & 0x7ff;
          extra += 3;
        } else {
          for (c = 0; c < 4; ++c)
            if (mask >> c & 1) {
              f = c;
              break;
            }
          for (c = 0; c < 4; ++c)
            swz |= ((mask >> c & 1) ? c : f) << (2 * c);
          wr32(dst + o++ * 4, 0x02000001);
          wr32(dst + o++ * 4, 0x800f0000 | (max_temp + 1));
          wr32(dst + o++ * 4, 0x80000000 | (dt & 0x700007ff) | (swz << 16));
          wr32(dst + o++ * 4, tok);
          wr32(dst + o++ * 4, 0x800f0000 | (max_temp + 1));
          i += 2;
          continue;
        }
      }
      if (op != 0xfffe && !no_dest(op)) {
        struct move moves[MAXMOVES];
        uint32_t first = 0, have_first = 0, nmoves = 0, ntemps = 0, m;
        uint32_t dtok = len ? rd32(in + (i + 1) * 4) : 0;
        bool out_dst =
            pixel2 && len > 0 && (reg_type(dtok) == 8 || reg_type(dtok) == 9);
        bool dest_fix = out_dst && op != 0x01;
        if (out_dst && op == 0x01)
          for (k = 1; k < len; ++k) {
            uint32_t t = rd32(in + (i + 1 + k) * 4);
            if (((t >> 16) & 0xff) != 0xe4 || ((t >> 24) & 0xf))
              dest_fix = true;
          }
        bool sincos_extra = op == 0x25 && len >= 4;

        for (k = 0; k < len;) {
          uint32_t t = rd32(in + (i + 1 + k) * 4), type = reg_type(t);
          bool relative = (t & 0x2000) && major >= 3;
          bool swizzled = ((t >> 16) & 0xff) != 0xe4;
          if (!pass && type == 0 && (t & 0x7ff) > max_temp)
            max_temp = t & 0x7ff;
          /* sincos of ps_2_x / vs_2_x takes two constants after its source */
          if (k > 0 && !(t & 0x2000) && !(sincos_extra && k >= 2)) {
            int kind = -1;
            if (is_const_type(type)) {
              uint32_t key = (type << 12) | (t & 0x7ff);
              if (!have_first) {
                first = key;
                have_first = 1;
              } else if (key != first)
                kind = MOVE_KEEP_SWIZZLE;
            }
            if (pixel2 && (type == 1 || type == 3) && swizzled)
              kind = (op == 0x42 && k == 1) ? MOVE_DOUBLE : MOVE_KEEP_SWIZZLE;
            if (kind == MOVE_DOUBLE && (rd32(in) & 0xff) == 0 &&
                ((t >> 16) & 0xf) == 0x4)
              kind = MOVE_MASKED; /* ps_2_0 has no arbitrary swizzles: `mov
                                     rA.xy, t0` is the coordinate */
            else if (pixel2 && op == 0x42 && k == 1 && swizzled)
              kind = MOVE_FULL;
            /* sincos refuses to read the register it writes */
            if (pixel3 && type == 1 && swizzled && !(t & 0x2000))
              kind = (op == 0x42 && k == 1) ? MOVE_DOUBLE : MOVE_KEEP_SWIZZLE;
            else if (pixel3 && op == 0x42 && k == 1 && swizzled &&
                     !(t & 0x2000))
              kind =
                  MOVE_FULL; /* ps_3_0 texld coordinates read from an input
                                register can't be swizzled either ( guess ) */
            if (pixel2 && (rd32(in) & 0xff) == 0 && swizzled && !(t & 0x2000) &&
                (type == 1 || type == 3 || (op == 0x42 && k == 1) ||
                 (t >> 16 & 3) != (t >> 18 & 3) ||
                 (t >> 16 & 3) != (t >> 20 & 3) ||
                 (t >> 16 & 3) != (t >> 22 & 3)))
              kind = MOVE_ARB;
            /* sincos refuses to read the register it writes */
            if (kind != MOVE_ARB && op == 0x25 && k == 1 &&
                type == reg_type(dtok) && (t & 0x7ff) == (dtok & 0x7ff) &&
                kind < 0)
              kind = MOVE_KEEP_SWIZZLE;
            if (kind >= 0 && nmoves < MAXMOVES) {
              moves[nmoves].k = k;
              moves[nmoves++].kind = kind;
            }
          } else if (k > 0 && is_const_type(type) && !have_first) {
            have_first = 1;
            first = 0xffffffff;
          }
          k += relative ? 2 : 1;
        }
        for (m = 0; m < nmoves; ++m)
          ntemps +=
              moves[m].kind == MOVE_DOUBLE ? 2
              : moves[m].kind == MOVE_ARB
                  ? 1 + (reg_type(rd32(in + (i + 1 + moves[m].k) * 4)) == 1 ||
                         reg_type(rd32(in + (i + 1 + moves[m].k) * 4)) == 3)
                  : 1;

        if (!pass) {
          for (m = 0; m < nmoves; ++m) {
            uint32_t sv = rd32(in + (i + 1 + moves[m].k) * 4),
                     ty = reg_type(sv);
            extra +=
                moves[m].kind == MOVE_DOUBLE ? 6
                : moves[m].kind == MOVE_ARB
                    ? emit_arb(NULL, sv, 0, ty == 1 || ty == 3,
                               per_component(op) ? (dtok >> 16) & 0xf : 0xf)
                    : 3;
          }
          if (dest_fix)
            extra += 3;
        } else {
          uint32_t used = 0, temp_of[MAXMOVES];
          for (m = 0; m < nmoves; ++m) {
            uint32_t src = rd32(in + (i + 1 + moves[m].k) * 4),
                     a = max_temp + 1 + used;
            temp_of[m] = a;
            if (moves[m].kind == MOVE_ARB) {
              uint32_t ty = reg_type(src), tv = ty == 1 || ty == 3;
              {
                uint32_t tmp[16],
                    n = emit_arb(tmp, src, a, tv,
                                 per_component(op) ? (dtok >> 16) & 0xf : 0xf),
                    q;
                for (q = 0; q < n; ++q)
                  wr32(dst + o++ * 4, tmp[q]);
              }
              temp_of[m] = tv ? a + 1 : a;
              used += tv ? 2 : 1;
              continue;
            }
            wr32(dst + o++ * 4, 0x02000001);
            {
              /* inputs only have the components their dcl declares: copy just
               * the ones the swizzle reads */
              uint32_t wm = 0xf, c, st = reg_type(src);
              if (((pixel2 || pixel3) && (st == 1 || st == 3)) ||
                  (moves[m].kind == MOVE_KEEP_SWIZZLE && st == 0)) {
                wm = 0;
                for (c = 0; c < 4; ++c)
                  wm |= 1u << ((src >> (16 + 2 * c)) & 3);
              }
              if (moves[m].kind == MOVE_MASKED) {
                wm = 0;
                for (c = 0; c < 4; ++c)
                  if (((src >> (16 + 2 * c)) & 3) == c)
                    wm |= 1u << c;
              }
              wr32(dst + o++ * 4, 0x80000000 | (wm << 16) | a);
            }
            if (moves[m].kind == MOVE_FULL)
              wr32(dst + o++ * 4, src);
            else
              wr32(dst + o++ * 4, (src & 0x70001fff) | 0x80000000 | 0x00e40000);
            ++used;
            if (moves[m].kind == MOVE_DOUBLE) {
              wr32(dst + o++ * 4, 0x02000001);
              wr32(dst + o++ * 4, 0x800f0000 | (a + 1));
              wr32(dst + o++ * 4, 0x80000000 | (src & 0x0fff0000) | a);
              temp_of[m] = a + 1;
              ++used;
            }
          }
          wr32(dst + o++ * 4, tok);
          for (k = 0; k < len; ++k) {
            uint32_t t = rd32(in + (i + 1 + k) * 4);
            for (m = 0; m < nmoves; ++m)
              if (moves[m].k == k) {
                uint32_t swz = moves[m].kind == MOVE_KEEP_SWIZZLE
                                   ? (t & 0x0fff0000)
                               : moves[m].kind == MOVE_ARB
                                   ? (0x00e40000 | (t & 0x0f000000))
                                   : 0x00e40000;
                t = 0x80000000 | swz | temp_of[m];
              }
            if (k == 0 && dest_fix)
              t = (t & 0x0fff0000) | 0x80000000 | (max_temp + 1 + ntemps);
            wr32(dst + o++ * 4, t);
          }
          if (dest_fix) {
            wr32(dst + o++ * 4, 0x02000001);
            wr32(dst + o++ * 4, (dtok & 0x700f1fff) | 0x80000000);
            wr32(dst + o++ * 4, 0x80e40000 | (max_temp + 1 + ntemps));
          }
          i += 1 + len;
          continue;
        }
      }
      if (pass) {
        uint32_t k2;
        for (k2 = 0; k2 < 1 + len; ++k2)
          wr32(dst + o++ * 4, rd32(in + (i + k2) * 4));
      }
      i += 1 + len;
    }
    if (pass) {
      patched = (uint8_t *)dst;
      patched_size = o * 4;
      return true;
    }
    if (!extra)
      return false;
  }
  return false;
}

static void reset_output(void) {
  free(patched);
  patched = NULL;
  patched_size = 0;
  if (out.code) {
    vkd3d_shader_free_shader_code(&out);
    out.code = NULL;
    out.size = 0;
  }
  if (msgs) {
    vkd3d_shader_free_messages(msgs);
    msgs = NULL;
  }
}

/* Compiles HLSL with the registered include files.
 * defs: "NAME=VALUE\n..." ( "NAME" alone is "NAME=1" ); target: 0 = D3D
 * bytecode, 1 = D3D assembly text. Returns a vkd3d_result ( < 0 on error ), see
 * vkw_out / vkw_msgs. */
int vkw_compile(const char *src, size_t len, const char *profile,
                const char *entry, const char *defs, int target) {
  struct vkd3d_shader_compile_info info = {0};
  struct vkd3d_shader_hlsl_source_info hlsl = {0};
  struct vkd3d_shader_preprocess_info pre = {0};
  struct vkd3d_shader_macro macros[MAX_MACROS];
  char *dcopy = NULL, *p, *nl;
  int n = 0, ret;

  /* vkd3d's FIXME/WARN logging goes to stderr through WASI fd_write, which
   * hangs some hosts */
  setenv("VKD3D_SHADER_DEBUG", "none", 1);
  reset_output();

  if (defs && *defs) {
    dcopy = dupn(defs, strlen(defs));
    for (p = dcopy; p && *p; p = nl ? nl + 1 : NULL) {
      char *eq;
      nl = strchr(p, '\n');
      if (nl)
        *nl = 0;
      if (!*p)
        continue;
      if (n == MAX_MACROS) {
        free(dcopy);
        return VKD3D_ERROR_INVALID_ARGUMENT;
      }
      eq = strchr(p, '=');
      if (eq)
        *eq++ = 0;
      macros[n].name = p;
      macros[n].value = eq ? eq : "1";
      ++n;
    }
  }

  pre.type = VKD3D_SHADER_STRUCTURE_TYPE_PREPROCESS_INFO;
  pre.macros = macros;
  pre.macro_count = n;
  pre.pfn_open_include = open_inc;
  pre.pfn_close_include = close_inc;
  hlsl.type = VKD3D_SHADER_STRUCTURE_TYPE_HLSL_SOURCE_INFO;
  hlsl.next = &pre;
  hlsl.profile = profile;
  hlsl.entry_point = entry && *entry ? entry : "main";
  info.type = VKD3D_SHADER_STRUCTURE_TYPE_COMPILE_INFO;
  info.next = &hlsl;
  info.source.code = src;
  info.source.size = len;
  info.source_type = VKD3D_SHADER_SOURCE_HLSL;
  info.target_type =
      target ? VKD3D_SHADER_TARGET_D3D_ASM : VKD3D_SHADER_TARGET_D3D_BYTECODE;
  info.log_level = VKD3D_SHADER_LOG_INFO;
  info.source_name = "shader.hlsl";
  ret = vkd3d_shader_compile(&info, &out, &msgs);
  free(dcopy);

  /* vkd3d writes ps_2_b as version 2.2, which D3D9 doesn't know: fxc /
   * d3dcompiler write 2.1 ( ps_2_x ) for ps_2_a and ps_2_b */
  if (ret >= 0 && !target && out.size >= 4) {
    uint8_t *token = (uint8_t *)out.code;
    if (token[0] == 2 && token[1] == 2 && token[2] == 0xff && token[3] == 0xff)
      token[0] = 1;
  }
  if (ret >= 0 && !target && !raw_output)
    legalize();

  return ret;
}

/* One-call job, the request is a single buffer ( u32 little endian, strings
 * NUL-terminated ): u32 target, profile\0, entry\0, defs\0, u32 file count, {
 * name\0, u32 size, bytes } * count, u32 source size, source Include files are
 * per job: the table is cleared before and after. Returns a vkd3d_result,
 * VKD3D_ERROR_INVALID_ARGUMENT for a malformed request or too many files /
 * macros. */
int vkw_job(const uint8_t *req, size_t len) {
  const uint8_t *p = req, *end = req + len;
  const char *profile, *entry, *defs;
  uint32_t target, count, size, i;
  int ret;

#define NEED(n)                                                                \
  do {                                                                         \
    if ((size_t)(end - p) < (size_t)(n))                                       \
      goto bad;                                                                \
  } while (0)
#define U32(v)                                                                 \
  do {                                                                         \
    NEED(4);                                                                   \
    v = p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24;                  \
    p += 4;                                                                    \
  } while (0)
#define STR(v)                                                                 \
  do {                                                                         \
    const uint8_t *z = memchr(p, 0, end - p);                                  \
    if (!z)                                                                    \
      goto bad;                                                                \
    v = (const char *)p;                                                       \
    p = z + 1;                                                                 \
  } while (0)

  reset_output();
  vkw_clear_files();

  U32(target);
  STR(profile);
  STR(entry);
  STR(defs);
  U32(count);
  for (i = 0; i < count; ++i) {
    const char *name;
    STR(name);
    U32(size);
    NEED(size);
    if (vkw_set_file(name, (const char *)p, size) < 0)
      goto bad;
    p += size;
  }
  U32(size);
  NEED(size);

  ret = vkw_compile((const char *)p, size, profile, entry, defs, (int)target);
  vkw_clear_files();
  return ret;

bad:
  vkw_clear_files();
  return VKD3D_ERROR_INVALID_ARGUMENT;
#undef NEED
#undef U32
#undef STR
}

const char *vkw_out(void) { return patched ? (const char *)patched : out.code; }
size_t vkw_out_size(void) { return patched ? patched_size : out.size; }
const char *vkw_msgs(void) { return msgs ? msgs : ""; }
size_t vkw_msgs_size(void) { return msgs ? strlen(msgs) : 0; }

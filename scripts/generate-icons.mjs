/**
 * 生成桌面端 / Web 图标（对齐 zlog mac-icon-mask）：
 *   - build/icon.png：黑底白标 → 主体缩进板内（75%）→ Apple 超椭圆 squircle（inset 10%）
 *   - build/icon.icns：macOS iconutil（非 Darwin 跳过）
 *   - public favicon：透明底，只放 logo 的六边形主体；浅色系统用深标、
 *     深色系统用白标（白标在浅色标签页里看不见）
 *   - public apple-touch-icon：iOS 会把透明区填黑，仍需自带底色的圆角板
 *
 * 用法：pnpm icons
 */
import { deflateSync, inflateSync } from "node:zlib"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { platform, tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import {
  applySquircleMask,
  composeMacAppIcon,
  MAC_ICON_GLYPH_PAD,
  MAC_ICON_INSET,
} from "./mac-icon-mask.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const LOGO = join(root, "public", "logo.png")
const BUILD = join(root, "build")
const PUBLIC = join(root, "public")
const CANVAS = 1024

const BG_DARK = [18, 18, 18]
// 触屏图标：圆角底铺满画布，主体 bbox 占画布 59%（对齐 zlog 的 58–60%）。
const WEB_GLYPH_RATIO = 0.59
const WEB_ICON_OPTS = { inset: 0, glyphPad: (1 - WEB_GLYPH_RATIO) / 2 }
// favicon 主体高占画布 90%，四周留一点呼吸。
const WEB_MARK_FILL = 0.9

// ── PNG decode / encode（零依赖，摘自 zlog gen-icons）────────────────

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG")
  let pos = 8
  let width = 0
  let height = 0
  let colorType = 0
  let bitDepth = 0
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString("ascii", pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === "IHDR") {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === "IDAT") {
      idat.push(data)
    } else if (type === "IEND") break
    pos += 12 + len
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`unsupported PNG (bitDepth=${bitDepth} colorType=${colorType})`)
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(idat))
  const out = Buffer.alloc(width * height * 4)
  const prev = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const cur = Buffer.alloc(stride)
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0
      const b = prev[x]
      const c = x >= bpp ? prev[x - bpp] : 0
      let v = line[x]
      switch (filter) {
        case 1:
          v += a
          break
        case 2:
          v += b
          break
        case 3:
          v += (a + b) >> 1
          break
        case 4: {
          const p = a + b - c
          const pa = Math.abs(p - a)
          const pb = Math.abs(p - b)
          const pc = Math.abs(p - c)
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
          break
        }
      }
      cur[x] = v & 0xff
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      out[o] = cur[x * bpp]
      out[o + 1] = cur[x * bpp + 1]
      out[o + 2] = cur[x * bpp + 2]
      out[o + 3] = colorType === 6 ? cur[x * bpp + 3] : 255
    }
    prev.set(cur)
  }
  return { width, height, data: out }
}

var crcTable = null
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c
    }
  }
  let c = -1
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const typeBuf = Buffer.from(type, "ascii")
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])))
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

function pngFromRgba(size, rgba) {
  const stride = size * 4 + 1
  const raw = Buffer.alloc(size * stride)
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0
    rgba.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

// ── Logo → 方图画布 → macOS 应用图标 ────────────────────────────────

/** 将非方形白标贴到方正黑底上（铺满主体，后续由 layoutGlyphOnPlate 再缩进）。 */
function placeLogoOnSquare(logo, size, bgRgb = BG_DARK) {
  const out = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    out[i * 4] = bgRgb[0]
    out[i * 4 + 1] = bgRgb[1]
    out[i * 4 + 2] = bgRgb[2]
    out[i * 4 + 3] = 255
  }
  const scale = Math.min(size / logo.width, size / logo.height) * 0.9
  const dw = Math.max(1, Math.round(logo.width * scale))
  const dh = Math.max(1, Math.round(logo.height * scale))
  const ox = Math.floor((size - dw) / 2)
  const oy = Math.floor((size - dh) / 2)
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(logo.height - 1, Math.floor((y / dh) * logo.height))
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(logo.width - 1, Math.floor((x / dw) * logo.width))
      const si = (sy * logo.width + sx) * 4
      const a = logo.data[si + 3] / 255
      if (a < 0.01) continue
      const di = ((oy + y) * size + (ox + x)) * 4
      out[di] = Math.round(logo.data[si] * a + bgRgb[0] * (1 - a))
      out[di + 1] = Math.round(logo.data[si + 1] * a + bgRgb[1] * (1 - a))
      out[di + 2] = Math.round(logo.data[si + 2] * a + bgRgb[2] * (1 - a))
      out[di + 3] = 255
    }
  }
  return out
}

/**
 * 把 logo 的主体重着色后铺到透明画布上：统一 RGB，alpha 按面积平均。
 * logo 原生边缘几乎没有抗锯齿，直接抽到 16px 会满边锯齿——它的斜边和
 * 镂空全靠缩放时的面积覆盖率生成 AA。
 */
function composeMark(logo, size, rgb) {
  const { width, height, data } = logo
  let minX = width, minY = height, maxX = -1, maxY = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  const out = Buffer.alloc(size * size * 4)
  if (maxX < minX || maxY < minY) return out
  const bw = maxX - minX + 1
  const bh = maxY - minY + 1
  const scale = (size * WEB_MARK_FILL) / Math.max(bw, bh)
  const ox = (size - bw * scale) / 2
  const oy = (size - bh * scale) / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4
      out[o] = rgb[0]
      out[o + 1] = rgb[1]
      out[o + 2] = rgb[2]
      const sx0 = minX + (x - ox) / scale
      const sy0 = minY + (y - oy) / scale
      const sx1 = minX + (x + 1 - ox) / scale
      const sy1 = minY + (y + 1 - oy) / scale
      out[o + 3] = Math.round(sampleAlpha(logo, sx0, sy0, sx1, sy1))
    }
  }
  return out
}

/** 源图矩形内的加权平均 alpha，分数像素按重叠面积计权。 */
function sampleAlpha({ width, height, data }, x0, y0, x1, y1) {
  const ix0 = Math.max(0, Math.floor(x0))
  const iy0 = Math.max(0, Math.floor(y0))
  const ix1 = Math.min(width, Math.ceil(x1))
  const iy1 = Math.min(height, Math.ceil(y1))
  if (ix1 <= ix0 || iy1 <= iy0) return 0
  let sum = 0
  for (let y = iy0; y < iy1; y++) {
    const wy = Math.min(y + 1, y1) - Math.max(y, y0)
    if (wy <= 0) continue
    for (let x = ix0; x < ix1; x++) {
      const wx = Math.min(x + 1, x1) - Math.max(x, x0)
      if (wx <= 0) continue
      sum += data[(y * width + x) * 4 + 3] * wx * wy
    }
  }
  return sum / ((x1 - x0) * (y1 - y0))
}

function writeAppIcon(logo, destPng) {
  const square = placeLogoOnSquare(logo, CANVAS, BG_DARK)
  const masked = composeMacAppIcon(square, CANVAS)
  mkdirSync(BUILD, { recursive: true })
  writeFileSync(destPng, pngFromRgba(CANVAS, masked))
}

/** 面积平均缩放（alpha 加权）；最近邻会把六边形斜边抽成锯齿。 */
function resizeArea(rgba, srcSize, dstSize) {
  if (dstSize === srcSize) return Buffer.from(rgba)
  const out = Buffer.alloc(dstSize * dstSize * 4)
  const ratio = srcSize / dstSize
  const step = ratio * ratio
  for (let y = 0; y < dstSize; y++) {
    const sy0 = y * ratio
    const sy1 = (y + 1) * ratio
    for (let x = 0; x < dstSize; x++) {
      const sx0 = x * ratio
      const sx1 = (x + 1) * ratio
      let sr = 0, sg = 0, sb = 0, sa = 0
      for (let sy = Math.floor(sy0); sy < Math.ceil(sy1); sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0)
        if (wy <= 0) continue
        for (let sx = Math.floor(sx0); sx < Math.ceil(sx1); sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0)
          if (wx <= 0) continue
          const si = (sy * srcSize + sx) * 4
          const a = rgba[si + 3] / 255
          const w = wx * wy
          sr += rgba[si] * a * w
          sg += rgba[si + 1] * a * w
          sb += rgba[si + 2] * a * w
          sa += a * w
        }
      }
      const di = (y * dstSize + x) * 4
      if (sa <= 0) continue
      out[di] = Math.round(sr / sa)
      out[di + 1] = Math.round(sg / sa)
      out[di + 2] = Math.round(sb / sa)
      out[di + 3] = Math.round((sa / step) * 255)
    }
  }
  return out
}

function writeThemedPng(rgba1024, dest, size) {
  writeFileSync(dest, pngFromRgba(size, resizeArea(rgba1024, CANVAS, size)))
}

/** 多尺寸 ICO（PNG 条目，Vista+ 与各浏览器通用），标签页可拿原生 16px。 */
function writeIco(entries, dest) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(entries.length, 4)
  let offset = 6 + entries.length * 16
  const dir = []
  for (const { size, png } of entries) {
    const e = Buffer.alloc(16)
    e[0] = size >= 256 ? 0 : size
    e[1] = size >= 256 ? 0 : size
    e.writeUInt16LE(1, 4)
    e.writeUInt16LE(32, 6)
    e.writeUInt32LE(png.length, 8)
    e.writeUInt32LE(offset, 12)
    dir.push(e)
    offset += png.length
  }
  writeFileSync(dest, Buffer.concat([header, ...dir, ...entries.map((e) => e.png)]))
}

function writeIcns(pngPath, icnsPath) {
  if (platform() !== "darwin") {
    console.warn("skip icon.icns (iconutil is macOS-only)")
    return
  }
  const sizes = {
    "icon_16x16.png": 16,
    "icon_16x16@2x.png": 32,
    "icon_32x32.png": 32,
    "icon_32x32@2x.png": 64,
    "icon_128x128.png": 128,
    "icon_128x128@2x.png": 256,
    "icon_256x256.png": 256,
    "icon_256x256@2x.png": 512,
    "icon_512x512.png": 512,
    "icon_512x512@2x.png": 1024,
  }
  const dir = mkdtempSync(join(tmpdir(), "fs-iconset-"))
  const iconset = join(dir, "AppIcon.iconset")
  mkdirSync(iconset)
  const master = decodePng(readFileSync(pngPath))
  for (const [name, size] of Object.entries(sizes)) {
    const out = Buffer.alloc(size * size * 4)
    for (let y = 0; y < size; y++) {
      const sy = Math.floor((y / size) * master.width)
      for (let x = 0; x < size; x++) {
        const sx = Math.floor((x / size) * master.width)
        const si = (sy * master.width + sx) * 4
        const di = (y * size + x) * 4
        out[di] = master.data[si]
        out[di + 1] = master.data[si + 1]
        out[di + 2] = master.data[si + 2]
        out[di + 3] = master.data[si + 3]
      }
    }
    writeFileSync(join(iconset, name), pngFromRgba(size, out))
  }
  const r = spawnSync("iconutil", ["-c", "icns", iconset, "-o", icnsPath], {
    encoding: "utf8",
  })
  rmSync(dir, { recursive: true, force: true })
  if (r.status !== 0) {
    throw new Error(`iconutil failed: ${r.stderr || r.stdout || r.status}`)
  }
}

function clearBuilderIconCache() {
  for (const p of [join(root, "dist", ".icon-icns"), join(root, "release", ".icon-icns")]) {
    if (existsSync(p)) {
      rmSync(p, { recursive: true, force: true })
      console.log("cleared electron-builder icon cache", p)
    }
  }
}

function main() {
  if (!existsSync(LOGO)) throw new Error(`Missing logo: ${LOGO}`)
  const logo = decodePng(readFileSync(LOGO))

  const iconPng = join(BUILD, "icon.png")
  writeAppIcon(logo, iconPng)
  writeIcns(iconPng, join(BUILD, "icon.icns"))

  // favicon 只放 logo 的六边形主体：浅色标签页给深标，深色标签页给白标。
  const markDark = composeMark(logo, CANVAS, BG_DARK)
  const markLight = composeMark(logo, CANVAS, [255, 255, 255])

  writeThemedPng(markLight, join(PUBLIC, "favicon-light.png"), CANVAS)
  writeThemedPng(markDark, join(PUBLIC, "favicon-dark.png"), CANVAS)
  // apple-touch 不是 favicon：iOS 会把透明区填黑，保留带底色的圆角板。
  const touchPlate = composeMacAppIcon(placeLogoOnSquare(logo, CANVAS, BG_DARK), CANVAS, WEB_ICON_OPTS)
  writeThemedPng(touchPlate, join(PUBLIC, "apple-touch-icon.png"), CANVAS)
  // .ico 是媒体查询不支持时的兜底：给 16/32/48 原生尺寸，避免浏览器缩放出锯齿。
  writeIco(
    [16, 32, 48].map((size) => ({
      size,
      png: pngFromRgba(size, resizeArea(markDark, CANVAS, size)),
    })),
    join(PUBLIC, "favicon.ico"),
  )

  clearBuilderIconCache()

  console.log(
    `Generated macOS icons (inset=${MAC_ICON_INSET}, glyphPad=${MAC_ICON_GLYPH_PAD}); ` +
      `favicon mark-only (fill=${WEB_MARK_FILL}):`
  )
  for (const rel of [
    "build/icon.png",
    "build/icon.icns",
    "public/favicon-light.png",
    "public/favicon-dark.png",
    "public/apple-touch-icon.png",
    "public/favicon.ico",
  ]) {
    const p = join(root, rel)
    console.log(`  ${rel} (${existsSync(p) ? "ok" : "missing"})`)
  }
}

main()

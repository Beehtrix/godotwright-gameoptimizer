// Image headers: width, height, whether there is an alpha channel and how many channels Godot loads, without
// decoding pixels.
import { openSync, readSync, closeSync, statSync } from "node:fs";

/**
 * PNG: IHDR, then the chunks before the first IDAT. Godot reads PNG with libpng's simplified API
 * (drivers/png/png_driver_common.cpp): gray is L8, gray with alpha LA8, RGB RGB8 and RGBA RGBA8; a tRNS chunk adds an
 * alpha channel and a palette becomes RGB8 or RGBA8. Alpha and channels stay unknown when the buffer ends before IDAT.
 */
function pngInfo(b) {
  const ct = b[25];
  const info = { format: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (ct === 4 || ct === 6) return { ...info, alpha: true, channels: ct === 4 ? 2 : 4 };
  let trns = false;
  for (let at = 8; at + 8 <= b.length; at += 12 + b.readUInt32BE(at)) {
    const type = b.toString("latin1", at + 4, at + 8);
    if (type === "tRNS") trns = true;
    else if (type === "IDAT" || type === "IEND") return { ...info, alpha: trns, channels: (ct === 0 ? 1 : 3) + (trns ? 1 : 0) };
  }
  return trns ? { ...info, alpha: true, channels: ct === 0 ? 2 : 4 } : info;
}

// DDS is loaded as it is, without an import (modules/dds: ResourceFormatDDS). What the GPU holds follows from the
// pixel format, as texture_loader_dds.cpp reads it: bits per pixel of the Image format it becomes, where RGB8 is
// uploaded as RGBA8 (renderer_rd TextureStorage), and whether it is block-compressed.
const DDS_FOURCC = { DXT1: [4, true], DXT2: [8, true], DXT3: [8, true], DXT4: [8, true], DXT5: [8, true], ATI1: [4, true], BC4U: [4, true], ATI2: [8, true], BC5U: [8, true], A2XY: [8, true] };
const DDS_FLOAT = { 111: 16, 112: 32, 113: 64, 114: 32, 115: 64, 116: 128 }; // D3DFMT R16F, G16R16F, A16B16G16R16F, R32F, G32R32F, A32B32G32R32F
const DXGI = { 2: [128], 6: [96], 10: [64], 16: [64], 24: [32], 28: [32], 29: [32], 34: [32], 41: [32], 49: [16], 54: [16], 61: [8], 65: [8], 67: [32], 71: [4, true], 72: [4, true], 74: [8, true], 75: [8, true], 77: [8, true], 78: [8, true], 80: [4, true], 83: [8, true], 85: [16], 86: [32], 87: [32], 95: [8, true], 96: [8, true], 98: [8, true], 99: [8, true], 115: [16] };

function ddsInfo(b) {
  const flags = b.readUInt32LE(8);
  const info = { format: "dds", width: b.readUInt32LE(16), height: b.readUInt32LE(12) };
  if (b.length < 128) return { ...info, compressed: true }; // no pixel format to read: assume block-compressed
  const pf = b.readUInt32LE(80);
  const bits = b.readUInt32LE(88);
  const caps2 = b.readUInt32LE(112);
  let layers = caps2 & 0x200 ? 6 : caps2 & 0x200000 ? Math.max(1, b.readUInt32LE(24)) : 1;
  let fmt = null;
  if (pf & 0x4) {
    const cc = b.toString("latin1", 84, 88);
    if (cc === "DX10" && b.length >= 148) {
      fmt = DXGI[b.readUInt32LE(128)] ?? null;
      if (b.readUInt32LE(132) === 4) layers = Math.max(1, b.readUInt32LE(24));
      layers *= Math.max(1, b.readUInt32LE(140));
    } else fmt = DDS_FOURCC[cc] ?? (DDS_FLOAT[b.readUInt32LE(84)] ? [DDS_FLOAT[b.readUInt32LE(84)]] : null);
  } else if (pf & 0x40) {
    // RGB masks: 16-bit BGRA4 and BGR565 stay 16 bits; 8888, 888, 5551 and 332 become RGB8 or RGBA8.
    fmt = [bits === 16 && (!(pf & 0x1) || b.readUInt32LE(104) === 0xf000) ? 16 : 32];
  } else fmt = [pf & 0x1 ? 16 : 8]; // luminance (L8), luminance with alpha (LA8), alpha only (L8)
  if (!fmt) return { ...info, compressed: true }; // a format Godot does not read either
  const mipmaps = flags & 0x20000 ? b.readUInt32LE(28) > 1 : false;
  return { ...info, compressed: fmt[1] === true, ...(fmt[1] ? {} : { alpha: (pf & 0x1) !== 0 }), bitsPerPixel: fmt[0], mipmaps, ...(layers > 1 ? { layers } : {}) };
}

/** Radiance .hdr: "#?RADIANCE" or "#?RGBE", header lines, a blank line, then "-Y 512 +X 1024" (height, then width). */
function radianceInfo(b) {
  const head = b.toString("latin1", 0, Math.min(b.length, 4096));
  if (!/^#\?(RADIANCE|RGBE)/.test(head)) return null;
  const lines = head.split("\n").map((l) => l.replace(/\r$/, ""));
  const blank = lines.findIndex((l, i) => i > 0 && l === "");
  if (blank < 0) return null; // truncated before the resolution line
  const res = lines.slice(blank + 1).find((l) => l.trim() !== "");
  const m = res && /^([+-])Y\s+(\d+)\s+([+-])X\s+(\d+)$/.exec(res.trim());
  if (!m) return null;
  const width = Number(m[4]);
  const height = Number(m[2]);
  return width > 0 && height > 0 ? { format: "hdr", width, height, hdr: true } : null;
}

/** OpenEXR: magic, version, then attributes "name\0 type\0 size:int32 value". The size is in dataWindow. */
function exrInfo(b) {
  if (b.length < 8 || b.readUInt32LE(0) !== 0x01312f76) return null;
  for (let at = 8; at < b.length;) {
    const nameEnd = b.indexOf(0, at);
    if (nameEnd <= at) return null; // end of the header (empty name), or truncated
    const typeEnd = b.indexOf(0, nameEnd + 1);
    if (typeEnd < 0) return null;
    const sizeAt = typeEnd + 1;
    if (sizeAt + 4 > b.length) return null;
    const size = b.readInt32LE(sizeAt);
    const valueAt = sizeAt + 4;
    if (size < 0 || valueAt + size > b.length) return null;
    if (b.toString("latin1", at, nameEnd) === "dataWindow") {
      if (size < 16 || b.toString("latin1", nameEnd + 1, typeEnd) !== "box2i") return null;
      const width = b.readInt32LE(valueAt + 8) - b.readInt32LE(valueAt) + 1;
      const height = b.readInt32LE(valueAt + 12) - b.readInt32LE(valueAt + 4) + 1;
      return width > 0 && height > 0 ? { format: "exr", width, height, hdr: true } : null;
    }
    at = valueAt + size;
  }
  return null;
}

export function imageInfoFromBuffer(b) {
  if (b.length >= 26 && b.readUInt32BE(0) === 0x89504e47) return pngInfo(b);
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      // A marker may be preceded by any number of 0xFF fill bytes (ITU T.81 B.1.1.2).
      if (b[i] !== 0xff || b[i + 1] === 0xff) {
        i++;
        continue;
      }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        // Godot loads a one-component (gray) JPEG as L8, any other as RGB8 (modules/jpg).
        return { format: "jpg", width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5), alpha: false, channels: b[i + 9] === 1 ? 1 : 3 };
      }
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) i += 2;
      else i += 2 + b.readUInt16BE(i + 2);
    }
    return null;
  }
  if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const k = b.toString("latin1", 12, 16);
    if (k === "VP8X") return { format: "webp", width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3), alpha: (b[20] & 0x10) !== 0 };
    if (k === "VP8 ") return { format: "webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff, alpha: false };
    if (k === "VP8L") {
      const v = b.readUInt32LE(21);
      return { format: "webp", width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1, alpha: ((v >> 28) & 1) === 1 };
    }
  }
  if (b.length >= 20 && b.toString("latin1", 0, 4) === "DDS ") return ddsInfo(b);
  if (b.length >= 28 && b.toString("latin1", 1, 7) === "KTX 20") return { format: "ktx2", width: b.readUInt32LE(20), height: b.readUInt32LE(24), compressed: true };
  if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d) return { format: "bmp", width: b.readInt32LE(18), height: Math.abs(b.readInt32LE(22)), alpha: false };
  return radianceInfo(b) ?? exrInfo(b);
}

export function imageInfo(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = statSync(path).size;
    let buf = Buffer.alloc(Math.min(size, 4096));
    readSync(fd, buf, 0, buf.length, 0);
    let info = imageInfoFromBuffer(buf);
    // A JPEG with a large EXIF block, an EXR/HDR header past 4 KiB, or a PNG whose color profile hides its IDAT.
    if (size > buf.length && ((!info && (buf[0] === 0xff || buf[0] === 0x76 || buf[0] === 0x23)) || (info?.format === "png" && info.alpha === undefined))) {
      buf = Buffer.alloc(Math.min(size, 1 << 20));
      readSync(fd, buf, 0, buf.length, 0);
      info = imageInfoFromBuffer(buf) ?? info;
    }
    if (!info && /\.tga$/i.test(path) && buf.length >= 18) info = { format: "tga", width: buf.readUInt16LE(12), height: buf.readUInt16LE(14), alpha: buf[16] === 32 };
    return info ? { ...info, bytes: size } : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Estimated GPU memory in bytes for a texture as Godot would upload it (desktop formats).
 * - `bitsPerPixel` (a DDS file, loaded as it is) decides on its own.
 * - VRAM-compressed: S3TC is BC1, 4 bits per pixel, for an image without alpha and BC3, 8 bits, with alpha; BPTC
 *   (compress/high_quality, and every HDR image) is 8 bits (ResourceImporterTexture, etcpak and betsy).
 * - Uncompressed: 4 bytes per pixel (RGB8 is widened to RGBA8 on upload), 8 for HDR. An L8 or LA8 image stays 1 or 2
 *   bytes only where the import keeps its format (`keepFormat`: VRAM Uncompressed, or lossless stored as PNG); the
 *   default lossless and lossy imports store WebP, which loads as RGB8 or RGBA8.
 */
export function vramBytes({ width, height, alpha, channels, bitsPerPixel, layers = 1 }, { compressed, mipmaps, hdr = false, highQuality = false, keepFormat = false }) {
  const px = width * height * layers;
  let bytes;
  if (bitsPerPixel > 0) bytes = (px * bitsPerPixel) / 8;
  else if (compressed) bytes = alpha === false && !highQuality && !hdr ? px / 2 : px;
  else bytes = px * (hdr ? 8 : keepFormat && (channels === 1 || channels === 2) ? channels : 4);
  return Math.round(bytes * (mipmaps ? 4 / 3 : 1));
}

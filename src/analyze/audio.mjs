// Audio rules: long WAV files that Godot keeps as uncompressed PCM in memory, and 3D players that are mixed at any
// distance. WAV headers are read here with positional reads, so a large data chunk is never loaded.
import { openSync, readSync, closeSync, fstatSync } from "node:fs";
import { objectProps } from "./materials.mjs";

const FORMATS = { 1: "pcm", 3: "float" };
const LOOPS = { 0: "forward", 1: "pingpong", 2: "backward" }; // smpl loop types Godot reads
const mb = (b) => Math.round((b / 1048576) * 10) / 10;
const MIN_PLAYERS = 10;

/** Header facts of a WAV file (a path or a Buffer), or null when it is not RIFF/WAVE or is cut short. */
export function wavInfo(source) {
  if (Buffer.isBuffer(source)) return parseWav((pos, len) => source.subarray(pos, pos + len), source.length);
  let fd;
  try {
    fd = openSync(source, "r");
    const size = fstatSync(fd).size;
    const read = (pos, len) => {
      const b = Buffer.alloc(Math.max(0, Math.min(len, size - pos)));
      if (b.length) readSync(fd, b, 0, b.length, pos);
      return b;
    };
    return parseWav(read, size);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseWav(read, size) {
  const head = read(0, 12);
  if (head.length < 12 || head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8, 12) !== "WAVE") return null;
  let fmt = null;
  let data = null;
  let dataFirst = false;
  let loop = null;
  for (let pos = 12; pos + 8 <= size; ) {
    const h = read(pos, 8);
    const id = h.toString("latin1", 0, 4);
    const len = h.readUInt32LE(4);
    const body = pos + 8;
    if (id === "fmt " && !fmt) {
      if (len < 16 || body + len > size) return null;
      const b = read(body, Math.min(len, 40));
      const tag = b.readUInt16LE(0);
      // WAVE_FORMAT_EXTENSIBLE carries the real format in the first two bytes of its SubFormat GUID.
      const code = tag === 0xfffe && b.length >= 26 ? b.readUInt16LE(24) : tag;
      fmt = { tag, code, channels: b.readUInt16LE(2), rate: b.readUInt32LE(4), bits: b.readUInt16LE(14) };
    } else if (id === "data" && data === null) {
      if (body + len > size) return null; // cut short: Godot stops with "Premature end of file"
      data = len;
      dataFirst = !fmt;
    } else if (id === "smpl" && !loop && len >= 52 && body + 52 <= size) {
      // Godot skips ten 32-bit words and reads the first loop's type.
      loop = LOOPS[read(body + 40, 4).readUInt32LE(0)] ?? null;
    }
    pos = body + len + (len & 1); // RIFF pads odd chunks to an even size
  }
  if (!fmt || data === null) return null;
  const bytes = fmt.bits >> 3;
  const frames = fmt.channels && bytes ? Math.floor(data / (fmt.channels * bytes)) : 0;
  // What Godot's WAV importer accepts (4.0 to master): PCM or IEEE float tags only, mono or stereo, whole bytes.
  const importable = !dataFirst && (fmt.tag === 1 || fmt.tag === 3) && (fmt.channels === 1 || fmt.channels === 2) && fmt.bits > 0 && fmt.bits % 8 === 0 && (fmt.tag !== 3 || fmt.bits % 32 === 0);
  return { format: FORMATS[fmt.code] ?? `0x${fmt.code.toString(16)}`, extensible: fmt.tag === 0xfffe, channels: fmt.channels, rate: fmt.rate, bits: fmt.bits, frames, seconds: fmt.rate ? frames / fmt.rate : 0, dataBytes: data, loop, importable };
}

/** compress/mode values of the WAV importer: 0 PCM, 1 IMA-ADPCM, 2 QOA (4.3 and later). */
export const COMPRESS = { pcm: 0, ima: 1, qoa: 2 };

function engine(version) {
  const m = /^(\d+)\.(\d+)/.exec(version ?? "");
  return m ? [Number(m[1]), Number(m[2])] : null;
}
const atLeast = (v, major, minor) => !!v && (v[0] > major || (v[0] === major && v[1] >= minor));

/** The importer's compress/mode default: PCM up to 4.3, QOA from 4.4. Null when the version is unknown. */
export function defaultCompressMode(version) {
  const v = engine(version);
  if (!v) return null;
  return atLeast(v, 4, 4) ? COMPRESS.qoa : COMPRESS.pcm;
}

/** The compressed mode to write: QOA where the importer has it (4.3 and later), IMA-ADPCM before and when unknown. */
export function compressedMode(version) {
  return atLeast(engine(version), 4, 3) ? COMPRESS.qoa : COMPRESS.ima;
}

/** Bytes Godot keeps in memory for a WAV imported with these options (after mono, 8-bit and rate limits). */
export function wavMemory(info, { mode = 0, mono = false, eightBit = false, maxRate = 0 } = {}) {
  let frames = info.frames;
  if (maxRate > 0 && info.rate > maxRate) frames = Math.floor((frames * maxRate) / info.rate);
  const ch = mono && info.channels === 2 ? 1 : info.channels;
  if (mode === COMPRESS.ima) return ch * (Math.ceil(frames / 2) + 4);
  // QOA: 8-byte header; per 5120-sample frame 8 bytes and 16 per channel; 8 bytes per 20 samples per channel.
  if (mode === COMPRESS.qoa) return 8 + Math.ceil(frames / 5120) * (16 * ch + 8) + Math.ceil(frames / 20) * 8 * ch;
  return frames * ch * (info.bits === 8 || eightBit ? 1 : 2);
}

/** WAV files at least `minSeconds` long that import (or will import) as uncompressed PCM. */
export function longPcmWavs(project, { minSeconds = 10 } = {}) {
  const fallback = defaultCompressMode(project.engineVersion);
  const out = [];
  for (const f of project.ext(".wav")) {
    const imp = project.importOf(f);
    if (imp && imp.importer !== "wav") continue; // kept as a file or skipped: not an AudioStreamWAV
    const explicit = imp?.param("compress/mode");
    const mode = typeof explicit === "number" ? explicit : fallback;
    if (mode !== COMPRESS.pcm) continue;
    const info = wavInfo(project.abs(f));
    if (!info || !info.importable || info.seconds < minSeconds) continue;
    const opts = { mono: imp?.param("force/mono") === true, eightBit: imp?.param("force/8_bit") === true, maxRate: imp?.param("force/max_rate") === true ? Number(imp.param("force/max_rate_hz")) || 0 : 0 };
    const loopMode = imp?.param("edit/loop_mode");
    // edit/loop_mode: 0 detect from the WAV, 1 disabled, 2 forward, 3 ping-pong, 4 backward.
    const loop = loopMode === 3 ? "pingpong" : loopMode === 4 ? "backward" : loopMode === 1 ? null : loopMode === 2 ? "forward" : info.loop;
    out.push({ file: f, imported: !!imp, info, loop, bytes: wavMemory(info, { ...opts, mode: COMPRESS.pcm }), opts });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

function wavFinding(project) {
  const list = longPcmWavs(project);
  if (!list.length) return null;
  const mode = compressedMode(project.engineVersion);
  const now = list.reduce((a, w) => a + w.bytes, 0);
  const then = list.reduce((a, w) => a + wavMemory(w.info, { ...w.opts, mode }), 0);
  const missing = list.filter((w) => !w.imported).length;
  const describe = (i) => `${i.rate} Hz ${i.channels === 1 ? "mono" : "stereo"} ${i.bits}-bit${i.format === "float" ? " float" : ""}`;
  return {
    id: "audio/long-uncompressed-wav",
    severity: now >= 100 * 1048576 ? "high" : now >= 20 * 1048576 ? "medium" : "low",
    category: "memory",
    title: `${list.length} long WAV ${list.length === 1 ? "file is" : "files are"} imported as uncompressed PCM (${mb(now)} MB in memory)`,
    detail:
      "Godot loads an AudioStreamWAV into memory in full when it loads the resource, and uncompressed PCM is 16 bits per sample per channel (8 for 8-bit files): a three-minute stereo track at 44.1 kHz is about 30 MB. Short effects can stay PCM: it is the cheapest to mix. Music and ambience belong in Ogg Vorbis, or in the WAV importer's compressed mode: Quite OK Audio (compress/mode = 2, from Godot 4.3; the default from 4.4) is about a fifth of the size, IMA-ADPCM (compress/mode = 1) a quarter. The fix writes the compressed mode into the .import files; the project then needs a re-import." +
      (missing ? ` ${missing} of these have no .import file yet: import the project once, then run the fix.` : ""),
    evidence: list.slice(0, 10).map((w) => ({ file: w.file, seconds: Math.round(w.info.seconds * 10) / 10, mb: mb(w.bytes), format: describe(w.info), import: w.imported ? "pcm" : "missing" })),
    metric: { files: list.length, mb: mb(now), after_mb: mb(then), saved_mb: mb(now - then) },
    fix: missing < list.length ? { fix: "audio" } : null,
    gain: `${mb(now - then)} MB of memory`,
    risk: "reimport",
  };
}

/** AudioStreamPlayer3D nodes of a flattened scene whose max_distance is unset or 0 (no limit), by where they are defined. */
export function unboundedPlayers(world, flat) {
  const props = objectProps(world, flat);
  const groups = new Map();
  let count = 0;
  flat.objects.forEach((o, i) => {
    if (o.type !== "AudioStreamPlayer3D") return;
    const get = props(i);
    const max = get("max_distance")?.value;
    if (typeof max === "number" && max > 0) return;
    count++;
    const key = `${o.scene}|${o.local}`;
    if (!groups.has(key)) groups.set(key, { file: o.scene, node: o.local, copies: 0, autoplay: get("autoplay")?.value === true });
    groups.get(key).copies++;
  });
  return { count, groups: [...groups.values()].sort((a, b) => b.copies - a.copies) };
}

function playersFinding(world, flat, scene) {
  const { count, groups } = unboundedPlayers(world, flat);
  if (count < MIN_PLAYERS) return null;
  return {
    id: "audio/players-without-max-distance",
    scene,
    severity: "low",
    category: "audio",
    title: `${count} AudioStreamPlayer3D nodes have no max_distance`,
    detail:
      "max_distance only limits a player when it is greater than 0, and 0 is the default. Without it a playing AudioStreamPlayer3D is mixed for the listener wherever the listener is: the attenuation models only make it quieter with distance, they never reach silence. With max_distance set, Godot skips the mixing while the listener is farther away, which saves CPU. Set it on each player (in the scene that defines it, so every copy gets it) to the distance where it stops being audible.",
    evidence: groups.slice(0, 10),
    metric: { players: count, autoplay: groups.reduce((a, g) => a + (g.autoplay ? g.copies : 0), 0) },
    fix: null,
    gain: "less audio mixing on the audio thread",
    risk: "safe",
  };
}

export function analyze(project, ctx = {}) {
  const out = [];
  const wav = wavFinding(project);
  if (wav) out.push(wav);
  if (ctx.world) for (const s of ctx.scenes ?? []) {
    const f = playersFinding(ctx.world, s.flat, s.scene);
    if (f) out.push(f);
  }
  return out;
}

export const EXPLAIN = {
  audio: {
    title: "Audio memory and 3D audio mixing",
    findings: ["audio/"],
    text: "A WAV file becomes an AudioStreamWAV that is held in memory in full: as uncompressed PCM that is 16 bits per sample per channel, about 10 MB per minute of stereo at 44.1 kHz. Godot's WAV importer can store it compressed instead (compress/mode: 0 PCM, 1 IMA-ADPCM, 2 Quite OK Audio; QOA exists from 4.3 and is the default from 4.4, so projects started earlier keep 0 in their .import files). QOA is about a fifth of PCM and can seek and loop in every mode. IMA-ADPCM, the only compressed mode before 4.3, is a quarter of PCM, cannot seek (play from a position starts at 0) and loops forward only, so the fix skips ping-pong and backward loops there. Ogg Vorbis files are smaller still and suit music. Short sound effects stay PCM: they are small and the cheapest to mix. An AudioStreamPlayer3D is mixed while it plays, near or far, unless max_distance is above 0: then Godot skips it while the listener is beyond that distance.",
    check: "After optimizer_fix audio, re-import (godot --headless --import, or optimizer_bench with reimport) and listen to the compressed tracks; Performance.MEMORY_STATIC in a benchmark drops by the saved amount. optimizer_undo restores the .import files.",
  },
};

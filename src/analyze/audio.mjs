// Audio rules: WAV files Godot's importer refuses, long WAV files that Godot keeps as uncompressed PCM in memory,
// and 3D players that are mixed at any distance. WAV headers are read here with positional reads, so a large data
// chunk is never loaded.
import { openSync, readSync, closeSync, fstatSync } from "node:fs";
import { objectProps } from "./materials.mjs";

const FORMATS = { 1: "pcm", 3: "float" };
const LOOPS = { 0: "forward", 1: "pingpong", 2: "backward" }; // smpl loop types Godot reads
const mb = (b) => Math.round((b / 1048576) * 10) / 10;
const MIN_PLAYERS = 10;

/** Reads a WAV source (a path or a Buffer) with positional reads; null when the file cannot be read. */
function withReader(source, fn) {
  if (Buffer.isBuffer(source)) return fn((pos, len) => source.subarray(pos, pos + len), source.length);
  let fd;
  try {
    fd = openSync(source, "r");
    const size = fstatSync(fd).size;
    const read = (pos, len) => {
      const b = Buffer.alloc(Math.max(0, Math.min(len, size - pos)));
      if (b.length) readSync(fd, b, 0, b.length, pos);
      return b;
    };
    return fn(read, size);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Header facts of a WAV file (a path or a Buffer), or null when it is not RIFF/WAVE or is cut short. */
export function wavInfo(source) {
  const s = withReader(source, scanWav);
  if (!s || !s.riff || s.fmtShort || s.dataCut || !s.fmt || s.data === null) return null;
  const { fmt, data, dataFirst, loop } = s;
  const bytes = fmt.bits >> 3;
  const frames = fmt.channels && bytes ? Math.floor(data / (fmt.channels * bytes)) : 0;
  // What Godot's WAV importer accepts (4.0 to master): PCM or IEEE float tags only, mono or stereo, whole bytes.
  const importable = !dataFirst && (fmt.tag === 1 || fmt.tag === 3) && (fmt.channels === 1 || fmt.channels === 2) && fmt.bits > 0 && fmt.bits % 8 === 0 && (fmt.tag !== 3 || fmt.bits % 32 === 0);
  return { format: FORMATS[fmt.code] ?? `0x${fmt.code.toString(16)}`, extensible: fmt.tag === 0xfffe, channels: fmt.channels, rate: fmt.rate, bits: fmt.bits, frames, seconds: fmt.rate ? frames / fmt.rate : 0, dataBytes: data, loop, importable };
}

/** The chunks of a RIFF/WAVE file as Godot's importer walks them: the first fmt and data chunks and the smpl loop. */
function scanWav(read, size) {
  const head = read(0, 12);
  if (head.length < 12 || head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8, 12) !== "WAVE") return { riff: false, head: read(0, 64), size };
  let fmt = null;
  let fmtShort = false;
  let data = null;
  let dataFirst = false;
  let dataCut = false;
  let loop = null;
  for (let pos = 12; pos + 8 <= size; ) {
    const h = read(pos, 8);
    const id = h.toString("latin1", 0, 4);
    const len = h.readUInt32LE(4);
    const body = pos + 8;
    if (id === "fmt " && !fmt) {
      if (len < 16 || body + len > size) {
        fmtShort = true;
        break;
      }
      const b = read(body, Math.min(len, 40));
      const tag = b.readUInt16LE(0);
      // WAVE_FORMAT_EXTENSIBLE carries the real format in the first two bytes of its SubFormat GUID.
      const code = tag === 0xfffe && b.length >= 26 ? b.readUInt16LE(24) : tag;
      fmt = { tag, code, channels: b.readUInt16LE(2), rate: b.readUInt32LE(4), bits: b.readUInt16LE(14) };
    } else if (id === "data" && data === null) {
      dataFirst = !fmt;
      if (body + len > size) {
        // Cut short: up to 4.3 the importer stops with "Premature end of file", from 4.4 it keeps what is there.
        dataCut = true;
        data = size - body;
        break;
      }
      data = len;
    } else if (id === "smpl" && !loop && len >= 52 && body + 52 <= size) {
      // Godot skips ten 32-bit words and reads the first loop's type.
      loop = LOOPS[read(body + 40, 4).readUInt32LE(0)] ?? null;
    }
    pos = body + len + (len & 1); // RIFF pads odd chunks to an even size
  }
  return { riff: true, fmt, fmtShort, data, dataFirst, dataCut, loop };
}

// Format tags Godot's importer meets in the wild; it reads only 1 (PCM) and 3 (IEEE float).
const CODECS = { 1: "PCM", 2: "Microsoft ADPCM", 3: "IEEE float", 6: "A-law", 7: "mu-law", 0x11: "IMA ADPCM", 0x31: "GSM 6.10", 0x50: "MPEG audio", 0x55: "MP3", 0xfffe: "WAVE_FORMAT_EXTENSIBLE" };
const codecName = (code) => CODECS[code] ?? `format 0x${code.toString(16).padStart(4, "0")}`;
const CHANNELS = { 1: "mono", 2: "stereo" };

/** ffmpeg arguments that write what Godot reads: plain 16-bit PCM, at most stereo and 48 kHz (no extensible header). */
function pcmCommand(fmt) {
  const ac = fmt && fmt.channels > 2 ? " -ac 2" : "";
  const ar = fmt && fmt.rate > 48000 ? " -ar 48000" : "";
  return `ffmpeg -i in.wav${ac}${ar} -c:a pcm_s16le out.wav`;
}

/** What the start of a file that is not RIFF/WAVE really is. */
function notWave(head, size) {
  const text = head.toString("latin1");
  const reexport = "Re-export it as 16-bit PCM WAV (sound effects) or Ogg Vorbis (music, ambience)";
  if (size === 0) return { reason: "empty", problem: "the file is empty", reexport };
  if (text.startsWith("version https://git-lfs")) return { reason: "git-lfs-pointer", problem: "the file is a Git LFS pointer, not the audio", reexport: "Fetch the real file with git lfs pull (and make sure the build machine runs it too)" };
  if (text.startsWith("RF64") || text.startsWith("BW64")) return { reason: "rf64", problem: `an ${text.slice(0, 4)} file (the 64-bit WAV variant): Godot reads only files that start with RIFF`, reexport: `${reexport}; split audio over 4 GB` };
  if (text.startsWith("RIFX")) return { reason: "big-endian", problem: "a big-endian RIFX file: Godot reads only little-endian RIFF", reexport };
  if (text.startsWith("RIFF")) return { reason: "not-wave", problem: `a RIFF file of type '${text.slice(8, 12)}', not WAVE`, reexport };
  if (text.startsWith("OggS")) return { reason: "ogg-named-wav", problem: "an Ogg file with a .wav name", reexport: "Rename it to .ogg: Godot imports Ogg Vorbis by extension" };
  if (text.startsWith("ID3") || (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return { reason: "mp3-named-wav", problem: "an MP3 file with a .wav name", reexport: "Rename it to .mp3: Godot imports MP3 by extension" };
  if (text.startsWith("fLaC")) return { reason: "flac-named-wav", problem: "a FLAC file with a .wav name", reexport };
  if (text.startsWith("FORM")) return { reason: "aiff-named-wav", problem: "an AIFF file with a .wav name", reexport };
  return { reason: "not-riff", problem: "the file does not start with RIFF: it is not a WAV file", reexport };
}

/**
 * Why Godot cannot make a sound from this WAV file (a path or a Buffer), or null when it imports. Mirrors the checks of
 * the importer (editor/import/resource_importer_wav.cpp up to 4.3, AudioStreamWAV::load_from_buffer from 4.4): the
 * file must start with RIFF....WAVE; the first data chunk must come after the fmt chunk; the format tag must be 1
 * (PCM) or 3 (IEEE float), so WAVE_FORMAT_EXTENSIBLE (0xFFFE) is refused even with PCM inside; 1 or 2 channels;
 * a whole number of bytes per sample, and 32 or 64 bits for float. 24- and 32-bit PCM and 32- and 64-bit float
 * import (Godot keeps 16 bits). A data chunk that is cut short fails up to 4.3; from 4.4 Godot keeps the part that
 * is there, and an unknown version proves nothing. {reason, problem, reexport, command, header} or null.
 */
export function wavRefusal(source, version) {
  return withReader(source, (read, size) => {
    const s = scanWav(read, size);
    if (!s.riff) {
      const r = notWave(s.head, s.size);
      const convert = !["empty", "git-lfs-pointer", "ogg-named-wav", "mp3-named-wav", "not-riff"].includes(r.reason);
      return { ...r, header: `starts with ${JSON.stringify(s.head.toString("latin1", 0, 4).replace(/[^\x20-\x7e]/g, "."))}`, ...(convert ? { command: pcmCommand(null) } : {}) };
    }
    const { fmt } = s;
    const header = fmt ? `${fmt.rate} Hz ${CHANNELS[fmt.channels] ?? `${fmt.channels}-channel`} ${fmt.bits}-bit ${fmt.tag === 0xfffe ? `${codecName(fmt.code)} in WAVE_FORMAT_EXTENSIBLE` : codecName(fmt.tag)}` : "no fmt chunk";
    const pcm = `Re-export it as 16-bit PCM WAV (format tag 1) for a sound effect, or as Ogg Vorbis for music and ambience`;
    const out = (reason, problem, reexport = pcm) => ({ reason, problem, reexport, command: pcmCommand(fmt), header });
    if (s.fmtShort) return null; // a fmt chunk under 16 bytes: Godot reads past it, what it makes of that is not certain
    // Godot breaks off at a data chunk it meets before fmt: the sound comes out empty.
    if (s.data !== null && s.dataFirst) return out("data-before-fmt", "the data chunk comes before the fmt chunk: Godot stops reading there and imports a sound with no samples", "Re-save it in an audio editor (it writes fmt before data), or re-export it");
    if (!fmt) return out("no-fmt", "there is no fmt chunk: Godot imports a sound with no samples");
    if (fmt.tag !== 1 && fmt.tag !== 3) {
      if (fmt.tag === 0xfffe) return out("extensible", `the header is WAVE_FORMAT_EXTENSIBLE (format tag 0xFFFE${fmt.code === 1 || fmt.code === 3 ? `, ${codecName(fmt.code)} inside` : ""}): Godot accepts only tags 1 and 3 and refuses it ("Format not supported for WAVE file (not PCM)")`, `${pcm}. Tools write the extensible header for more than 2 channels, more than 16 bits or more than 48 kHz`);
      if (fmt.tag === 0x55 || fmt.tag === 0x50) return out("compressed", `the samples are ${codecName(fmt.tag)} inside a WAV: Godot refuses every format but PCM and IEEE float`, "Save it as a plain .mp3 (Godot imports MP3), or re-export it as 16-bit PCM WAV or Ogg Vorbis");
      return out("compressed", `the samples are ${codecName(fmt.tag)}: Godot refuses every format but PCM and IEEE float ("Format not supported for WAVE file (not PCM)")`);
    }
    if (fmt.channels !== 1 && fmt.channels !== 2) return out("channels", `${fmt.channels} channels: Godot imports mono and stereo only ("not stereo or mono")`, `Mix it down to stereo or mono. ${pcm}`);
    if (fmt.bits === 0 || fmt.bits % 8) return out("bits", `${fmt.bits} bits per sample: Godot needs whole bytes (8, 16, 24 or 32)`);
    if (fmt.tag === 3 && fmt.bits !== 32 && fmt.bits !== 64) return out("float-bits", `${fmt.bits}-bit float: Godot reads 32- and 64-bit float only`);
    if (fmt.tag === 1 && fmt.bits > 32) return out("pcm-bits", `${fmt.bits}-bit PCM: Godot's reader packs a sample into 32 bits (its own message names 8, 16, 24 or 32), so wider samples come out wrong`);
    if (s.data === null) return out("no-data", "there is no data chunk: Godot imports a sound with no samples", "Re-export it: the file has no audio in it");
    if (s.dataCut) {
      const v = engine(version);
      if (v && !atLeast(v, 4, 4)) return out("truncated", `the data chunk is cut short (${size} bytes on disk): Godot ${version} stops with "Premature end of file"`, "Re-export or copy the file again: it is incomplete (from Godot 4.4 the importer keeps the part that is there)");
    }
    return null;
  });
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

/** WAV files Godot's importer refuses or turns into an empty sound. Files kept as they are or skipped are left out. */
export function unimportableWavs(project) {
  const out = [];
  for (const f of project.ext(".wav")) {
    const imp = project.importOf(f);
    if (imp && imp.importer !== "wav") continue; // importer="keep" or "skip": Godot does not read the samples
    const r = wavRefusal(project.abs(f), project.engineVersion);
    if (!r) continue;
    const remap = imp?.sections.find((s) => s.tag === "remap");
    out.push({ file: f, ...r, failed: remap?.get("valid") === false });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

function refusedFinding(project) {
  const list = unimportableWavs(project);
  if (!list.length) return null;
  const failed = list.filter((w) => w.failed).length;
  return {
    id: "audio/wav-not-importable",
    severity: "high",
    category: "audio",
    title: `${list.length} WAV ${list.length === 1 ? "file does" : "files do"} not import: the sound is missing in the game`,
    detail:
      "Godot's WAV importer reads RIFF/WAVE files with the format tag 1 (PCM) or 3 (IEEE float), one or two channels and a whole number of bytes per sample (float in 32 or 64 bits). It refuses WAVE_FORMAT_EXTENSIBLE headers (tag 0xFFFE, which many tools write for 24-bit, more than two channels or more than 48 kHz, even with plain PCM inside), compressed WAVs (ADPCM, A-law, mu-law, MP3 inside) and anything else; the editor prints \"Error importing\" and writes valid=false into the .import file. A data chunk before the fmt chunk, or none at all, imports as a sound with no samples; a file cut short fails up to Godot 4.3. The AudioStreamPlayer that uses such a file has no stream (load returns null), in the editor and in the exported game. 24- and 32-bit PCM and 32- or 64-bit float are fine: Godot converts them to 16 bits. Re-export each file as 16-bit PCM WAV with a plain header (short effects) or as Ogg Vorbis (music, ambience); the command in the evidence does it with ffmpeg." +
      (failed ? ` ${failed} of them already failed to import (valid=false in the .import file).` : ""),
    evidence: list.slice(0, 12).map((w) => ({ file: w.file, header: w.header, reason: w.reason, problem: w.problem, reexport: w.reexport, ...(w.command ? { command: w.command } : {}), ...(w.failed ? { import: "failed (valid=false)" } : {}) })),
    metric: { files: list.length, failed, reasons: [...new Set(list.map((w) => w.reason))] },
    fix: null,
    gain: "the sounds play",
    risk: "content",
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
  const refused = refusedFinding(project);
  if (refused) out.push(refused);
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
    text: "A WAV file becomes an AudioStreamWAV that is held in memory in full: as uncompressed PCM that is 16 bits per sample per channel, about 10 MB per minute of stereo at 44.1 kHz. Godot's WAV importer can store it compressed instead (compress/mode: 0 PCM, 1 IMA-ADPCM, 2 Quite OK Audio; QOA exists from 4.3 and is the default from 4.4, so projects started earlier keep 0 in their .import files). QOA is about a fifth of PCM and can seek and loop in every mode. IMA-ADPCM, the only compressed mode before 4.3, is a quarter of PCM, cannot seek (play from a position starts at 0) and loops forward only, so the fix skips ping-pong and backward loops there. Ogg Vorbis files are smaller still and suit music. Short sound effects stay PCM: they are small and the cheapest to mix. An AudioStreamPlayer3D is mixed while it plays, near or far, unless max_distance is above 0: then Godot skips it while the listener is beyond that distance. The WAV importer itself is strict (resource_importer_wav.cpp to 4.3, AudioStreamWAV::load_from_buffer from 4.4, the same checks in every version): RIFF/WAVE only, format tag 1 (PCM) or 3 (IEEE float) and nothing else, so WAVE_FORMAT_EXTENSIBLE (0xFFFE) headers are refused even with PCM inside; one or two channels; 8, 16, 24 or 32 bits (float: 32 or 64). Such a file fails to import (valid=false in its .import file) and the sound is missing everywhere. A data chunk before fmt, or no data chunk, gives an empty sound; a file cut short fails up to 4.3 and keeps what is there from 4.4. Re-export as 16-bit PCM WAV with a plain header (ffmpeg -i in.wav -c:a pcm_s16le out.wav, adding -ac 2 for more channels and -ar 48000 above 48 kHz) or as Ogg Vorbis.",
    check: "For audio/wav-not-importable: re-export the files, re-import, and the .import files no longer say valid=false; optimizer_audit is quiet about them. After optimizer_fix audio, re-import (godot --headless --import, or optimizer_bench with reimport) and listen to the compressed tracks; Performance.MEMORY_STATIC in a benchmark drops by the saved amount. optimizer_undo restores the .import files.",
  },
};

// The audio fix: long WAV files get the importer's compressed mode in their .import files. Writes through the
// transaction only; untouched sections of an .import file are written back byte for byte.
import { parseSections, writeSections } from "../godot/tscn.mjs";
import { longPcmWavs, compressedMode, wavMemory, COMPRESS } from "../analyze/audio.mjs";

const mb = (b) => Math.round((b / 1048576) * 10) / 10;

/** Sets compress/mode in an .import file; false when it is already set or the file has no [params]. */
function setCompressMode(project, tx, resPath, mode) {
  const file = resPath + ".import";
  const text = tx.writes.get(file) ?? project.text(file);
  if (text === null) return false;
  const sections = parseSections(text, { ini: true });
  const params = sections.find((s) => s.tag === "params");
  if (!params || params.rawOf("compress/mode") === String(mode)) return false;
  params.set("compress/mode", String(mode));
  tx.write(file, writeSections(sections).replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "\n"));
  // Godot re-imports a file whose .md5 stamp is missing.
  const dest = sections.find((s) => s.tag === "remap")?.get("path");
  if (typeof dest === "string") {
    const md5 = project.rel(dest).replace(/\.[^./]+$/, ".md5");
    if (project.exists(md5)) tx.delete(md5);
  }
  return true;
}

export function fixAudio(project, tx, { minSeconds = 10 } = {}) {
  const mode = compressedMode(project.engineVersion);
  const name = mode === COMPRESS.qoa ? "Quite OK Audio" : "IMA-ADPCM";
  const done = [];
  const missing = [];
  const skipped = [];
  let before = 0;
  let after = 0;
  for (const w of longPcmWavs(project, { minSeconds })) {
    if (!w.imported) {
      missing.push(w.file);
      continue;
    }
    // IMA-ADPCM plays every loop forward: a ping-pong or backward loop would change.
    if (mode === COMPRESS.ima && (w.loop === "pingpong" || w.loop === "backward")) {
      skipped.push({ file: w.file, why: `${w.loop} loop: IMA-ADPCM loops forward only` });
      continue;
    }
    if (!setCompressMode(project, tx, w.file, mode)) continue;
    const then = wavMemory(w.info, { ...w.opts, mode });
    done.push({ file: w.file, seconds: Math.round(w.info.seconds * 10) / 10, mb_before: mb(w.bytes), mb_after: mb(then) });
    before += w.bytes;
    after += then;
  }
  const notes = [];
  if (done.length) notes.push(`compress/mode = ${mode} (${name}). Re-import: \`godot --headless --path <project> --import\` (optimizer_bench with reimport does it).`);
  if (done.length && mode === COMPRESS.ima) notes.push("IMA-ADPCM cannot seek: play(from_position) and seek() start these files at 0. Godot 4.3 and later have Quite OK Audio, which can.");
  if (missing.length) notes.push(`${missing.length} WAV files have no .import file yet (${missing.slice(0, 5).join(", ")}): import the project once, then run the fix again.`);
  if (!done.length && !missing.length && !skipped.length) notes.push(`No WAV file of ${minSeconds} s or longer is imported as PCM.`);
  return {
    imports_changed: done.length,
    mode,
    mb_before: mb(before),
    mb_after: mb(after),
    files: done.slice(0, 40),
    ...(skipped.length ? { skipped } : {}),
    reimport: done.length > 0,
    note: notes.join(" "),
  };
}

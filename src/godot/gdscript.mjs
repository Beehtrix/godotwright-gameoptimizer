// A light GDScript reader for performance patterns: which lines are in which function and inside which loops, with
// strings and comments blanked out. Not a parser; indentation is enough for what the rules need, once the lines that
// continue a statement are known: GDScript ignores indentation inside brackets, after a backslash and inside a
// multi-line string.

// A function declaration: annotations and `static` may come first. Only one outside a function body counts; a
// `func name(` inside a body or inside brackets is a lambda.
const FUNC = /^\s*(?:@\w+(?:\([^()]*\))?\s+)*(?:static\s+)?func\s+([A-Za-z_]\w*)\s*\(/;
const LOOP = /^\s*(for|while)\b/;
// A body written on the header's line sits one level deeper, as if it had a line of its own.
const LEVEL = 4;

/** Iterations of a for loop when its header says (`for i in 8:`, range(64), range(2, 10), range(0, 10, 2)); Infinity otherwise. */
export function loopBound(header) {
  const it = /^\s*for\b.*?\bin\s+(.+):\s*$/.exec(header)?.[1].trim() ?? "";
  if (/^\d+$/.test(it)) return Number(it);
  const r = /^range\(\s*(\d+)\s*(?:,\s*(\d+)\s*(?:,\s*(\d+)\s*)?)?\)$/.exec(it);
  if (!r) return Infinity;
  if (r[2] === undefined) return Number(r[1]);
  const step = Number(r[3] ?? 1);
  return step > 0 ? Math.max(0, Math.ceil((Number(r[2]) - Number(r[1])) / step)) : Infinity;
}

/** Open brackets after `code`, starting from `depth` (strings and comments are blanked already). */
function bracketDepth(code, depth) {
  for (const c of code) {
    if (c === "(" || c === "[" || c === "{") depth++;
    else if ((c === ")" || c === "]" || c === "}") && depth > 0) depth--;
  }
  return depth;
}

/** The colon that ends a block header, outside brackets and at or after `from`; -1 if there is none. */
function headerColon(code, from = 0) {
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    else if (c === ":" && depth === 0 && i >= from) return i;
  }
  return -1;
}

export function scanScript(text) {
  const raw = text.replace(/\r\n/g, "\n").split("\n");
  const lines = [];
  const inString = new Set(); // lines that begin inside a multi-line string
  let inTriple = null;
  for (let i = 0; i < raw.length; i++) {
    let src = raw[i];
    let code = "";
    let j = 0;
    if (inTriple) {
      inString.add(i + 1);
      const end = src.indexOf(inTriple);
      if (end < 0) {
        lines.push({ n: i + 1, indent: -1, code: "", raw: src });
        continue;
      }
      j = end + 3;
      code = " ".repeat(j);
      inTriple = null;
    }
    while (j < src.length) {
      const c = src[j];
      if (c === "#") break;
      if (c === '"' || c === "'") {
        if (src.startsWith(c.repeat(3), j)) {
          const end = src.indexOf(c.repeat(3), j + 3);
          if (end < 0) {
            inTriple = c.repeat(3);
            code += '""';
            j = src.length;
            break;
          }
          code += '""' + " ".repeat(end + 3 - j - 2);
          j = end + 3;
          continue;
        }
        let k = j + 1;
        while (k < src.length && src[k] !== c) k += src[k] === "\\" ? 2 : 1;
        code += c + " ".repeat(Math.max(0, k - j - 1)) + c;
        j = k + 1;
        continue;
      }
      code += c;
      j++;
    }
    const m = /^[\t ]*/.exec(src)[0];
    const indent = code.trim() === "" ? -1 : m.replace(/\t/g, "    ").length;
    lines.push({ n: i + 1, indent, code, raw: src });
  }
  // Function and loop ranges by indentation. A continuation line (inside brackets, after a backslash, or after a
  // multi-line string) belongs to the statement it continues: it never ends a function or a loop, whatever its
  // indentation, and its `indent` is raised to one past the statement's. A one-line body (`func f(): x`,
  // `for i in 9: x`) is one more entry in the function's lines, one level deeper than its header.
  const funcs = [];
  let fn = null;
  const loops = []; // stack of {indent, small}
  let depth = 0; // brackets open at the start of the line
  let joined = false; // the previous line ended in a backslash
  let stmt = null; // the statement that continuation lines belong to: {indent, header: "func" | "loop" | null, ...}
  for (const l of lines) {
    if (l.indent < 0) continue;
    const cont = stmt !== null && (depth > 0 || joined || inString.has(l.n));
    depth = bracketDepth(l.code, depth);
    joined = /\\\s*$/.test(l.code);
    if (cont) {
      l.cont = true;
      l.indent = Math.max(l.indent, stmt.indent + 1);
      l.func = fn?.name ?? null;
      if (stmt.header === "func") continue; // the rest of a signature: not part of the body
      if (stmt.header === "loop") {
        // the rest of a loop header: evaluated once, before the loop
        l.loopDepth = stmt.loopDepth;
        l.smallLoop = stmt.smallLoop;
        if (fn) fn.lines.push(l);
        continue;
      }
    }
    while (loops.length && l.indent <= loops[loops.length - 1].indent) loops.pop();
    if (fn && l.indent <= fn.indent) fn = null;
    const f = !cont && !fn ? FUNC.exec(l.code) : null;
    if (f) {
      fn = { name: f[1], indent: l.indent, line: l.n, lines: [] };
      funcs.push(fn);
      loops.length = 0;
      const colon = headerColon(l.code);
      const body = colon >= 0 ? l.code.slice(colon + 1) : "";
      if (body.trim()) {
        fn.lines.push({ n: l.n, indent: l.indent + LEVEL, code: " ".repeat(colon + 1) + body, raw: l.raw, func: fn.name, loopDepth: 0, smallLoop: false, inline: true });
        stmt = { indent: l.indent + LEVEL, header: null };
      } else stmt = { indent: l.indent, header: colon < 0 ? "func" : null };
      continue;
    }
    l.func = fn?.name ?? null;
    l.loopDepth = loops.length;
    const loop = LOOP.exec(l.code);
    let colon = -1;
    if (loop) {
      colon = headerColon(l.code, loop[1] === "for" ? Math.max(0, l.code.search(/\bin\b/)) : 0);
      const head = colon >= 0 ? l.code.slice(0, colon + 1) : l.code;
      loops.push({ indent: l.indent, small: loop[1] === "for" && loopBound(head) <= 4 });
      l.loopDepth = loops.length - 1;
    }
    l.smallLoop = loops.length > 0 && loops.every((x) => x.small);
    const body = colon >= 0 ? l.code.slice(colon + 1) : "";
    if (!cont) stmt = { indent: body.trim() ? l.indent + LEVEL : l.indent, header: loop && colon < 0 ? "loop" : null, loopDepth: l.loopDepth, smallLoop: l.smallLoop };
    if (!fn) continue;
    if (!body.trim()) {
      fn.lines.push(l);
      continue;
    }
    // `for i in 500: add_child(x)`: the header in the enclosing block, its body inside the loop.
    fn.lines.push({ ...l, code: l.code.slice(0, colon + 1) });
    fn.lines.push({ n: l.n, indent: l.indent + LEVEL, code: " ".repeat(colon + 1) + body, raw: l.raw, func: fn.name, loopDepth: loops.length, smallLoop: l.smallLoop, inline: true });
  }
  const ext = /^\s*extends\s+([A-Za-z_][\w.]*|"[^"]*")/m.exec(lines.map((l) => l.code).join("\n"));
  return { lines, funcs, extends: ext ? ext[1] : null, toolScript: /^@tool\b/m.test(text) };
}

export const HOT_FUNCS = new Set(["_process", "_physics_process", "_integrate_forces", "_draw", "_input", "_unhandled_input"]);

/** Names of functions reachable from the per-frame callbacks inside this script (one file deep). */
export function hotFunctions(scan) {
  const names = new Set(scan.funcs.map((f) => f.name));
  const hot = new Set(scan.funcs.filter((f) => HOT_FUNCS.has(f.name) && f.name !== "_input" && f.name !== "_unhandled_input").map((f) => f.name));
  let grew = true;
  let rounds = 0;
  while (grew && rounds++ < 6) {
    grew = false;
    for (const f of scan.funcs) {
      if (!hot.has(f.name)) continue;
      for (const l of f.lines) {
        for (const m of l.code.matchAll(/(?<![.\w])([A-Za-z_]\w*)\s*\(/g)) {
          if (names.has(m[1]) && !hot.has(m[1])) {
            hot.add(m[1]);
            grew = true;
          }
        }
      }
    }
  }
  return hot;
}

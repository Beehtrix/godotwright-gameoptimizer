// Tools beyond the core loop, one module each. Every module exports `TOOLS`: an array of definitions in the same
// shape as the core tools in ../tools.mjs ({name, title, description, inputSchema, annotations, handler}), plus
// three optional fields for the command line:
//   cli:      { command: "status", positional: ["project"], summary: "one line for --help" }
//   text:     (result) => string        readable output without --json (default: the JSON)
//   exitCode: (result) => number        exit code of the command (default 0)
import { TOOLS as STATUS } from "./status.mjs";
import { TOOLS as HISTORY } from "./history.mjs";
import { TOOLS as REPORT } from "./report.mjs";
import { TOOLS as CHECK } from "./check.mjs";
import { TOOLS as UNUSED } from "./unused.mjs";

export const EXTRA_TOOLS = [...STATUS, ...HISTORY, ...REPORT, ...CHECK, ...UNUSED];

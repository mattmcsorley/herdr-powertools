// The target terminal, its context (the values of the variables), the expansion of a script and
// the filter of an action.
//
// The target terminal is the terminal that has the focus. While a dialog or a mod pane has the
// focus, it is the last terminal that had it in the same space (the runner keeps it in
// shared("quick-actions.target")), else a terminal of the shown tab.

import { exec, focused, panes, spaces, shared, home, window } from "herdr";
import { KEY } from "./store.js";

export const VARIABLES = [
  ["folder", "The folder of the terminal"],
  ["repo", "The root folder of its git repository (empty outside a repository)"],
  ["repo_name", "The name of that repository folder"],
  ["branch", "The git branch of the terminal"],
  ["space", "The name of the space"],
  ["tab", "The name of the tab"],
  ["terminal", "The address of the terminal (t7, wsl/t7)"],
  ["machine", "The machine of the space: local for this computer"],
  ["home", "The home folder of that machine"],
  ["date", "The date: YYYY-MM-DD"],
  ["time", "The time: HH:MM"],
];
const NAMES = new Set(VARIABLES.map((v) => v[0]));
const VAR_RE = /\{([a-z_]+)\}/g;

// PowerShell also takes ‘ ’ ‚ ‛ as single quotes: each one is doubled too, else a value could close the literal.
export const psq = (s) => `'${String(s ?? "").replace(/['‘’‚‛]/g, (c) => c + c)}'`;
export const shq = (s) => `'${String(s ?? "").replace(/'/g, `'\\''`)}'`;

/** The names of the known variables that a text uses. */
export const usedVars = (text) => new Set([...String(text ?? "").matchAll(VAR_RE)].map((m) => m[1]).filter((n) => NAMES.has(n)));

// {ask:Label} or {ask:Label=default}: the person gives the value before the run.
const ASK_RE = /\{ask:([^{}=\n]+?)(?:=([^{}\n]*))?\}/g;
// A {name} or an {ask:Label=default}, for expand().
const TOKEN_RE = /\{(?:([a-z_]+)|ask:([^{}=\n]+?)(?:=([^{}\n]*))?)\}/g;

/** The questions of a script: [{ label, def }], in the order of the text, each label once. */
export function asksOf(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text ?? "").matchAll(ASK_RE)) {
    const label = m[1].trim();
    if (!label || seen.has(label)) continue;
    seen.add(label);
    out.push({ label, def: m[2] ?? "" });
  }
  return out;
}

/**
 * The text with each known {name} and {ask:…} replaced by a variable of the script's language, and a
 * line that sets those variables added at the top. Other {…} stay as they are.
 * `answers` ({ label: value }) fill the {ask:…}; without answers (a preview), the default or <Label> shows.
 */
export function expand(text, values, shell, answers = null) {
  const src = String(text ?? "");
  const lang = shell === "ps" ? "ps" : shell === "python" || shell === "node" ? shell : "sh";
  const where = lang === "sh" || lang === "ps" ? quoteContexts(src, lang === "ps") : null;
  const defs = new Map();
  const asks = new Map();
  // What replaces a {…} never depends on its value, so no value can change how the script parses.
  const body = src.replace(TOKEN_RE, (m, name, label, def, at) => {
    let id, value;
    if (name !== undefined) {
      if (!NAMES.has(name)) return m;
      id = `QA_${name}`;
      value = values[name] ?? "";
    } else {
      const key = label.trim();
      if (!asks.has(key)) asks.set(key, `QA_ASK_${asks.size + 1}`);
      id = asks.get(key);
      value = answers ? answers[key] ?? def ?? "" : def ?? `<${key}>`;
    }
    const context = where?.get(at) ?? "bare";
    if (where && (context !== "bare" || where.uncertain) && (answers || name !== undefined) && !SAFE.test(String(value))) {
      throw new Error(`The value of ${m} can't go inside quotes safely. Put ${m} outside the quotes in the script.`);
    }
    if (!defs.has(id)) defs.set(id, { value: String(value), raw: false, quoted: false });
    defs.get(id)[context === "bare" ? "raw" : "quoted"] = true;
    return reference(lang, id, context);
  });
  if (!defs.size) return body;
  const nl = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(nl);
  lines.splice(leadingLines(lines, lang), 0, prelude(lang, defs));
  return lines.join(nl);
}

// Inert at any depth of re-parsing (sh -c "…", eval, ssh) in sh, zsh and PowerShell.
const SAFE = /^[\p{L}\p{N}\p{M} _.\/:@%+=,~-]*$/u;

function reference(lang, id, context) {
  if (lang === "python" || lang === "node") return id;
  if (lang === "ps") return context === "bare" ? `\${${id}}` : `\${${id}_Q}`;
  if (context === "bare") return `"\${${id}}"`;
  return context === "double" ? `\${${id}_Q}` : `'"\${${id}_Q}"'`;
}

function prelude(lang, defs) {
  const parts = [];
  for (const [id, { value, raw, quoted }] of defs) {
    if (lang === "python" || lang === "node") parts.push(`${id} = ${JSON.stringify(value)}`);
    else if (lang === "ps") {
      if (raw) parts.push(`$${id} = ${psq(value)}`);
      if (quoted) parts.push(`$${id}_Q = ${psq(psq(value))}`);
    } else {
      if (raw) parts.push(`${id}=${shq(value)}`);
      if (quoted) parts.push(`${id}_Q=${shq(shq(value))}`);
    }
  }
  return lang === "node" ? `const ${parts.join(", ")};` : parts.join("; ");
}

// Lines that must stay first: a shebang, comments, Python's __future__ imports, "use strict", PowerShell's using.
const LEADING = {
  sh: /^(#.*)?$/,
  python: /^(#.*|from\s+__future__\s+import\b.*)?$/,
  node: /^(\/\/.*|(["'])use strict\2;?)?$/,
  ps: /^(#.*|using\s.*)?$/i,
};

function leadingLines(lines, lang) {
  let i = lines[0]?.startsWith("#!") ? 1 : 0;
  for (let block = false; i < lines.length; i++) {
    const l = lines[i].trim();
    if (block || (lang === "ps" && l.startsWith("<#"))) {
      block = !l.includes("#>");
      continue;
    }
    if (!LEADING[lang].test(l)) break;
  }
  return i;
}

const PS_SINGLE = "'‘’‚‛";
const PS_DOUBLE = "\"“”„";

/**
 * Where each {…} of a sh or PowerShell text sits: Map(offset → "bare" | "double" | "single").
 * Best effort: a wrong answer only changes how the value looks, never what runs.
 */
export function quoteContexts(text, ps) {
  const tokens = new Map([...text.matchAll(TOKEN_RE)].map((m) => [m.index, m[0].length]));
  const out = new Map();
  const stack = [{ q: "bare", paren: 0, kind: "root" }];
  const docs = [];
  const escape = ps ? "`" : "\\";
  const single = (c) => (ps ? PS_SINGLE.includes(c) : c === "'");
  const double = (c) => (ps ? PS_DOUBLE.includes(c) : c === "\"");
  const wordStart = (i) => i === 0 || /[\s;&|()<>]/.test(text[i - 1]);
  const lineEnd = (i) => {
    const n = text.indexOf("\n", i);
    return n < 0 ? text.length : n;
  };
  const body = (from, closes, context) => {
    let i = from;
    while (i < text.length) {
      const end = lineEnd(i);
      if (closes(text.slice(i, end).replace(/\r$/, ""))) return end;
      for (const at of tokens.keys()) if (at >= i && at < end) out.set(at, context);
      i = end + 1;
    }
    out.uncertain = true;
    return text.length;
  };
  if (!ps && /(^|[\s;&|(])case\s/.test(text)) out.uncertain = true;
  let i = 0;
  while (i < text.length) {
    const top = stack[stack.length - 1];
    if (tokens.has(i)) {
      if (top.q === "ansi") out.uncertain = true;
      out.set(i, top.q === "ansi" ? "single" : top.q);
      i += tokens.get(i);
      continue;
    }
    const c = text[i];
    if (top.q === "ansi") {
      if (c === "\\") i++;
      else if (c === "'") top.q = "bare";
      i++;
      continue;
    }
    if (top.q === "single") {
      if (single(c)) top.q = "bare";
      i++;
      continue;
    }
    if (c === escape) {
      i += 2;
      continue;
    }
    if (!ps && c === "$" && text[i + 1] === "'" && top.q === "bare") {
      top.q = "ansi";
      i += 2;
      continue;
    }
    if (c === "$" && text[i + 1] === "(") {
      stack.push({ q: "bare", paren: 0, kind: "cmd" });
      i += 2;
      continue;
    }
    if (!ps && c === "`") {
      if (top.kind === "tick") stack.pop();
      else stack.push({ q: "bare", paren: 0, kind: "tick" });
      i++;
      continue;
    }
    if (top.q === "double") {
      if (double(c)) top.q = "bare";
      i++;
      continue;
    }
    if (ps && c === "@" && (single(text[i + 1]) || double(text[i + 1])) && /^[ \t]*\r?$/.test(text.slice(i + 2, lineEnd(i)))) {
      const dq = double(text[i + 1]);
      i = body(lineEnd(i) + 1, (l) => (dq ? double(l[0]) : single(l[0])) && l[1] === "@", dq ? "double" : "single");
      continue;
    }
    if (ps && c === "<" && text[i + 1] === "#") {
      const end = text.indexOf("#>", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (c === "#" && wordStart(i)) {
      i = lineEnd(i);
      continue;
    }
    if (!ps && c === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
      const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()]+))/.exec(text.slice(i));
      if (m) {
        docs.push({ word: m[2] ?? m[3] ?? m[4], dash: m[1] === "-" });
        i += m[0].length;
        continue;
      }
    }
    if (c === "\n" && docs.length) {
      let at = i + 1;
      for (const d of docs.splice(0)) at = body(at, (l) => (d.dash ? l.replace(/^\t+/, "") : l) === d.word, "double") + 1;
      i = at;
      continue;
    }
    if (single(c)) top.q = "single";
    else if (double(c)) top.q = "double";
    else if (c === "(") top.paren++;
    else if (c === ")") {
      if (top.paren > 0) top.paren--;
      else if (top.kind === "cmd") stack.pop();
      else out.uncertain = true;
    }
    i++;
  }
  if (stack.length !== 1 || stack[0].q !== "bare" || docs.length) out.uncertain = true;
  return out;
}

// A path with forward slashes and no slash at the end ("/" and "C:/" keep theirs).
function slash(path) {
  const p = String(path ?? "").trim().replace(/\\/g, "/");
  return p === "/" || /^[A-Za-z]:\/$/.test(p) ? p : p.replace(/\/+$/, "");
}
const baseName = (p) => slash(p).split("/").pop() ?? "";
const isWin = () => window()?.platform === "windows";

// An open dialog belongs to the tab, terminal, machine and checkout where it opened.
function targetFor(space, tab, terminal) {
  const sp = spaces().find((s) => s.id === space && s.tabs.some((t) => t.id === tab));
  const pane = panes().find((p) => p.tab === tab && p.terminal === terminal);
  if (!sp || !pane?.cwd || !terminal) return null;
  return { space, tab, terminal, machine: sp.machine ?? null, folder: pane.cwd, branch: pane.branch ?? null };
}

export function currentTarget() {
  const f = focused();
  if (!f?.tab) return null;
  if (f.terminal) return targetFor(f.space, f.tab, f.terminal);
  const kept = shared(KEY.target);
  const last = kept?.tab === f.tab && targetFor(f.space, f.tab, kept.terminal);
  if (last) return last;
  const p = panes().find((p) => p.tab === f.tab && p.terminal && p.cwd);
  return p ? targetFor(f.space, f.tab, p.terminal) : null;
}

export function checkTarget(t) {
  const now = t && targetFor(t.space, t.tab, t.terminal);
  if (!now || now.machine !== t.machine || now.folder !== t.folder || now.branch !== t.branch)
    throw new Error("The project terminal changed. Reopen Quick Actions in the checkout you want.");
}

// What the mod knows of other machines: { windows, home }.
const machineInfos = new Map();

/** The system of a machine (null: this computer): { windows, home }. */
export async function machineInfo(on) {
  if (!on) return { windows: isWin(), home: slash(home()) };
  if (machineInfos.has(on)) return machineInfos.get(on);
  let info = null;
  try {
    const r = await exec("sh", ["-c", 'uname -s; printf "%s\\n" "$HOME"'], { on, timeout: 15000 });
    const [uname, h] = r.stdout.split("\n").map((s) => s.trim());
    if (r.code === 0 && uname && !/^(MINGW|MSYS|CYGWIN)/i.test(uname)) info = { windows: false, home: slash(h) };
  } catch { /* not a Unix machine */ }
  if (!info) {
    try {
      const r = await exec("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$HOME"], { on, timeout: 15000 });
      if (r.code === 0 && r.stdout.trim()) info = { windows: true, home: slash(r.stdout.trim()) };
    } catch { /* no PowerShell */ }
  }
  info ??= { windows: false, home: "~" };
  machineInfos.set(on, info);
  return info;
}

/** The repository root of a folder, or "". */
async function repoRoot(folder, machine) {
  if (!folder) return "";
  try {
    const r = await exec("git", ["-C", folder, "rev-parse", "--show-toplevel"], { on: machine ?? undefined, timeout: 8000 });
    return r.code === 0 ? slash(r.stdout.trim()) : "";
  } catch {
    return "";
  }
}

/** The branch of a folder, or "". */
async function branchOf(folder, machine) {
  if (!folder) return "";
  try {
    const r = await exec("git", ["-C", folder, "branch", "--show-current"], { on: machine ?? undefined, timeout: 8000 });
    return r.code === 0 ? r.stdout.trim() : "";
  } catch {
    return "";
  }
}

const pad = (n) => String(n).padStart(2, "0");

/**
 * The context of a target: where it is, if its terminal is busy, its shell and the values of the
 * variables in `need` (a Set of names; the git values run git only when needed).
 * { target, machine, windows, folder, busy, busyWith, shell, values }.
 * `probe: false` skips the check for a running command on Windows (the bar filter does not need it).
 */
export async function context(target, need = new Set(VARIABLES.map((v) => v[0]))) {
  const sp = spaces().find((s) => s.id === target.space) ?? null;
  const tab = sp?.tabs?.find((x) => x.id === target.tab) ?? null;
  checkTarget(target);
  const machine = target.machine;
  const info = await machineInfo(machine);
  const folder = target.folder;
  const shell = info.windows ? "ps" : "sh";
  const native = (p) => (info.windows ? p.replace(/\//g, "\\") : p);
  const now = new Date();
  const values = {
    folder: native(folder),
    space: sp?.name ?? "",
    tab: tab?.name ?? "",
    terminal: target.terminal ?? "",
    machine: machine ?? "local",
    home: native(info.home),
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    repo: "",
    repo_name: "",
    branch: target.branch ?? "",
  };
  if (need.has("repo") || need.has("repo_name")) {
    const root = await repoRoot(folder, machine);
    values.repo = native(root);
    values.repo_name = baseName(root);
  }
  if (need.has("branch") && !values.branch) values.branch = await branchOf(folder, machine);
  return { target, machine, windows: info.windows, folder, shell, values };
}

// Finds Git Bash and Python on a Windows machine. The `bash` of the PATH can be the one of WSL
// (System32), which cannot read a Windows path, and `python` can be the Microsoft Store link (WindowsApps).
const TOOLS_PS = String.raw`$ErrorActionPreference = 'SilentlyContinue'
$c = @()
$b = Get-Command bash | Select-Object -First 1
if ($b -and $b.Source -notmatch '\\(System32|WindowsApps)\\') { $c += $b.Source }
$g = Get-Command git | Select-Object -First 1
if ($g) {
  $d = Split-Path $g.Source
  $c += (Join-Path $d '..\bin\bash.exe'), (Join-Path $d '..\..\bin\bash.exe'), (Join-Path $d '..\apps\git\current\bin\bash.exe')
}
$c += (Join-Path $env:ProgramFiles 'Git\bin\bash.exe'), (Join-Path $HOME 'scoop\apps\git\current\bin\bash.exe')
$bash = ''
foreach ($p in $c) { if ($p -and (Test-Path -LiteralPath $p)) { $bash = (Resolve-Path -LiteralPath $p).Path; break } }
$py = Get-Command python | Where-Object { $_.Source -notmatch '\\WindowsApps\\' } | Select-Object -First 1
$python = if ($py) { $py.Source } elseif (Get-Command py) { 'py' } else { '' }
"bash=$bash"
"python=$python"`;

const toolCache = new Map();

/** Git Bash and Python of a Windows machine (null: this computer): { bash, python } (a path, "py", or null). */
export async function windowsTools(machine) {
  const key = machine ?? "";
  if (toolCache.has(key)) return toolCache.get(key);
  let out = { bash: null, python: null };
  for (const ps of ["pwsh", "powershell"]) {
    try {
      const r = await exec(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", TOOLS_PS], { on: machine ?? undefined, timeout: 20000 });
      if (r.code !== 0) continue;
      const get = (k) => (new RegExp(`^${k}=(.*)$`, "m").exec(r.stdout)?.[1] ?? "").trim() || null;
      out = { bash: get("bash"), python: get("python") };
      break;
    } catch { /* try the next PowerShell */ }
  }
  // Keep only a full answer: a machine that was off is asked again next time.
  if (out.bash || out.python) toolCache.set(key, out);
  return out;
}

// ---- the filter -----------------------------------------------------------------------------

/** The parts of a filter text. */
export const filterParts = (text) => String(text ?? "").split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);

/** A part with a slash, a backslash or a drive is a folder; else it is a repository name. */
const isFolderPart = (p) => /[\\/]|^[A-Za-z]:|^~/.test(p);

/** True when the filter needs the repository name. */
export const filterNeedsRepo = (text) => filterParts(text).some((p) => !isFolderPart(p));

const globRe = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*").replace(/\?/g, "[^/]")}$`, "i");

/**
 * True when the action can run in this context. A folder part matches the folder and every folder
 * inside it (`*` and `**` work too); a name part matches the name of the repository (`*` works).
 */
export function filterMatches(text, ctx) {
  const parts = filterParts(text);
  if (!parts.length) return true;
  const folder = slash(ctx.folder).toLowerCase();
  const homeDir = slash(ctx.values?.home ?? "").toLowerCase();
  for (const raw of parts) {
    if (isFolderPart(raw)) {
      let p = slash(raw).toLowerCase();
      if (p === "~" || p.startsWith("~/")) p = homeDir + p.slice(1);
      if (p.includes("*") || p.includes("?")) {
        const re = globRe(p);
        // The folder or one of its parents matches.
        let f = folder;
        for (;;) {
          if (re.test(f)) return true;
          const i = f.lastIndexOf("/");
          if (i <= 0) break;
          f = f.slice(0, i);
        }
      } else if (folder === p || folder.startsWith(p.endsWith("/") ? p : `${p}/`)) return true;
    } else {
      const name = String(ctx.values?.repo_name ?? "").toLowerCase();
      if (name && globRe(raw.toLowerCase()).test(name)) return true;
    }
  }
  return false;
}

// Shared with git-panel, git-diff and file-explorer: repository config can name commands that status and diff run.
import { exec } from "herdr";

const KEEP = 30000;
const known = new Map();
const OWN = new Set(["local", "worktree"]);

export function filterOverrides(listing) {
  const fields = String(listing ?? "").split("\0");
  const trusted = new Set(), own = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const entry = fields[i + 1], cut = entry.indexOf("\n");
    const key = cut < 0 ? entry : entry.slice(0, cut), value = cut < 0 ? null : entry.slice(cut + 1);
    const m = /^filter\.(.+)\.(clean|process)$/.exec(key);
    if (!m) continue;
    if (OWN.has(fields[i])) own.push([m[1], key, value]);
    else trusted.add(`${key}\n${value}`);
  }
  const args = [], drivers = new Set();
  for (const [name, key, value] of own) {
    if (trusted.has(`${key}\n${value}`)) continue;
    // `-c` splits at the first "=": such a name can't be overridden.
    if (/[=\n]/.test(name)) throw new Error(`Refusing to read this repository: its config names the filter "${name}"`);
    args.push("-c", `${key}=`);
    drivers.add(name);
  }
  for (const name of drivers) args.push("-c", `filter.${name}.required=false`);
  return args;
}

export async function noRepoFilters(root, on) {
  const at = JSON.stringify([on ?? null, root]), now = Date.now();
  const hit = known.get(at);
  if (hit && now < hit.until) return hit.args;
  const r = await exec("git", ["config", "--includes", "--show-scope", "--null", "--get-regexp", "^filter\\."], { cwd: root, on, timeout: 10000 });
  if (r.code !== 0 && r.code !== 1) throw new Error(r.stderr.trim() || "Could not read the repository's Git config");
  const args = ["-c", "log.showSignature=false", ...(r.code === 0 ? filterOverrides(r.stdout) : [])];
  for (const [key, entry] of known) if (entry.until <= now) known.delete(key);
  known.set(at, { args, until: now + KEEP });
  return args;
}

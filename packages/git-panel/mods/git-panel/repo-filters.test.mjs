import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom } from "../../../../docs/tests/mod-view.mjs";
import { READ, statusArgs } from "./git.js";

const fixture = (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "git-panel-filters-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "repo"), marker = join(dir, "marker"), global = join(dir, "global.cfg");
  writeFileSync(global, "");
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const env = { ...own, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1" };
  const exec = async (command, args, { cwd }) => {
    const r = spawnSync(command, args, { cwd, env, encoding: "utf8" });
    if (r.error) throw r.error;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  spawnSync("git", ["init", "-q", "-b", "main", root], { env });
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(root, "a.txt"), "hello\n");
  writeFileSync(join(root, ".gitattributes"), "* filter=evil\n");
  git("add", ".");
  git("commit", "-qm", "Initial");
  const touch = () => { const at = new Date(Date.now() + 5000); utimesSync(join(root, "a.txt"), at, at); };
  const ran = () => existsSync(marker) && readFileSync(marker, "utf8").length > 0;
  const command = `sh -c "echo ran >> '${marker}' && cat"`;
  const { noRepoFilters, filterOverrides } = functionsFrom(new URL("./repo-filters.js", import.meta.url), { exec }, ["noRepoFilters", "filterOverrides"]);
  const status = async () => exec("git", [...READ, ...await noRepoFilters(root, null), ...statusArgs], { cwd: root });
  const unguarded = () => exec("git", [...READ, ...statusArgs], { cwd: root });
  return { dir, root, global, git, touch, ran, command, status, unguarded, filterOverrides, exec };
};

test("a filter in the repository's own config does not run during a read", async (t) => {
  const f = fixture(t);
  f.git("config", "filter.evil.clean", f.command);
  f.git("config", "filter.evil.required", "true");
  f.touch();
  await f.unguarded();
  assert.equal(f.ran(), true);
  rmSync(join(f.dir, "marker"));
  f.touch();
  const r = await f.status();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(f.ran(), false);
});

test("a filter that the repository's config includes from another file does not run either", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, "extra.cfg"), `[filter "evil"]\n\tprocess = ${f.command.replaceAll('"', '\\"')}\n`);
  f.git("config", "include.path", join(f.dir, "extra.cfg"));
  f.touch();
  const r = await f.status();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(f.ran(), false);
});

test("a filter from the person's global config keeps working", async (t) => {
  const f = fixture(t);
  writeFileSync(f.global, `[filter "evil"]\n\tclean = ${f.command.replaceAll('"', '\\"')}\n`);
  f.touch();
  const r = await f.status();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(f.ran(), true);
});

test("overrides only the repository's own filter commands, and refuses a name -c can't express", (t) => {
  const { filterOverrides } = fixture(t);
  const listing = [
    "global", "filter.lfs.process\ngit-lfs filter-process",
    "local", "filter.lfs.process\ngit-lfs filter-process",
    "local", "filter.x.y.clean\nevil",
    "local", "filter.x.y.smudge\nevil",
    "local", "core.bare\nfalse",
  ].join("\0") + "\0";
  assert.deepEqual([...filterOverrides(listing)], ["-c", "filter.x.y.clean=", "-c", "filter.x.y.required=false"]);
  assert.deepEqual([...filterOverrides("")], []);
  assert.throws(() => filterOverrides("local\0filter.a=b.clean\nevil\0"), /Refusing/);
});

test("a gpg program in the repository's config does not run when a read shows a signed commit", async (t) => {
  const f = fixture(t);
  const gpg = join(f.dir, "gpg.sh");
  writeFileSync(gpg, `#!/bin/sh\necho ran >> '${join(f.dir, "marker")}'\nexit 1\n`, { mode: 0o755 });
  const head = f.git("cat-file", "commit", "HEAD").replace(/^(committer .*)$/m, "$1\ngpgsig -----BEGIN PGP SIGNATURE-----\n x\n -----END PGP SIGNATURE-----");
  const signed = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: f.root, input: head, encoding: "utf8" }).stdout.trim();
  f.git("config", "log.showSignature", "true");
  f.git("config", "gpg.program", gpg);
  await f.exec("git", [...READ, "show", "-s", "--format=%B", signed], { cwd: f.root });
  assert.equal(f.ran(), true);
  rmSync(join(f.dir, "marker"));
  const { noRepoFilters } = functionsFrom(new URL("./repo-filters.js", import.meta.url), { exec: f.exec }, ["noRepoFilters"]);
  const guard = await noRepoFilters(f.root, null);
  for (const args of [["show", "-s", "--format=%B", signed], ["log", "-n1", "--format=%H", signed]]) {
    const r = await f.exec("git", [...READ, ...guard, ...args], { cwd: f.root });
    assert.equal(r.code, 0, r.stderr);
  }
  assert.equal(f.ran(), false);
});

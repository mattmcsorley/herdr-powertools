import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionsFrom } from "../../../../docs/tests/mod-view.mjs";

const { expand, quoteContexts } = functionsFrom(new URL("./vars.js", import.meta.url), { KEY: {} }, ["expand", "quoteContexts"]);

const HOSTILE = [
  "x$(touch PWNED)",
  "x`touch PWNED`",
  "a';touch PWNED;'",
  "\"; touch PWNED; \"",
  "x'$(touch PWNED)'",
  "$HOME",
  "a\\",
  "'",
  "\"",
  "My Folder (old)",
  "ü 漢字 ‘’“”",
  "a\nb",
  "{ask:Label}",
];
const PLAIN = ["main", "feature/x-1.2", "My Folder", "a@b:c%d+e=f,g~h", "ü漢字"];
const SAFE_VALUE = /^[\p{L}\p{N}\p{M} _.\/:@%+=,~-]*$/u;
const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const has = (cmd, code = "exit 0") => spawnSync(cmd, ["-c", code]).status === 0;
const SHELLS = ["sh", "bash", "zsh", "dash"].filter((s) => has(s));

function run(program, args, text, ext) {
  const dir = mkdtempSync(join(tmpdir(), "qa-vars-"));
  try {
    const file = join(dir, `run.${ext}`);
    writeFileSync(file, text);
    const r = spawnSync(program, [...args, file], { cwd: dir, encoding: "utf8" });
    return { out: r.stdout, err: r.stderr, code: r.status, pwned: existsSync(join(dir, "PWNED")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SH_CASES = [
  ["bare", "printf '%s\\n' {branch}", (v) => `${v}\n`],
  ["double quotes", "printf '%s\\n' \"on {branch}\"", (v) => `on ${shq(v)}\n`],
  ["single quotes", "printf '%s\\n' 'on {branch}'", (v) => `on ${shq(v)}\n`],
  ["heredoc", "cat <<EOF\non {branch}\nEOF", (v) => `on ${shq(v)}\n`],
  ["quoted heredoc", "cat <<'EOF'\non {branch}\nEOF", () => "on ${QA_branch_Q}\n"],
  ["sh -c in double quotes", "sh -c \"printf '%s\\n' {branch}\"", (v) => `${v}\n`],
  ["eval", "eval \"printf '%s\\n' {branch}\"", (v) => `${v}\n`],
  ["$() in double quotes", "printf '%s\\n' \"$(printf '%s' {branch})\"", (v) => `${v.replace(/\n+$/, "")}\n`],
  ["backticks", "x=`printf '%s' {branch}`; printf '%s\\n' \"$x\"", (v) => `${v.replace(/\n+$/, "")}\n`],
  ["after a comment with a quote", "# don't\nprintf '%s\\n' {branch}", (v) => `${v}\n`],
  ["shebang and set -eu", "#!/bin/sh\nset -eu\nprintf '%s\\n' {branch}", (v) => `${v}\n`],
];

for (const shell of SHELLS) {
  for (const [name, template, want] of SH_CASES) {
    test(`${shell}: ${name} runs no value and keeps its text`, () => {
      const lang = shell === "bash" || shell === "zsh" ? shell : "sh";
      for (const v of [...HOSTILE, ...PLAIN]) {
        let text;
        try {
          text = expand(template, { branch: v }, lang, {});
        } catch (e) {
          assert.match(String(e.message), /can't go inside quotes safely/);
          assert.ok(!SAFE_VALUE.test(v), `${JSON.stringify(v)} was refused`);
          continue;
        }
        const r = run(shell, [], text, "sh");
        assert.equal(r.pwned, false, `${JSON.stringify(v)} ran`);
        assert.equal(r.code, 0, r.err);
        assert.equal(r.out, want(v), `value ${JSON.stringify(v)}`);
      }
    });
  }
}

test("python: a value is a variable, in code or in a string", { skip: !has("python3", "pass") }, () => {
  const template = "#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\nfrom __future__ import annotations\nprint({branch})\nprint(\"on {branch}\")\nprint('on {branch}')\nprint(f\"on { {branch} }\")\nprint(f'{ {ask:Name} }')";
  for (const v of HOSTILE) {
    const r = run("python3", [], expand(template, { branch: v }, "python", { Name: v }), "py");
    assert.equal(r.pwned, false);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `${v}\non QA_branch\non QA_branch\non ${v}\n${v}\n`);
  }
});

test("node: a value is a variable, and \"use strict\" stays first", () => {
  const template = "\"use strict\";\nconsole.log({branch});\nconsole.log(\"on {branch}\");\nconsole.log(`on ${ {branch} }`);\nconsole.log((function () { return this; })() === undefined);";
  for (const v of HOSTILE) {
    const r = run(process.execPath, [], expand(template, { branch: v }, "node", {}), "js");
    assert.equal(r.pwned, false);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, `${v}\non QA_branch\non ${v}\ntrue\n`);
  }
});

test("pwsh: a value runs nowhere", { skip: !has("pwsh") }, () => {
  const ps = (s) => `'${s.replace(/['‘’‚‛]/g, (c) => c + c)}'`;
  const template = "Write-Output {branch}\nWrite-Output \"on {branch}\"\nWrite-Output 'on {branch}'";
  for (const v of HOSTILE.filter((x) => !x.includes("\n"))) {
    const r = run("pwsh", ["-NoProfile", "-File"], expand(template, { branch: v.replaceAll("touch", "New-Item") }, "ps", {}), "ps1");
    assert.equal(r.pwned, false);
    assert.equal(r.code, 0, r.err);
    const w = v.replaceAll("touch", "New-Item");
    assert.equal(r.out, `${w}\non ${ps(w)}\non \${QA_branch_Q}\n`);
  }
});

test("the script text does not depend on the values", () => {
  const templates = [
    ...SH_CASES.map((c) => [c[1], "sh"]),
    ["Write-Output {branch} \"{folder}\" '{branch}'\n$x = @\"\n{folder}\n\"@", "ps"],
    ["print({branch}, \"{folder}\")", "python"],
    ["console.log({branch}, `${ {folder} }`)", "node"],
  ];
  for (const [template, shell] of templates) {
    const plain = expand(template, { branch: "main", folder: "/p" }, shell, {}).split("\n");
    for (const v of [...HOSTILE, ...PLAIN].filter((x) => !x.includes("\n") && x !== "main")) {
      let hostile;
      try {
        hostile = expand(template, { branch: v, folder: v }, shell, {}).split("\n");
      } catch {
        assert.ok(!SAFE_VALUE.test(v));
        continue;
      }
      assert.equal(hostile.length, plain.length);
      assert.equal(hostile.filter((line, i) => line !== plain[i]).length, 1, template);
    }
  }
});

test("a script without variables is unchanged, and the preview shows the defaults", () => {
  assert.equal(expand("echo {x} ${HOME}", {}, "sh"), "echo {x} ${HOME}");
  assert.equal(expand("git switch {ask:Branch=main}", {}, "sh"), "QA_ASK_1='main'\ngit switch \"${QA_ASK_1}\"");
  assert.equal(expand("git switch {ask:Branch}", {}, "sh"), "QA_ASK_1='<Branch>'\ngit switch \"${QA_ASK_1}\"");
  assert.equal(expand("git switch {ask:Branch}", {}, "sh", { Branch: "dev" }), "QA_ASK_1='dev'\ngit switch \"${QA_ASK_1}\"");
});

test("the prelude goes after a shebang, comments, using and __future__", () => {
  assert.equal(expand("#!/bin/bash\n# c\necho {date}", { date: "d" }, "bash").split("\n")[2], "QA_date='d'");
  assert.equal(expand("using namespace System\n<# help\n#>\nWrite-Output {date}", { date: "d" }, "ps").split("\n")[3], "$QA_date = 'd'");
  assert.equal(expand("a\r\nprint({date})", { date: "d" }, "python"), "QA_date = \"d\"\r\na\r\nprint(QA_date)");
});

test("PowerShell quotes, here-strings and comments", () => {
  assert.deepEqual([...quoteContexts("# it's {date}\n{date}", true).values()], ["bare"]);
  assert.deepEqual([...quoteContexts("a {date} \"{date}\" '{date}' “{date}” ‘{date}’ <# \" #> {date}", true).values()], ["bare", "double", "single", "double", "single", "bare"]);
  assert.deepEqual([...quoteContexts("@\"\n{date}\n\"@\n@'\n{date}\n'@\n{date}", true).values()], ["double", "single", "bare"]);
});

test("a script the quote reader is unsure of takes only plain values", () => {
  for (const template of ["echo $'it\\'s' \"{branch}\"", "echo $'{branch}'", "case x in x) echo {branch};; esac", "echo \"{branch}", "echo $(echo {branch}"]) {
    assert.throws(() => expand(template, { branch: "x$(touch PWNED)" }, "sh", {}), /inside quotes safely/, template);
    assert.doesNotThrow(() => expand(template, { branch: "main" }, "sh", {}), template);
  }
});

test("a value outside quotes may hold anything", () => {
  assert.doesNotThrow(() => expand("git switch {branch}", { branch: "x$(touch PWNED)" }, "sh", {}));
});

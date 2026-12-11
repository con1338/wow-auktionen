// Wächter für die Dateinamen im Repo: Alles muss sich auch unter Windows auschecken lassen. Git for Windows bricht
// sonst ab („invalid path“), so geschehen mit tests/fixtures/marketdata-bad/nul.lua.
// Geprüft wird jeder Pfad aus `git ls-files` (ohne git: ein Durchlauf ohne .git und node_modules).
//   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Reservierte Gerätenamen unter Windows (auch conin$, conout$ und com¹–³, lpt¹–³), auch mit Endung (nul.lua) und in
// jeder Schreibweise. Maßgeblich ist der Teil vor dem ersten Punkt, ohne Leerzeichen am Ende.
const RESERVED = new Set(["con", "prn", "aux", "nul", "conin$", "conout$", ...[..."0123456789¹²³"].flatMap((n) => [`com${n}`, `lpt${n}`])]);

// Die Probleme eines Pfads (mit / getrennt) unter Windows, leer, wenn er passt.
export function windowsProblems(path) {
  const out = [];
  for (const part of path.split("/")) {
    const stem = part.split(".")[0].replace(/ +$/, "").toLowerCase();
    if (RESERVED.has(stem)) out.push(`${path}: „${part}“ ist unter Windows ein reservierter Name (${stem})`);
    // eslint-disable-next-line no-control-regex
    if (/[<>:"|?*\\\x00-\x1f]/.test(part)) out.push(`${path}: „${part}“ enthält ein unter Windows verbotenes Zeichen`);
    if (/[. ]$/.test(part)) out.push(`${path}: „${part}“ endet mit Punkt oder Leerzeichen`);
  }
  return out;
}

// Alle Probleme einer Liste von Pfaden, auch Paare, die sich nur in Groß-/Kleinschreibung unterscheiden.
export function checkPaths(paths) {
  const out = paths.flatMap(windowsProblems);
  const seen = new Map();
  // Jeder Ordner und jede Datei: auch zwei Ordner wie Docs/ und docs/ stoßen zusammen.
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const key = prefix.toLowerCase();
      const other = seen.get(key);
      if (other === undefined) seen.set(key, prefix);
      else if (other !== prefix) out.push(`${prefix}: unterscheidet sich von ${other} nur in Groß-/Kleinschreibung`);
    }
  }
  return [...new Set(out)];
}

function repoFiles() {
  const git = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
  if (!git.error && git.status === 0) return git.stdout.split("\0").filter(Boolean);
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(relative(ROOT, full).split(sep).join("/"));
    }
  };
  walk(ROOT);
  return files;
}

test("repo: every path can be checked out on Windows", () => {
  const files = repoFiles();
  assert.ok(files.length > 50, `only ${files.length} files found`);
  assert.deepEqual(checkPaths(files), []);
});

test("repo: the check catches reserved names, forbidden characters, trailing dots and case clashes", () => {
  // Gegenprobe mit dem Namen, der Git for Windows scheitern ließ.
  assert.match(checkPaths(["tests/fixtures/marketdata-bad/nul.lua"]).join("\n"), /tests\/fixtures\/marketdata-bad\/nul\.lua: .*reservierter Name/);
  for (const bad of ["CON", "a/prn.txt", "Aux.tar.gz", "x/COM1.lua", "lpt9", "com0.md", "nul .lua", "a/b<c", "a:b", 'a"b', "a|b", "a?b", "a*b",
    "a\\b", "a\tb", "a\x01b", "dir./x", "x/datei ", "datei.", "conout$.log", "CONIN$", "com¹.txt", "x/LPT³"]) {
    assert.notDeepEqual(checkPaths([bad]), [], bad);
  }
  for (const ok of ["zero-byte.lua", "nullwert.lua", "console.md", "auxiliary/x", "com10.lua", "lpt.md", "a.b.c", "tests/fixtures/x.lua"]) {
    assert.deepEqual(checkPaths([ok]), [], ok);
  }
  assert.match(checkPaths(["README.md", "readme.md"]).join("\n"), /readme\.md: .*Groß-\/Kleinschreibung/);
  assert.match(checkPaths(["Docs/a.md", "docs/b.md"]).join("\n"), /docs: .*Groß-\/Kleinschreibung/);
  assert.deepEqual(checkPaths(["docs/a.md", "docs/b.md"]), []);
});

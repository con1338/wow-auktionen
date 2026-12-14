#!/usr/bin/env node
// Holt den Leistenplaner (privates Repo con1338/World-of-Warcraft) mit einem Deploy-Key, prüft und baut ihn
// (node tools/bauen.mjs im Planer-Repo) und schaltet /planer/ auf die neue Version um. Läuft alle 2 Minuten
// (deploy/wow-auktionen-planer.timer) als eigener Benutzer „planer“, nicht als der Server: Code aus dem Planer-Repo
// kommt so weder an die Secrets des Servers noch an seine Datenbank. Ohne neuen Commit auf main tut es nichts. Keine
// Abhängigkeiten.
//
// Umgebung (siehe docs/eigener-server.md, B8):
//   PLANER_ROOT    Arbeitsordner, Standard /var/lib/wow-planer. Darin:
//                    repo/                der Checkout des Planer-Repos
//                    versionen/<commit>/  je gebauter Stand (dist/ des Planers); es bleiben der aktuelle und der davor
//                    aktuell              Verweis auf die Version, die der Server zeigt (PLANER_DIR des Servers)
//                    fehlgeschlagen       der Commit, dessen Prüfung oder Build zuletzt scheiterte
//                    deploy-key           der Deploy-Key (nur lesen), known_hosts der Schlüssel von GitHub
//   PLANER_REPO    Standard git@github.com:con1338/World-of-Warcraft.git
//   PLANER_BRANCH  Standard main
//   PLANER_KEY     Standard <PLANER_ROOT>/deploy-key; fehlt die Datei, nimmt git seine Vorgaben
//
// Findet die Prüfung des Planers einen Fehler, bleibt die alte Version online (wie früher bei Cloudflare). Denselben
// Commit baut das Skript dann nicht noch einmal, erst den nächsten (oder nach dem Löschen von „fehlgeschlagen“). Ende
// mit 1, solange er durchgefallen ist. Wird der Build abgebrochen (Signal, z. B. zu wenig Speicher, oder Zeitlimit),
// zählt das nicht als durchgefallen: Der nächste Lauf versucht es wieder. Ist der Checkout kaputt (etwa eine
// liegengebliebene Sperrdatei von git nach einem Neustart), klont das Skript ihn neu; er ist nur ein Zwischenspeicher.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function planerSettings(env = process.env) {
  const root = resolve(env.PLANER_ROOT || "/var/lib/wow-planer");
  return {
    root,
    repo: env.PLANER_REPO || "git@github.com:con1338/World-of-Warcraft.git",
    branch: env.PLANER_BRANCH || "main",
    key: env.PLANER_KEY || join(root, "deploy-key"),
  };
}

// Ein Befehl ohne Shell. Wirft, wenn er nicht startet, das Zeitlimit reißt oder durch ein Signal endet; sonst
// { ok, out } mit seiner Ausgabe.
function run(cmd, args, { cwd, env, timeout = 120_000 }) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 });
  const out = `${r.stdout || ""}${r.stderr || ""}`.trim();
  if (r.error) throw new Error(`${cmd} ${args[0]}: ${r.error.message}`);
  if (r.signal) throw new Error(`${cmd} ${args[0]}: abgebrochen (${r.signal})${out ? "\n" + out : ""}`);
  return { ok: r.status === 0, out };
}
// Für GIT_SSH_COMMAND, das git über die Shell startet.
const shellQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
function must(result, what) {
  if (!result.ok) throw new Error(`${what} ist gescheitert:\n${result.out}`);
  return result.out;
}

// Der Commit, auf den „aktuell“ zeigt, oder null.
export function liveCommit(root) {
  try { return basename(readlinkSync(join(root, "aktuell"))); } catch { return null; }
}

// Ein Durchlauf. Ergebnis: { status: "aktuell" | "neu" | "fehlgeschlagen", commit, vorher?, ausgabe?, wiederholt? }
export function update({ root, repo, branch, key }, log = console.log) {
  const versionen = join(root, "versionen"), checkout = join(root, "repo"), failedFile = join(root, "fehlgeschlagen");
  mkdirSync(versionen, { recursive: true });
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (existsSync(key)) {
    // Nur dieser Schlüssel, nie eine Rückfrage; GitHubs Schlüssel merkt sich ssh beim ersten Mal in known_hosts.
    env.GIT_SSH_COMMAND = ["ssh", "-i", shellQuote(key), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20",
      "-o", "StrictHostKeyChecking=accept-new", "-o", shellQuote("UserKnownHostsFile=" + join(root, "known_hosts"))].join(" ");
  }
  const git = (args, cwd = checkout) => run("git", args, { cwd, env });
  const clone = () => {
    rmSync(checkout, { recursive: true, force: true });
    must(git(["clone", "--quiet", "--no-checkout", "--single-branch", "--branch", branch, repo, checkout], root), "git clone");
  };
  const fetch = () => {
    // Eine geänderte Adresse (PLANER_REPO, z. B. SSH über Port 443) gilt auch für einen schon geklonten Checkout.
    must(git(["remote", "set-url", "origin", repo]), "git remote set-url");
    must(git(["fetch", "--quiet", "--prune", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]), "git fetch");
    return must(git(["rev-parse", `refs/remotes/origin/${branch}`]), "git rev-parse").trim();
  };
  const checkoutCommit = (commit) => {
    must(git(["checkout", "--quiet", "--force", "--detach", commit]), "git checkout");
    must(git(["clean", "-qfdx"]), "git clean");
  };
  // Scheitert git im vorhandenen Checkout, einmal frisch klonen und dasselbe noch einmal.
  const withFreshClone = (step) => {
    try {
      return step();
    } catch (err) {
      log(`${err.message.split("\n")[0]}; klone den Checkout neu.`);
      clone();
      return step();
    }
  };

  if (!existsSync(join(checkout, ".git"))) clone();
  const commit = withFreshClone(fetch);
  const live = liveCommit(root);
  if (live === commit && existsSync(join(versionen, commit))) return { status: "aktuell", commit };

  let failed = null;
  try { failed = readFileSync(failedFile, "utf8").trim(); } catch { /* keiner */ }
  if (failed === commit) return { status: "fehlgeschlagen", commit, vorher: live, wiederholt: true };

  withFreshClone(() => checkoutCommit(commit));
  log(`Baue den Planer, Commit ${commit.slice(0, 7)} …`);
  const build = run(process.execPath, ["tools/bauen.mjs"], { cwd: checkout, env: process.env, timeout: 600_000 });
  if (!build.ok || !existsSync(join(checkout, "dist", "index.html"))) {
    writeFileSync(failedFile, commit + "\n");
    return { status: "fehlgeschlagen", commit, vorher: live, ausgabe: build.out };
  }

  // Neue Version daneben kopieren, dann den Verweis umschalten: Umbenennen ersetzt ihn auf einen Schlag.
  const target = join(versionen, commit);
  rmSync(target + ".neu", { recursive: true, force: true });
  cpSync(join(checkout, "dist"), target + ".neu", { recursive: true });
  rmSync(target, { recursive: true, force: true });
  renameSync(target + ".neu", target);
  const link = join(root, "aktuell");
  rmSync(link + ".neu", { force: true });
  symlinkSync(join("versionen", commit), link + ".neu");
  renameSync(link + ".neu", link);
  rmSync(failedFile, { force: true });
  for (const name of readdirSync(versionen)) {
    if (name !== commit && name !== live) rmSync(join(versionen, name), { recursive: true, force: true });
  }
  return { status: "neu", commit, vorher: live, ausgabe: build.out };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const short = (c) => (c ? c.slice(0, 7) : "keine");
  try {
    const r = update(planerSettings());
    if (r.status === "aktuell") {
      console.log(`Planer aktuell (Commit ${short(r.commit)}).`);
    } else if (r.status === "neu") {
      console.log(r.ausgabe.split("\n").slice(-1)[0]);
      console.log(`Planer umgeschaltet: Commit ${short(r.commit)} (vorher ${short(r.vorher)}).`);
    } else {
      if (r.ausgabe) console.error(r.ausgabe);
      console.error(r.wiederholt
        ? `Commit ${short(r.commit)} ist schon einmal durchgefallen und wird nicht noch einmal gebaut. Online bleibt ${short(r.vorher)}, bis ein neuer Commit auf main kommt.`
        : `Prüfung oder Build von Commit ${short(r.commit)} fehlgeschlagen (Ausgabe oben). Online bleibt ${short(r.vorher)}.`);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

// Gegenstandsnamen (de_DE) und Qualität von Blizzards Game-Data-API, für IDs, die auf der Seite noch keinen
// Namen haben. Benutzt von scripts/blizzard-abruf.mjs (stündlich nach dem Scan, begrenzt, und --nur-namen für
// die erste volle Befüllung). Siehe docs/blizzard-api.md, Abschnitt „Namen“.
//
// Quellen, in dieser Reihenfolge: static-forever-eu, sonst static-classic1x-eu (dort stehen viele Gegenstände,
// die forever mit 404 beantwortet). Für viele IDs die Such-API (/data/wow/search/item, 1000 Gegenstände je
// Anfrage, nach ID sortiert), für wenige der Einzelabruf (/data/wow/item/{id}).
// Was in keiner Quelle steht, merkt sich ein Negativ-Cache (Datei) und fragt erst nach 7 Tagen wieder.

import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

export const NAMESPACES = ["static-forever", "static-classic1x"];
export const QUALITY = { POOR: 0, COMMON: 1, UNCOMMON: 2, RARE: 3, EPIC: 4, LEGENDARY: 5, ARTIFACT: 6, HEIRLOOM: 7, WOW_TOKEN: 8 };
export const RETRY_MISSING_DAYS = 7;
// Wartezeiten und Zeitlimit je Anfrage; Tests setzen sleep auf eine Funktion, die nur mitschreibt.
export const timing = { backoffMs: 1000, timeoutMs: 30_000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
// So viele Namen je POST an den Server.
export const POST_CHUNK = 20_000;
export const MAX_RETRY_AFTER_S = 30;

const sleep = (ms) => timing.sleep(ms);

// Name auf Deutsch: der Einzelabruf mit locale liefert einen String, die Such-API immer alle Sprachen.
export function germanName(name) {
  if (typeof name === "string") return name || null;
  if (name && typeof name === "object") return name.de_DE || name.en_GB || name.en_US || null;
  return null;
}
export const qualityOf = (q) => (q && typeof q.type === "string" && q.type in QUALITY ? QUALITY[q.type] : null);

// Ein GET mit Zeitlimit und Backoff: Netzfehler, Zeitüberschreitung, 429 und 5xx werden bis zu tries-mal
// versucht (Retry-After wird beachtet, höchstens 30 s). 404 ist eine Antwort, kein Fehler.
export async function apiFetch(url, token, { tries = 4 } = {}) {
  const path = new URL(url).pathname;
  for (let i = 1; ; i++) {
    let wait = timing.backoffMs * 2 ** (i - 1), final = null, retry = null;
    try {
      const res = await fetch(url, { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(timing.timeoutMs) });
      if (res.status === 200) return { status: 200, data: await res.json() };
      await res.arrayBuffer().catch(() => {});
      if (res.status === 404) return { status: 404, data: null };
      if (res.status === 429 || res.status >= 500) {
        const after = Number(res.headers.get("retry-after"));
        if (Number.isFinite(after) && after > 0) wait = Math.min(after, MAX_RETRY_AFTER_S) * 1000;
        retry = `HTTP ${res.status}`;
      } else final = `HTTP ${res.status}`;
    } catch (err) {
      retry = err?.name === "TimeoutError" ? `keine Antwort nach ${timing.timeoutMs / 1000} s` : err?.message || String(err);
    }
    // Pfad nennen, nie die Header (darin steht der Token).
    if (final || i >= tries) throw new Error(`${path}: ${final || retry}`);
    await sleep(wait);
  }
}

const base = (region) => `https://${region}.api.blizzard.com`;

// Einzelabruf: erst forever, dann classic1x. Gibt { row: [id, name, quality] oder null, requests }.
export async function lookupItem(token, region, id) {
  let requests = 0;
  for (const ns of NAMESPACES) {
    const url = `${base(region)}/data/wow/item/${id}?namespace=${ns}-${region}&locale=de_DE`;
    const r = await apiFetch(url, token);
    requests++;
    if (r.status === 200) {
      const name = germanName(r.data?.name);
      if (name) return { row: [id, name, qualityOf(r.data?.quality)], requests };
    }
  }
  return { row: null, requests };
}

// Such-API über einen Namespace: läuft nach ID sortiert durch den Katalog, springt über Lücken zwischen den
// gesuchten IDs und sammelt nur die gesuchten. Gibt Map id -> [id, name, quality] und die Zahl der Anfragen.
export async function searchNamespace(token, region, ns, wanted) {
  const ids = [...wanted].sort((a, b) => a - b);
  const found = new Map();
  let requests = 0, k = 0;
  while (k < ids.length) {
    const lo = ids[k], hi = ids[ids.length - 1];
    const url = `${base(region)}/data/wow/search/item?namespace=${ns}-${region}&orderby=id&_pageSize=1000&id=[${lo},${hi}]`;
    const r = await apiFetch(url, token);
    requests++;
    const results = r.status === 200 && Array.isArray(r.data?.results) ? r.data.results : [];
    let last = lo;
    for (const { data } of results) {
      if (!data || !Number.isSafeInteger(data.id)) continue;
      last = Math.max(last, data.id);
      if (wanted.has(data.id)) {
        const name = germanName(data.name);
        if (name) found.set(data.id, [data.id, name, qualityOf(data.quality)]);
      }
    }
    // Weniger als eine volle Seite: der Katalog ist bis hi durch.
    if (results.length < 1000) break;
    // Weiter bei der nächsten gesuchten ID hinter dem letzten Ergebnis.
    while (k < ids.length && ids[k] <= last) k++;
  }
  return { found, requests };
}

// Negativ-Cache: { v: 1, missing: { "<id>": <Unix-Zeit des letzten Versuchs> } }.
export function loadMissing(path) {
  if (!path) return {};
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return data && data.v === 1 && data.missing && typeof data.missing === "object" ? data.missing : {};
  } catch {
    return {};
  }
}
// Schreibt über eine .neu-Datei und rename, damit ein Abbruch nie eine halbe Datei hinterlässt. Eine
// übrig gebliebene .neu (z. B. von root) wird vorher entfernt.
export function saveMissing(path, missing) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".neu";
  rmSync(tmp, { force: true });
  writeFileSync(tmp, JSON.stringify({ v: 1, missing }));
  renameSync(tmp, path);
}

// Holt Namen für ids (ohne die kürzlich vergeblich gesuchten). Optionen:
//   full      Erstbefüllung: Such-API über beide Namespaces, keine Mengengrenze
//   maxIds    höchstens so viele IDs je Lauf (stündlich), Standard 300
//   budgetMs  Zeitgrenze je Lauf, Standard 120 s, bei full 20 min (unter TimeoutStartSec=30min der Unit);
//             danach bleibt der Rest für den nächsten Lauf
//   onBatch   wird mit den Treffern der Suche aufgerufen, bevor die Einzelabrufe beginnen (full), damit sie
//             auch dann beim Server ankommen, wenn der Lauf danach abbricht
//   parallel  gleichzeitige Einzelabrufe, Standard 4
//   cachePath Datei des Negativ-Caches
//   now       Unix-Zeit (für Tests)
export async function fetchNames(token, region, ids, { full = false, maxIds = 300, budgetMs = full ? 20 * 60_000 : 120_000, parallel = 4, cachePath = null,
  onBatch = null, now = Math.floor(Date.now() / 1000) } = {}) {
  const started = Date.now();
  const missing = loadMissing(cachePath);
  const retryAfter = RETRY_MISSING_DAYS * 86400;
  let todo = [...new Set(ids)].filter((id) => !(missing[id] && now - missing[id] < retryAfter)).sort((a, b) => a - b);
  const skipped = ids.length - todo.length;
  if (!full) todo = todo.slice(0, maxIds);
  const names = [];
  const notFound = [];
  const failed = []; // nach allen Versuchen gescheitert: beim nächsten Lauf wieder, nicht in den Negativ-Cache
  const warnings = [];
  let requests = 0;

  if (full) {
    let rest = new Set(todo);
    for (const ns of NAMESPACES) {
      if (!rest.size) break;
      try {
        const r = await searchNamespace(token, region, ns, rest);
        requests += r.requests;
        for (const [id, row] of r.found) {
          names.push(row);
          rest.delete(id);
        }
      } catch (err) {
        warnings.push(`Suche in ${ns}: ${err.message}`);
      }
    }
    // Was die Suche nicht kennt, einzeln nachfragen (der Suchindex hinkt manchmal hinterher).
    todo = [...rest];
    if (onBatch && names.length) await onBatch(names.slice());
  }
  const sentBefore = names.length;

  let next = 0, timedOut = false;
  const worker = async () => {
    while (next < todo.length) {
      if (Date.now() - started > budgetMs) { timedOut = true; return; }
      const id = todo[next++];
      let row, n;
      try {
        ({ row, requests: n } = await lookupItem(token, region, id));
      } catch (err) {
        failed.push(id);
        if (failed.length <= 3) warnings.push(`ID ${id}: ${err.message}`);
        continue;
      }
      requests += n;
      if (row) {
        names.push(row);
        delete missing[id];
      } else {
        notFound.push(id);
        missing[id] = now;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, todo.length)) }, worker));
  for (const [id] of names) delete missing[id];
  try {
    saveMissing(cachePath, missing);
  } catch (err) {
    warnings.push(`Negativ-Cache ${cachePath}: ${err.message}`);
  }
  if (failed.length > 3) warnings.push(`… insgesamt ${failed.length} IDs gescheitert`);
  const open = Math.max(0, todo.length - next);
  return { names, sentBefore: onBatch ? sentBefore : 0, notFound, failed, warnings, skipped, open, requests, timedOut, ms: Date.now() - started };
}

// Fragt den Server, welche IDs noch keinen Namen haben, holt sie und schickt die gefundenen zurück.
export async function fillNames({ serverUrl, ahToken, token, region, ...options }) {
  const auth = { Authorization: "Bearer " + ahToken };
  const res = await fetch(new URL("/api/names?missing=1", serverUrl), { headers: auth, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`Namen: /api/names?missing=1: HTTP ${res.status}`);
  const { ids } = await res.json();
  let written = 0;
  const post = async (rows) => {
    for (let i = 0; i < rows.length; i += POST_CHUNK) written += await postNames(serverUrl, auth, rows.slice(i, i + POST_CHUNK));
  };
  // Bei der Erstbefüllung gehen die Treffer der Suche gleich an den Server, der Rest am Ende.
  const r = await fetchNames(token, region, Array.isArray(ids) ? ids : [], { ...options, onBatch: post });
  await post(r.names.slice(r.sentBefore));
  return { ...r, missingBefore: Array.isArray(ids) ? ids.length : 0, written };
}

// Schickt einen Teil der Namen an den Server; gibt die Zahl der geschriebenen Zeilen zurück.
async function postNames(serverUrl, auth, part) {
  const up = await fetch(new URL("/api/names", serverUrl), { method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ items: part }), signal: AbortSignal.timeout(120_000) });
  const data = await up.json().catch(() => ({}));
  if (!up.ok) throw new Error(`Namen hochladen: HTTP ${up.status} ${data.error ?? ""}`);
  return data.written ?? 0;
}

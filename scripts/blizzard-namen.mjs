// Gegenstandsnamen (de_DE) und Qualität von Blizzards Game-Data-API, für IDs, die auf der Seite noch keinen
// Namen haben. Benutzt von scripts/blizzard-abruf.mjs (stündlich nach dem Scan, begrenzt, und --nur-namen für
// die erste volle Befüllung). Siehe docs/blizzard-api.md, Abschnitt „Namen“.
//
// Quellen, in dieser Reihenfolge: static-forever-eu, sonst static-classic1x-eu (dort stehen viele Gegenstände,
// die forever mit 404 beantwortet). Für viele IDs die Such-API (/data/wow/search/item, 1000 Gegenstände je
// Anfrage, nach ID sortiert), für wenige der Einzelabruf (/data/wow/item/{id}).
// Was in keiner Quelle steht, merkt sich ein Negativ-Cache (Datei) und fragt erst nach 7 Tagen wieder.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const NAMESPACES = ["static-forever", "static-classic1x"];
export const QUALITY = { POOR: 0, COMMON: 1, UNCOMMON: 2, RARE: 3, EPIC: 4, LEGENDARY: 5, ARTIFACT: 6, HEIRLOOM: 7, WOW_TOKEN: 8 };
export const RETRY_MISSING_DAYS = 7;
// Wartezeiten, in Tests auf 0 gesetzt.
export const timing = { backoffMs: 1000 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Name auf Deutsch: der Einzelabruf mit locale liefert einen String, die Such-API immer alle Sprachen.
export function germanName(name) {
  if (typeof name === "string") return name || null;
  if (name && typeof name === "object") return name.de_DE || name.en_GB || name.en_US || null;
  return null;
}
export const qualityOf = (q) => (q && typeof q.type === "string" && q.type in QUALITY ? QUALITY[q.type] : null);

// Ein GET mit Backoff für 429 und 5xx (Retry-After wird beachtet). 404 ist eine Antwort, kein Fehler.
export async function apiFetch(url, token, { tries = 4 } = {}) {
  for (let i = 1; ; i++) {
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
    } catch (err) {
      if (i >= tries) throw err;
      await sleep(timing.backoffMs * 2 ** (i - 1));
      continue;
    }
    if (res.status === 200) return { status: 200, data: await res.json() };
    if (res.status === 404) return { status: 404, data: null };
    if ((res.status === 429 || res.status >= 500) && i < tries) {
      const after = Number(res.headers.get("retry-after"));
      await res.arrayBuffer().catch(() => {});
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : timing.backoffMs * 2 ** (i - 1));
      continue;
    }
    // Pfad nennen, nie die Header (darin steht der Token).
    throw new Error(`${new URL(url).pathname}: HTTP ${res.status}`);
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
export function saveMissing(path, missing) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".neu";
  writeFileSync(tmp, JSON.stringify({ v: 1, missing }));
  renameSync(tmp, path);
}

// Holt Namen für ids (ohne die kürzlich vergeblich gesuchten). Optionen:
//   full      Erstbefüllung: Such-API über beide Namespaces, keine Grenze
//   maxIds    höchstens so viele IDs je Lauf (stündlich), Standard 300
//   budgetMs  Zeitgrenze je Lauf, Standard 120 s (danach bleibt der Rest für den nächsten Lauf)
//   parallel  gleichzeitige Einzelabrufe, Standard 4
//   cachePath Datei des Negativ-Caches
//   now       Unix-Zeit (für Tests)
export async function fetchNames(token, region, ids, { full = false, maxIds = 300, budgetMs = 120_000, parallel = 4, cachePath = null, now = Math.floor(Date.now() / 1000) } = {}) {
  const started = Date.now();
  const missing = loadMissing(cachePath);
  const retryAfter = RETRY_MISSING_DAYS * 86400;
  let todo = [...new Set(ids)].filter((id) => !(missing[id] && now - missing[id] < retryAfter)).sort((a, b) => a - b);
  const skipped = ids.length - todo.length;
  if (!full) todo = todo.slice(0, maxIds);
  const names = [];
  const notFound = [];
  let requests = 0;

  if (full) {
    let rest = new Set(todo);
    for (const ns of NAMESPACES) {
      if (!rest.size) break;
      const r = await searchNamespace(token, region, ns, rest);
      requests += r.requests;
      for (const [id, row] of r.found) {
        names.push(row);
        rest.delete(id);
      }
    }
    // Was die Suche nicht kennt, einzeln nachfragen (der Suchindex hinkt manchmal hinterher).
    todo = [...rest];
  }

  let next = 0, timedOut = false;
  const worker = async () => {
    while (next < todo.length) {
      if (!full && Date.now() - started > budgetMs) { timedOut = true; return; }
      const id = todo[next++];
      const { row, requests: n } = await lookupItem(token, region, id);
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
  saveMissing(cachePath, missing);
  return { names, notFound, skipped, requests, timedOut, ms: Date.now() - started };
}

// Fragt den Server, welche IDs noch keinen Namen haben, holt sie und schickt die gefundenen zurück.
export async function fillNames({ serverUrl, ahToken, token, region, ...options }) {
  const auth = { Authorization: "Bearer " + ahToken };
  const res = await fetch(new URL("/api/names?missing=1", serverUrl), { headers: auth });
  if (!res.ok) throw new Error(`Namen: /api/names?missing=1: HTTP ${res.status}`);
  const { ids } = await res.json();
  const r = await fetchNames(token, region, Array.isArray(ids) ? ids : [], options);
  let written = 0;
  for (let i = 0; i < r.names.length; i += 20000) {
    const part = r.names.slice(i, i + 20000);
    const up = await fetch(new URL("/api/names", serverUrl), { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ items: part }) });
    const data = await up.json().catch(() => ({}));
    if (!up.ok) throw new Error(`Namen hochladen: HTTP ${up.status} ${data.error ?? ""}`);
    written += data.written ?? 0;
  }
  return { ...r, missingBefore: Array.isArray(ids) ? ids.length : 0, written };
}

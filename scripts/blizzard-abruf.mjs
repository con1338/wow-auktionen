#!/usr/bin/env node
// Holt die Auktionshäuser von WoW: Forever über Blizzards Web-API und rechnet jedes Haus in das Format um,
// das conUI exportiert und /api/upload annimmt (siehe docs/blizzard-api.md).
//
//   node scripts/blizzard-abruf.mjs --out <ordner>            je Haus eine JSON-Datei + Zusammenfassung
//   node scripts/blizzard-abruf.mjs --upload <server-url>     jedes Haus an <server-url>/api/upload (AH_TOKEN)
//     Auf dem Server stündlich per systemd-Timer (docs/eigener-server.md).
//   weitere Schalter: --region eu  --regelsatz PvE  --haeuser 111:Alliance,114:Horde,117:Neutral
//                     --vorher <ordner>  (oder ABRUF_VORHER) merkt sich je Haus den Stand der Auktionen und
//                     schreibt den Verkaufs-Schätzer "flow" in den Scan (siehe fluss() unten)
//
// Zugang aus der Umgebung: BLIZZARD_CLIENT_ID und BLIZZARD_CLIENT_SECRET (Client-Credentials-Flow).
// Der Access-Token bleibt im Speicher; er wird nie ausgegeben oder geschrieben.
// Hinter einem HTTPS-Proxy: NODE_USE_ENV_PROXY=1 setzen (eingebautes fetch nutzt HTTPS_PROXY sonst nicht).
// Node 20 oder neuer, keine Abhängigkeiten.

import { mkdirSync, writeFileSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fillNames } from "./blizzard-namen.mjs";

// Haustiere im Käfig: conUI lässt sie aus, ihr Preis hängt an Art und Stufe, nicht an der Item-ID.
export const HAUSTIER_KAEFIG = 82800;

// Häuser von WoW: Forever (EU und US haben dieselben IDs, Stand 10.12.2026, siehe docs/blizzard-api.md).
// Der Regelsatz im Pfad filtert nichts: jeder Regelsatz liefert alle Häuser. Welches Haus zu welchem
// Regelsatz gehört, steht nur hier. Hardcore (112/115/118) ist zurzeit leer, Regelsatz 4 gibt es nicht.
export const REGELSAETZE = {
  PvP: { ruleset: 1, haeuser: { 110: "Alliance", 113: "Horde", 116: "Neutral" } },
  PvE: { ruleset: 2, haeuser: { 111: "Alliance", 114: "Horde", 117: "Neutral" } },
  HC: { ruleset: 2, haeuser: { 112: "Alliance", 115: "Horde", 118: "Neutral" } },
  RP: { ruleset: 3, haeuser: { 119: "Alliance", 120: "Horde", 121: "Neutral" } },
  "RP-PvP": { ruleset: 15, haeuser: { 123: "Alliance", 124: "Horde", 125: "Neutral" } },
};

export const STANDARD = { region: "eu", regelsatz: "PvE", locale: "de_DE" };

// Wartezeiten, in Tests auf 0 gesetzt: Pause vor einer Wiederholung (mal Versuch) und vor dem erneuten Abruf
// eines Hauses, dessen Gegenstände und Waren aus verschiedenen Ständen kamen.
// Zeitlimits je Anfrage: Token 30 s, Scans 120 s (30–50 MB). Eine Zeitüberschreitung wird wiederholt.
export const zeiten = { wiederholungMs: 2000, neuAbrufMs: 60000, tokenTimeoutMs: 30_000, scanTimeoutMs: 120_000 };
// Liegen die Last-Modified von Gegenständen und Waren weiter auseinander, sind es zwei Stände.
export const MAX_STAND_ABSTAND = 600;

// Der Schlüssel eines Hauses wie bei conUI: "Region-PvE - Neutral".
export const hausSchluessel = (regelsatz, kind) => `Region-${regelsatz} - ${kind}`;

// Rechnet die Antworten von /auctions/{haus} und /auctions/{haus}/commodities in einen Scan im Format v1 um,
// mit "src": "api", damit der Server API- und Spiel-Scans unterscheiden kann (conUI schreibt kein src).
// auctions und commodities sind die Arrays "auctions" der beiden Antworten (fehlen sie, sind sie leer).
// Wie bei conUI zählt jeder Verkäufer; reine Gebots-Auktionen (ohne buyout) und Haustiere im Käfig bleiben
// draußen. Pro Item-ID: niedrigster Stückpreis Sofortkauf, Stück (Summe quantity), Angebote (Anzahl Auktionen).
// Bonus-Listen und Modifier (Varianten eines Gegenstands) fallen wie bei conUI unter dieselbe Item-ID.
// Optional: atItems und atCommodities (Last-Modified beider Endpunkte, Unix-Sekunden) und refetched (das Haus
// wurde wegen zweier Stände neu geholt). Sie landen als at_items, at_commodities und refetched im Scan, damit
// sich später nachprüfen lässt, dass Gegenstände und Waren zusammengehören; fehlt ein Wert, fehlt das Feld.
export function umrechnen({ auctions = [], commodities = [], house, kind, at, atItems = null, atCommodities = null, refetched = false }) {
  const proItem = new Map();
  for (const { item, stueckpreis, menge } of gezaehlt(auctions, commodities)) {
    const z = proItem.get(item);
    if (z) {
      if (stueckpreis < z.low) z.low = stueckpreis;
      z.units += menge;
      z.offers += 1;
    } else proItem.set(item, { low: stueckpreis, units: menge, offers: 1 });
  }
  const items = [...proItem].sort((x, y) => x[0] - y[0]).map(([id, z]) => [id, null, null, z.low, z.units, z.offers]);
  return {
    v: 1, src: "api", house, kind, at,
    ...(atItems !== null ? { at_items: atItems } : {}),
    ...(atCommodities !== null ? { at_commodities: atCommodities } : {}),
    ...(refetched ? { refetched: true } : {}),
    listings: auctions.length + commodities.length, items,
  };
}

// Die Auktionen, die ein Scan zählt: { auktion, item, stueckpreis, menge, restzeit }.
// Gegenstände: buyout ist der Preis der ganzen Auktion. In den Daten ist quantity hier immer 1; falls nicht,
// wird wie bei conUI abgerundet (floor(buyout / Stück)), ein Stückpreis 0 fällt weg.
// Waren: unit_price ist schon der Stückpreis, Gebote gibt es nicht.
function* gezaehlt(auctions = [], commodities = []) {
  const gilt = (item, stueckpreis, menge) => Number.isSafeInteger(item) && item >= 1 && item !== HAUSTIER_KAEFIG &&
    Number.isSafeInteger(menge) && menge >= 1 && Number.isFinite(stueckpreis) && stueckpreis >= 1;
  for (const a of auctions ?? []) {
    if (a?.buyout == null) continue;
    const menge = a.quantity ?? 1;
    const stueckpreis = Math.floor(a.buyout / menge);
    if (gilt(a.item?.id, stueckpreis, menge)) yield { auktion: a.id, item: a.item.id, stueckpreis, menge, restzeit: a.time_left };
  }
  for (const a of commodities ?? []) {
    if (gilt(a?.item?.id, a?.unit_price, a?.quantity)) yield { auktion: a.id, item: a.item.id, stueckpreis: a.unit_price, menge: a.quantity, restzeit: a.time_left };
  }
}

// ---------------------------------------------------------------------------
// Verkaufs-Schätzer: was zwischen zwei Ständen eines Hauses verschwand und was dazukam
// ---------------------------------------------------------------------------
// Blizzard nennt je Auktion ihre ID und eine grobe Restzeit: SHORT (unter 30 min), MEDIUM (30 min bis 2 h), LONG
// (2 bis 12 h), VERY_LONG (12 bis 48 h). Liegen zwei Stände höchstens FLUSS_MAX_ABSTAND auseinander, kann eine
// Auktion mit LONG oder VERY_LONG in der Zwischenzeit nicht abgelaufen sein: Fehlt sie, wurde sie gekauft oder
// zurückgezogen. Ein kleinerer Stapel unter derselben ID (Teilkauf bei Waren) zählt immer. Das ist ein Schätzer,
// kein Verkaufszähler: Zurückziehen und neu Einstellen (Unterbieten) zählt mit, und von SHORT und MEDIUM weiß man
// nicht, ob sie abliefen oder gekauft wurden (sie fehlen in "gone").
export const RESTZEIT = { SHORT: 0, MEDIUM: 1, LONG: 2, VERY_LONG: 3 };
export const FLUSS_MAX_ABSTAND = 5400;
const FLUSS_MAGIC = 0x464c5531; // "FLU1"

// Der Stand eines Hauses als flache Liste: je gezählter Auktion [ID, Item, Stück, Restzeit] (Float64, auch für
// IDs über 2^32 genau). Auktionen ohne ganze ID fehlen.
export function auktionsStand(auctions, commodities) {
  const werte = [];
  for (const a of gezaehlt(auctions, commodities)) {
    if (!Number.isSafeInteger(a.auktion) || a.auktion < 1) continue;
    werte.push(a.auktion, a.item, a.menge, RESTZEIT[a.restzeit] ?? 0);
  }
  return Float64Array.from(werte);
}

// Vergleicht zwei Stände (auktionsStand) und gibt je Gegenstand [Item, weg, neu] zurück, nach Item sortiert, nur
// Gegenstände mit einer Änderung: weg = Stück, die früh verschwanden (siehe oben), neu = Stück in neuen Auktionen.
export function fluss(vorher, jetzt) {
  const alt = new Map();
  for (let i = 0; i < vorher.length; i += 4) alt.set(vorher[i], i);
  const proItem = new Map();
  const zaehle = (item, k, n) => {
    let z = proItem.get(item);
    if (!z) proItem.set(item, (z = [item, 0, 0]));
    z[k] += n;
  };
  const geblieben = new Set();
  for (let i = 0; i < jetzt.length; i += 4) {
    const j = alt.get(jetzt[i]);
    if (j === undefined) { zaehle(jetzt[i + 1], 2, jetzt[i + 2]); continue; }
    geblieben.add(jetzt[i]);
    const vorMenge = vorher[j + 2], menge = jetzt[i + 2];
    if (menge < vorMenge) zaehle(jetzt[i + 1], 1, vorMenge - menge);
    else if (menge > vorMenge) zaehle(jetzt[i + 1], 2, menge - vorMenge);
  }
  for (let j = 0; j < vorher.length; j += 4) {
    if (!geblieben.has(vorher[j]) && vorher[j + 3] >= RESTZEIT.LONG) zaehle(vorher[j + 1], 1, vorher[j + 2]);
  }
  return [...proItem.values()].filter((z) => z[1] > 0 || z[2] > 0).sort((a, b) => a[0] - b[0]);
}

// Liest den gemerkten Stand eines Hauses ({ at, stand }) oder null (fehlt, kaputt, fremdes Format).
export function leseStand(datei) {
  let buf;
  try { buf = readFileSync(datei); } catch { return null; }
  if (buf.byteLength < 24 || buf.byteLength % 8 !== 0) return null;
  const f = new Float64Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  if (f[0] !== FLUSS_MAGIC || !Number.isSafeInteger(f[1]) || f[2] * 4 !== f.length - 3) return null;
  return { at: f[1], stand: f.subarray(3) };
}

// Schreibt den Stand über eine Datei daneben (ein halber Stand ersetzt nie einen ganzen).
export function schreibeStand(datei, at, stand) {
  const f = new Float64Array(3 + stand.length);
  f.set([FLUSS_MAGIC, at, stand.length / 4]);
  f.set(stand, 3);
  writeFileSync(datei + ".tmp", Buffer.from(f.buffer));
  renameSync(datei + ".tmp", datei);
}

// Setzt scan.flow = { since, items: [[Item, weg, neu], …] }, wenn der gemerkte Stand des Hauses passt, und merkt
// sich den neuen. Gibt einen kurzen Text für das Protokoll zurück. Ein Fehler hier kostet nur den Schätzer.
export function mitFluss(scan, stand, ordner, hausId) {
  mkdirSync(ordner, { recursive: true });
  const datei = join(ordner, `${hausId}.bin`);
  const alt = leseStand(datei);
  if (alt && alt.at >= scan.at) return alt.at === scan.at ? "Fluss: derselbe Stand wie zuletzt" : "Fluss: gemerkter Stand ist neuer, übersprungen";
  let text;
  if (!alt) text = "Fluss: erster Stand gemerkt";
  else if (scan.at - alt.at > FLUSS_MAX_ABSTAND) text = `Fluss: letzter Stand ${Math.round((scan.at - alt.at) / 60)} min alt, diesmal keiner`;
  else {
    scan.flow = { since: alt.at, items: fluss(alt.stand, stand) };
    const summe = (k) => scan.flow.items.reduce((n, z) => n + z[k], 0);
    text = `Fluss: ${summe(1)} Stück weg, ${summe(2)} neu`;
  }
  schreibeStand(datei, scan.at, stand);
  return text;
}

// ---------------------------------------------------------------------------
// Abruf
// ---------------------------------------------------------------------------

// Führt tun() bis zu versuche-mal aus. tun wirft mit .final = true, wenn sich Wiederholen nicht lohnt (4xx).
async function mitWiederholung(tun, versuche = 3) {
  for (let i = 1; ; i++) {
    try {
      return await tun();
    } catch (err) {
      if (err.final || i >= versuche) throw err;
      await new Promise((r) => setTimeout(r, zeiten.wiederholungMs * i));
    }
  }
}
const abrufFehler = (text, final = false) => Object.assign(new Error(text), { final });
const zeitText = (err, ms) => (err?.name === "TimeoutError" ? `keine Antwort nach ${ms / 1000} s` : err?.message || String(err));

export async function holeToken(region, id = process.env.BLIZZARD_CLIENT_ID, secret = process.env.BLIZZARD_CLIENT_SECRET) {
  if (!id || !secret) throw new Error("BLIZZARD_CLIENT_ID und BLIZZARD_CLIENT_SECRET fehlen in der Umgebung");
  const host = region === "cn" ? "https://oauth.battlenet.com.cn" : "https://oauth.battle.net";
  const data = await mitWiederholung(async () => {
    let res;
    try {
      res = await fetch(host + "/token", {
        method: "POST",
        headers: { Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
        body: "grant_type=client_credentials",
        signal: AbortSignal.timeout(zeiten.tokenTimeoutMs),
      });
      if (res.ok) return await res.json();
    } catch (err) {
      throw abrufFehler(`Token: ${zeitText(err, zeiten.tokenTimeoutMs)}`);
    }
    throw abrufFehler(`Token: HTTP ${res.status}`, !(res.status === 429 || res.status >= 500));
  });
  if (!data.access_token) throw new Error("Token: keine access_token in der Antwort");
  return data.access_token;
}

// GET auf die Game-Data-API. Gibt { status, daten, lastModified, bytes } zurück; wirft bei allem außer 200/304.
async function apiGet(token, region, pfad, { namespace, locale, seit } = {}) {
  const url = new URL(`https://${region}.api.blizzard.com${pfad}`);
  url.searchParams.set("namespace", namespace);
  if (locale) url.searchParams.set("locale", locale);
  const headers = { Authorization: "Bearer " + token };
  if (seit) headers["If-Modified-Since"] = seit;
  // Den Pfad melden, nie die Header (darin steht der Token). Das Zeitlimit gilt auch fürs Lesen des Körpers.
  return mitWiederholung(async () => {
    let res, text;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(zeiten.scanTimeoutMs) });
      if (res.status === 304) return { status: 304, daten: null, lastModified: res.headers.get("last-modified"), bytes: 0 };
      if (res.ok) text = await res.text();
      else await res.arrayBuffer().catch(() => {});
    } catch (err) {
      throw abrufFehler(`${pfad}: ${zeitText(err, zeiten.scanTimeoutMs)}`);
    }
    if (!res.ok) throw abrufFehler(`${pfad}: HTTP ${res.status}`, !(res.status === 429 || res.status >= 500));
    return { status: 200, daten: JSON.parse(text), lastModified: res.headers.get("last-modified"), bytes: Buffer.byteLength(text) };
  });
}

const unix = (httpDatum) => {
  const ms = Date.parse(httpDatum ?? "");
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

// Holt ein Haus (Gegenstände und Waren) und rechnet es um. Wirft, statt einen leeren oder halben Scan zu
// liefern: conUI exportiert nie einen leeren Scan, und die Seite hielte ihn für ein leeres Auktionshaus.
export async function holeHaus(token, { region, regelsatz, ruleset, hausId, kind }) {
  const namespace = `dynamic-forever-${region}`;
  const basis = `/data/wow/ruleset/${ruleset}/auctions/${hausId}`;
  const start = Date.now();
  const holeBeide = () => Promise.all([
    apiGet(token, region, basis, { namespace }),
    apiGet(token, region, basis + "/commodities", { namespace }),
  ]);
  let [gegenstaende, waren] = await holeBeide();
  // Blizzard schreibt Gegenstände und Waren nacheinander (gesehen: 1 s Abstand). Wer dazwischen abruft,
  // bekommt neue Gegenstände und eine Stunde alte Waren: einmal nach einer Minute neu holen.
  const abstand = () => {
    const a = unix(gegenstaende.lastModified), b = unix(waren.lastModified);
    return a === null || b === null ? 0 : Math.abs(a - b);
  };
  let refetched = false;
  if (abstand() > MAX_STAND_ABSTAND) {
    refetched = true;
    await new Promise((r) => setTimeout(r, zeiten.neuAbrufMs));
    [gegenstaende, waren] = await holeBeide();
    if (abstand() > MAX_STAND_ABSTAND) {
      throw new Error(`Gegenstände (${gegenstaende.lastModified}) und Waren (${waren.lastModified}) aus verschiedenen Ständen, kein Scan`);
    }
  }
  for (const [teil, antwort] of [["Gegenstände", gegenstaende], ["Waren", waren]]) {
    if (!Array.isArray(antwort.daten?.auctions) || !antwort.daten.auctions.length) {
      throw new Error(`${teil}: keine Auktionen in der Antwort, kein Scan`);
    }
  }
  const stand = [unix(gegenstaende.lastModified), unix(waren.lastModified)].filter((t) => t !== null);
  const at = stand.length ? Math.max(...stand) : Math.floor(Date.now() / 1000);
  const scan = umrechnen({
    auctions: gegenstaende.daten?.auctions, commodities: waren.daten?.auctions,
    house: hausSchluessel(regelsatz, kind), kind, at,
    atItems: unix(gegenstaende.lastModified), atCommodities: unix(waren.lastModified), refetched,
  });
  const auktionen = auktionsStand(gegenstaende.daten?.auctions, waren.daten?.auctions);
  return { scan, auktionen, hausId, bytes: gegenstaende.bytes + waren.bytes, ms: Date.now() - start, lastModified: !!stand.length };
}

// Schickt einen Scan an den Server. Gibt dessen Antwort zurück; wirft bei HTTP-Fehlern.
export async function hochladen(workerUrl, ahToken, scan) {
  const res = await fetch(new URL("/api/upload", workerUrl), {
    method: "POST",
    headers: { Authorization: "Bearer " + ahToken, "Content-Type": "application/json" },
    body: JSON.stringify(scan),
  });
  const text = await res.text();
  let daten = null;
  try { daten = JSON.parse(text); } catch { /* kein JSON */ }
  if (!res.ok) throw new Error(`Upload ${scan.house}: HTTP ${res.status} ${daten?.error ?? text.slice(0, 200)}`);
  return daten;
}

// --regelsatz PvE oder --haeuser 111:Alliance,114:Horde → [{ hausId, kind }]
export function waehleHaeuser(regelsatz, haeuserText) {
  const rs = REGELSAETZE[regelsatz];
  if (!rs) throw new Error(`unbekannter Regelsatz ${regelsatz} (${Object.keys(REGELSAETZE).join(", ")})`);
  let paare = Object.entries(rs.haeuser);
  if (haeuserText) {
    paare = haeuserText.split(",").map((teil) => teil.trim().split(":"));
    for (const [id, kind] of paare) {
      if (!/^\d+$/.test(id ?? "") || !["Alliance", "Horde", "Neutral"].includes(kind)) {
        throw new Error(`--haeuser: "${id}:${kind}" ist nicht <ID>:Alliance|Horde|Neutral`);
      }
    }
  }
  return { ruleset: rs.ruleset, haeuser: paare.map(([id, kind]) => ({ hausId: Number(id), kind })) };
}

function argumente(argv) {
  const opt = { ...STANDARD };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    const wert = () => {
      if (i + 1 >= argv.length) throw new Error(`${name} braucht einen Wert`);
      return argv[++i];
    };
    if (name === "--out") opt.out = wert();
    else if (name === "--upload") opt.upload = wert();
    else if (name === "--region") opt.region = wert().toLowerCase();
    else if (name === "--regelsatz") opt.regelsatz = wert();
    else if (name === "--haeuser") opt.haeuser = wert();
    else if (name === "--nur-namen") opt.nurNamen = true;
    else if (name === "--ohne-namen") opt.ohneNamen = true;
    else if (name === "--namen-max") {
      opt.namenMax = Number(wert());
      if (!Number.isSafeInteger(opt.namenMax) || opt.namenMax < 0) throw new Error("--namen-max braucht eine Zahl");
    } else if (name === "--namen-cache") opt.namenCache = wert();
    else if (name === "--vorher") opt.vorher = wert();
    else if (name === "--help" || name === "-h") opt.hilfe = true;
    else throw new Error(`unbekannter Schalter ${name}`);
  }
  return opt;
}

const HILFE = `Aufruf: node scripts/blizzard-abruf.mjs [--out <ordner>] [--upload <server-url>]
         [--region eu|us] [--regelsatz ${Object.keys(REGELSAETZE).join("|")}] [--haeuser 111:Alliance,...]
         [--ohne-namen] [--namen-max 300] [--namen-cache <datei>] [--vorher <ordner>]
       node scripts/blizzard-abruf.mjs --upload <url> --nur-namen     erste volle Befüllung der Namen
Umgebung: BLIZZARD_CLIENT_ID, BLIZZARD_CLIENT_SECRET; für --upload AH_TOKEN; NAMEN_CACHE (Negativ-Cache);
ABRUF_VORHER (wie --vorher: Ordner für den letzten Stand der Auktionen, daraus der Verkaufs-Schätzer "flow").
Mit --upload holt es nach den Scans fehlende Gegenstandsnamen (höchstens --namen-max IDs, 2 Minuten);
ein Fehler dabei ändert nichts an den Scans.
Auf dem Server läuft es stündlich per systemd-Timer (docs/eigener-server.md).`;

export async function main(argv = process.argv.slice(2)) {
  const opt = argumente(argv);
  if (opt.hilfe || (!opt.out && !opt.upload) || (opt.nurNamen && !opt.upload)) {
    console.log(HILFE);
    return opt.hilfe ? 0 : 2;
  }
  if (!/^[a-z]{2}$/.test(opt.region)) throw new Error("--region: zwei Buchstaben, z. B. eu");
  if (opt.upload) {
    let url = null;
    try { url = new URL(opt.upload); } catch { /* unten gemeldet */ }
    if (!url || !["https:", "http:"].includes(url.protocol)) {
      throw new Error(`--upload: "${opt.upload}" ist keine Adresse mit https:// (z. B. http://127.0.0.1:8787 oder https://auktionen.example.org)`);
    }
  }
  const ahToken = process.env.AH_TOKEN;
  if (opt.upload && !ahToken) throw new Error("--upload braucht AH_TOKEN in der Umgebung");
  const { ruleset, haeuser } = waehleHaeuser(opt.regelsatz, opt.haeuser);
  const token = await holeToken(opt.region);
  const namen = (full) => fillNames({ serverUrl: opt.upload, ahToken, token, region: opt.region, full,
    maxIds: opt.namenMax ?? 300, cachePath: opt.namenCache ?? process.env.NAMEN_CACHE ?? null });
  const namenZeile = (r) => `Namen: ${r.missingBefore} ohne Namen, ${r.names.length} gefunden, ${r.notFound.length} bei Blizzard unbekannt` +
    (r.skipped ? `, ${r.skipped} erst später wieder (Negativ-Cache)` : "") + `, ${r.written} geschrieben, ${r.requests} Anfragen, ${(r.ms / 1000).toFixed(1)} s` +
    (r.failed?.length ? `, ${r.failed.length} gescheitert (nächster Lauf)` : "") +
    (r.timedOut ? `, Zeitgrenze erreicht: ${r.open} noch offen (holt der stündliche Abruf)` : "");
  const namenMelden = (r) => {
    console.log(namenZeile(r));
    for (const w of r.warnings ?? []) console.error(`Namen: ${w}`);
  };
  if (opt.nurNamen) {
    namenMelden(await namen(true));
    return 0;
  }
  if (opt.out) mkdirSync(resolve(opt.out), { recursive: true });
  const vorher = opt.vorher ?? process.env.ABRUF_VORHER ?? null;
  let fehler = 0;
  for (const { hausId, kind } of haeuser) {
    try {
      const r = await holeHaus(token, { region: opt.region, regelsatz: opt.regelsatz, ruleset, hausId, kind });
      let flussText = "";
      if (vorher) {
        try {
          flussText = "  " + mitFluss(r.scan, r.auktionen, resolve(vorher), hausId);
        } catch (err) {
          flussText = `  Fluss: ${err.message} (der Scan ist davon nicht betroffen)`;
        }
      }
      const text = JSON.stringify(r.scan);
      const iso = (t) => new Date(t * 1000).toISOString().replace(".000Z", "Z");
      const uhr = (t) => (t === undefined ? "?" : iso(t).slice(11, 19));
      const zeit = iso(r.scan.at) + (r.lastModified ? ` (Gegenstände ${uhr(r.scan.at_items)}, Waren ${uhr(r.scan.at_commodities)})` : " (Abrufzeit)") +
        (r.scan.refetched ? " neu geholt, erst zwei Stände" : "");
      let zeile = `${r.scan.house} [${hausId}]  ${zeit}  Auktionen ${r.scan.listings}  Items ${r.scan.items.length}  ` +
        `geladen ${(r.bytes / 1e6).toFixed(1)} MB in ${(r.ms / 1000).toFixed(1)} s  Scan ${(Buffer.byteLength(text) / 1e3).toFixed(0)} KB${flussText}`;
      if (opt.out) {
        const datei = join(resolve(opt.out), r.scan.house.replace(/[^A-Za-z0-9-]+/g, "_") + ".json");
        writeFileSync(datei, text);
        zeile += `  → ${datei}`;
      }
      if (opt.upload) {
        const antwort = await hochladen(opt.upload, ahToken, r.scan);
        zeile += antwort.duplicate ? "  hochgeladen (schon da)" : `  hochgeladen (Tage ${antwort.written?.days}, neue Gegenstände ${antwort.written?.items})`;
      }
      console.log(zeile);
    } catch (err) {
      fehler++;
      console.error(`Haus ${hausId} (${kind}): ${err.message}`);
    }
  }
  // Fehlende Namen nach den Scans, begrenzt. Scheitert das, bleiben die Scans, wie sie sind.
  if (opt.upload && !opt.ohneNamen && (opt.namenMax ?? 300) > 0) {
    try {
      namenMelden(await namen(false));
    } catch (err) {
      console.error(`Namen: ${err.message} (die Scans sind davon nicht betroffen)`);
    }
  }
  return fehler ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

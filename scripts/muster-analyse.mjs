#!/usr/bin/env node
// Musterauswertung: liest die stündlichen Scans aus der Datenbank des Servers, sucht Kandidaten für Muster und prüft
// sie an der Vergangenheit (src/muster.js), lässt sie von Claude beurteilen (scripts/muster-claude.mjs) und speichert
// das Ergebnis in muster_laeufe und muster. Die Seite zeigt es unter #/muster. Kauft und verkauft nichts.
// Im selben Lauf der Teil Farmen: was der eigene Charakter in der offenen Welt leicht zusammenbekommt und wieder los wird
// (src/farm.js mit farmdaten/farmdaten.json), beurteilt in einem zweiten Aufruf (scripts/farm-claude.mjs).
//
//   node scripts/muster-analyse.mjs                 ein Lauf (auf dem Server alle 2 Tage per systemd-Timer)
//   weitere Schalter:
//     --db <datei>              Datenbank (sonst DB_PATH oder /var/lib/wow-auktionen/auktionen.db)
//     --tage <n>                wie viele Tage zurück (sonst MUSTER_TAGE oder 91)
//     --haeuser <liste>         nur diese Häuser (sonst MUSTER_HAEUSER oder Horde,Neutral; auch Alliance)
//     --max-gegenstaende <n>    je Haus die n umsatzstärksten Gegenstände (sonst 200), dazu bis zu 150 Spannen je Richtung
//     --wenig-daten             kleinere Schwellen für die ersten Tage (Wochentag ab 14 statt 28 Tagen)
//     --ohne-claude             nur rechnen und speichern, kein Aufruf
//     --ohne-farmen             den Teil Farmen auslassen (wie MUSTER_FARM=aus)
//     --trocken                 rechnen, Token zählen und den schlimmsten Fall zeigen; nichts schicken, nichts speichern
//     --bericht <datei.md>      den Lauf als Markdown schreiben
//     --json <datei.json>       den Lauf als JSON schreiben
//
// Umgebung: ANTHROPIC_API_KEY (auf dem Server in /etc/wow-auktionen.env; erscheint in keiner Ausgabe),
//   MUSTER_MODELL (claude-sonnet-5-5), MUSTER_MAX_KOSTEN (0.60 $ je Lauf), MUSTER_MONAT_MAX (10 $ in 30 Tagen), MUSTER_HAEUSER,
//   MUSTER_FARM (aus), MUSTER_FARM_CHARAKTER (Beschreibung für Claude), MUSTER_FARM_STUFE (60), MUSTER_FARM_BERGBAU (300, 0 = keiner).
// Node 22.13 oder neuer; braucht @anthropic-ai/sdk (npm ci --omit=dev) nur für den Aufruf.

import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { SCHEMA } from "../src/worker.js";
import { Verlauf, kandidaten, marktTage, marktTrend, median, berlinZeit, wochentagName, hausPaare, GEBUEHR, STANDARD } from "../src/muster.js";
import { farmKandidaten, farmGegenstaende, ladeDaten, FARM } from "../src/farm.js";
import { bewerten, echterClient, MODELL, PREISE } from "./muster-claude.mjs";
import { FARM_AUFGABE, CHARAKTER } from "./farm-claude.mjs";

export const BEHALTEN_LAEUFE = 60;
export const HAEUSER = ["Horde", "Neutral"]; // die Häuser, in denen gehandelt wird
const WENIG_DATEN = { wochentagTage: 14, uhrzeitTage: 5, haeuserTage: 3, grenzeTage: 8 };
const TAG = 86400;
const FARM_TAGE = 15; // fürs Farmen zählen nur die Preise und Verkäufe von jetzt
const farmJson = (name) => JSON.parse(readFileSync(new URL(`../farmdaten/${name}`, import.meta.url), "utf8"));
export const farmDatei = () => ladeDaten(farmJson("farmdaten.json"), farmJson("korrekturen.json"));

const tageszeilen = (db, houses, nach, bis) => db.prepare(`SELECT item, house, day, low, last, offers FROM daily
  WHERE day > ? AND day <= ? AND house IN (${houses.map(() => "?").join(",")})`).all(nach, bis, ...houses.map((h) => h.id));

// Welche Gegenstände sich lohnen: aus daily der letzten fensterTage je Haus die, die an mindestens 60 % der Tage
// da waren, mit mindestens 3 Angeboten und 1 Silber im Median; davon die maxJeHaus mit dem größten Preis × Angebote.
// Ein Gegenstand, der in einem Haus gewählt ist, wird in allen Häusern gesammelt (für die Spanne zwischen Häusern).
export function waehleGegenstaende(db, { bisTag, houses, fensterTage = 28, maxJeHaus = 200 }) {
  const zeilen = tageszeilen(db, houses, bisTag - fensterTage, bisTag);
  const proHaus = new Map();
  for (const z of zeilen) {
    let h = proHaus.get(z.house);
    if (!h) proHaus.set(z.house, (h = { tage: new Set(), items: new Map() }));
    h.tage.add(z.day);
    let it = h.items.get(z.item);
    if (!it) h.items.set(z.item, (it = { low: [], offers: [] }));
    it.low.push(z.low);
    it.offers.push(z.offers);
  }
  const gewaehlt = new Set();
  for (const h of proHaus.values()) {
    const minTage = Math.max(1, Math.ceil(h.tage.size * 0.6));
    const liste = [];
    for (const [id, it] of h.items) {
      if (it.low.length < minTage) continue;
      const low = median(it.low), offers = median(it.offers);
      if (!(offers >= 3 && low >= 100)) continue;
      liste.push([id, low * offers]);
    }
    liste.sort((a, b) => b[1] - a[1]);
    for (const [id] of liste.slice(0, maxJeHaus)) gewaehlt.add(id);
  }
  return gewaehlt;
}

// Dazu die Spannen: Gegenstände, die in den letzten 14 Tagen in einem Haus meist deutlich billiger waren als im anderen
// (letzter Preis des Tages, nach Gebühr). Sie sind oft klein (Rezepte, Tränke, Haustiere) und kämen nach Umsatz allein nie
// in die Auswahl, halten aber am zuverlässigsten. Je Richtung die max mit dem größten Gewinn × Angebote der dünneren Seite.
export function waehleSpannen(db, { bisTag, houses, fensterTage = 14, max = 150, minEffekt = STANDARD.minEffekt }) {
  const proHaus = new Map(houses.map((h) => [h.id, new Map()]));
  for (const z of tageszeilen(db, houses, bisTag - fensterTage, bisTag)) {
    const items = proHaus.get(z.house);
    if (!items.has(z.item)) items.set(z.item, { last: new Map(), offers: [] });
    const it = items.get(z.item);
    it.last.set(z.day, z.last);
    it.offers.push(z.offers);
  }
  const gewaehlt = new Set();
  for (const [a, b] of hausPaare(houses.map((house) => ({ house })))) {
    const itemsB = proHaus.get(b.house.id), gebuehr = GEBUEHR[b.house.kind] ?? 0.05, liste = [];
    for (const [id, x] of proHaus.get(a.house.id)) {
      const y = itemsB.get(id);
      if (!y) continue;
      const tage = [...x.last].filter(([t]) => y.last.has(t)).map(([t, kauf]) => ({ kauf, gewinn: (y.last.get(t) - 1) * (1 - gebuehr) - kauf }));
      const angebote = Math.min(median(x.offers), median(y.offers));
      if (tage.length < 3 || angebote < 3) continue;
      if (median(tage.map((t) => t.gewinn / t.kauf)) < minEffekt || tage.filter((t) => t.gewinn > 0).length < tage.length * 0.7) continue;
      liste.push([id, median(tage.map((t) => t.gewinn)) * angebote]);
    }
    liste.sort((p, q) => q[1] - p[1]);
    for (const [id] of liste.slice(0, max)) gewaehlt.add(id);
  }
  return gewaehlt;
}

// Was Claude früher über dieselben Muster sagte (id → ["23.12. mittel", …], die letzten drei Urteile) und in wie vielen
// der letzten 10 Läufe sie vorkamen. Damit springt das Urteil nicht von Lauf zu Lauf.
export function fruehereUrteile(db) {
  const out = { urteile: new Map(), gesehen: new Map(), laeufe: 0 };
  let zeilen;
  try {
    const ids = db.prepare("SELECT id FROM muster_laeufe WHERE scans > 0 ORDER BY id DESC LIMIT 10").all().map((r) => r.id);
    out.laeufe = ids.length;
    if (!ids.length) return out;
    zeilen = db.prepare(`SELECT m.id, m.urteil, l.at FROM muster m JOIN muster_laeufe l ON l.id = m.lauf
      WHERE m.lauf IN (${ids.map(() => "?").join(",")}) ORDER BY l.id DESC`).all(...ids);
  } catch {
    return out; // Tabelle fehlt (trocken an einer alten Datenbank)
  }
  for (const z of zeilen) {
    out.gesehen.set(z.id, (out.gesehen.get(z.id) || 0) + 1);
    if (!z.urteil) continue;
    if (!out.urteile.has(z.id)) out.urteile.set(z.id, []);
    if (out.urteile.get(z.id).length < 3) out.urteile.get(z.id).push(`${tagMonat(z.at)} ${z.urteil}`);
  }
  return out;
}
const tagMonat = (at) => new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit" }).format(new Date(at * 1000));

// Kosten der Läufe in den letzten 30 Tagen (für das Monatsbudget).
export function kostenBisher(db, jetzt) {
  try {
    return db.prepare("SELECT coalesce(sum(kosten), 0) AS k FROM muster_laeufe WHERE at > ?").get(jetzt - 30 * TAG).k;
  } catch {
    return 0; // Tabelle fehlt (trocken an einer alten Datenbank)
  }
}

const zahl = (v, fallback) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
};

const fehlerGrund = (err) => `${err?.status ? `HTTP ${err.status}` : err?.name || "Fehler"}: ${String(err?.message || err).slice(0, 300)}`;

// Ein Lauf. client: für Tests ein nachgebauter; sonst der echte (erst geladen, wenn er gebraucht wird). farm: Einstellungen für
// den Teil Farmen (Schlüssel wie FARM in src/farm.js, dazu charakter) oder false; farmDaten: liest die Fundorte.
export async function analyse({
  db, jetzt = Math.floor(Date.now() / 1000), tage = 91, maxJeHaus = 200, haeuser = HAEUSER, wenigDaten = false, ohneClaude = false, trocken = false,
  client = null, modell = MODELL, maxKosten = 0.6, monatMax = 10, farm = {}, farmDaten = farmDatei, log = () => {},
}) {
  if (!trocken) for (const sql of SCHEMA) db.exec(sql);
  const houses = db.prepare("SELECT id, key, kind FROM houses ORDER BY kind <> 'Neutral', key").all().filter((h) => haeuser.includes(h.kind));
  if (!houses.length) throw new Error(`Keins der Häuser ${haeuser.join(", ")} in der Datenbank`);
  const letzte = db.prepare("SELECT max(at) AS at FROM scans").get().at;
  if (!letzte) throw new Error("Keine Scans in der Datenbank");
  const von = letzte - tage * TAG;
  const bisTag = berlinZeit(letzte).tag;
  const items = new Set([...waehleGegenstaende(db, { bisTag, houses, maxJeHaus }), ...waehleSpannen(db, { bisTag, houses })]);
  log(`${items.size} Gegenstände, ${houses.length} Häuser, ab ${new Date(von * 1000).toISOString().slice(0, 10)}`);

  // Fürs Farmen ein eigener, kurzer Verlauf mit anderen Gegenständen: im eigenen Fraktionshaus (dem ersten der Liste) und
  // im neutralen. So bleiben Auswahl und Kennzahlen der Muster, wie sie sind.
  const { charakter = CHARAKTER, ...einstellungen } = farm || {};
  const farmGescheitert = (grund) => ({ status: "fehler", kosten: 0, grund, charakter, bergbau: einstellungen.bergbau ?? FARM.bergbau, gegenstaende: 0, plaetze: 0 });
  let fundorte = null, farmItems = null, farmLauf = null, farmMuster = [];
  if (farm) {
    try {
      const f = farmDaten();
      farmItems = farmGegenstaende(f);
      fundorte = f;
    } catch (err) {
      // Eine Zeile in korrekturen.json, die nicht passt, nennt sich in der Meldung selbst: Die soll man auch lesen können.
      const grund = `Fundorte nicht lesbar, ${err?.code || String(err?.message || err?.name || "Fehler").slice(0, 200)}`;
      log(`Farmen fällt aus: ${grund}`);
      farmLauf = farmGescheitert(grund);
    }
  }
  const eigenes = haeuser.find((h) => h !== "Neutral");
  const farmHaus = (h) => fundorte && (h.kind === "Neutral" || h.kind === eigenes);
  // Die Scans je Haus der Reihe nach; jeder wird gelesen und gleich wieder vergessen (je etwa 300 KB).
  const verlaeufe = [], farmVerlaeufe = [];
  let scans = 0;
  const st = db.prepare("SELECT at, data FROM scans WHERE house = ? AND at >= ? ORDER BY at");
  for (const h of houses) {
    const v = new Verlauf(h, items), fv = farmHaus(h) ? new Verlauf(h, farmItems) : null;
    for (const row of st.iterate(h.id, von)) {
      let scan;
      try {
        scan = JSON.parse(row.data);
      } catch {
        continue;
      }
      if (v.add(scan)) scans++;
      if (fv && row.at >= letzte - FARM_TAGE * TAG) fv.add(scan);
    }
    if (v.scans) verlaeufe.push(v);
    if (fv?.scans) farmVerlaeufe.push(fv);
  }
  farmVerlaeufe.sort((a, b) => (a.house.kind === "Neutral") - (b.house.kind === "Neutral"));
  const tageMitDaten = new Set(verlaeufe.flatMap((v) => v.tag)).size;
  const erster = verlaeufe.length ? Math.min(...verlaeufe.map((v) => v.at[0])) : letzte;
  const k = kandidaten(verlaeufe, wenigDaten ? WENIG_DATEN : {});
  const markt = marktTage(verlaeufe);
  log(`${scans} Scans, ${tageMitDaten} Tage: ${k.gefunden} Kandidaten, ${k.nachFilter} nach Filtern, ${k.kandidaten.length} ausgewählt`);

  const namen = new Map();
  if (k.kandidaten.length) {
    const ids = [...new Set(k.kandidaten.map((c) => c.item))];
    for (const r of db.prepare(`SELECT id, name FROM items WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids)) namen.set(r.id, r.name);
  }
  const frueher = fruehereUrteile(db);
  for (const c of k.kandidaten) {
    if (frueher.urteile.has(c.id)) c.frueher = frueher.urteile.get(c.id);
    if (frueher.laeufe) c.gesehen = `${frueher.gesehen.get(c.id) || 0} von ${frueher.laeufe}`;
  }
  const trend = marktTrend(verlaeufe);
  const kontext = {
    von: erster, bis: letzte, tage: tageMitDaten, scans,
    haeuser: verlaeufe.map((v) => ({ id: v.house.id, haus: v.house.kind, scans: v.scans })),
    gebuehr: Object.fromEntries(verlaeufe.map((v) => [v.house.kind, GEBUEHR[v.house.kind]])),
    trend,
    marktTage: markt.slice(-10).map((m) => ({ ...m, datum: new Date(m.tag * TAG * 1000).toISOString().slice(0, 10), wochentag: wochentagName((((m.tag + 3) % 7) + 7) % 7) })),
  };

  let claude = null;
  const bisher = kostenBisher(db, jetzt);
  if (!k.kandidaten.length) {
    claude = { status: "keine", kosten: 0 };
  } else if (ohneClaude) {
    claude = { status: "ohne-claude", kosten: 0 };
  } else {
    try {
      client = client ?? (await echterClient());
      claude = await bewerten({ client, kandidaten: k.kandidaten, kontext, namen, modell, maxKosten, monatMax, bisher, nurZaehlen: trocken, log });
    } catch (err) {
      // Vor dem Aufruf (SDK fehlt, kein Zugang beim Zählen): nichts geschickt, nichts berechnet.
      claude = { status: "fehler", modell, kosten: 0, grund: fehlerGrund(err) };
    }
  }
  log(`Claude: ${claude.status}${claude.grund ? ` (${claude.grund})` : ""}${claude.kosten ? `, ${claude.kosten.toFixed(4)} $` : ""}`);

  // Kandidaten mit Claudes Urteil (soweit es eins gibt), sortiert nach Claudes Rang, dann nach dem eigenen Platz.
  const urteil = new Map((claude.ergebnis?.bewertungen ?? []).map((b) => [b.id, b]));
  const muster = k.kandidaten.map((c) => {
    const { id, art, house, item, platz, ...daten } = c;
    const b = urteil.get(id);
    return { id, art, house, item, name: namen.get(item) ?? null, platz, urteil: b?.urteil ?? null, rang: b?.rang ?? null,
      titel: null, erklaerung: b?.einschaetzung ?? null, handlung: null, risiko: b?.risiko ?? null, daten };
  }).sort((a, b) => (a.rang ?? 1e9) - (b.rang ?? 1e9) || a.platz - b.platz);

  // Farmen: eigene Kandidaten, eigener Aufruf aus dem, was vom Budget dieses Laufs übrig ist. Geht dabei etwas schief, bleiben die
  // Muster davon unberührt; ihr Aufruf ist schon bezahlt.
  if (fundorte) try {
    const farmNamen = new Map(db.prepare("SELECT id, name FROM items WHERE name IS NOT NULL").all().filter((r) => fundorte.items.has(r.id)).map((r) => [r.id, r.name]));
    const f = farmKandidaten(farmVerlaeufe, fundorte, einstellungen, farmNamen);
    log(`Farmen: ${f.gegenstaende} verkäufliche Gegenstände, ${f.plaetze} Plätze, ${f.kandidaten.length} ausgewählt`);
    for (const c of f.kandidaten) if (frueher.urteile.has(c.id)) c.frueher = frueher.urteile.get(c.id);
    let c2;
    if (!f.kandidaten.length) c2 = { status: "keine", kosten: 0 };
    else if (ohneClaude) c2 = { status: "ohne-claude", kosten: 0 };
    else {
      try {
        client = client ?? (await echterClient());
        c2 = await bewerten({ client, aufgabe: FARM_AUFGABE, kandidaten: f.kandidaten, namen: farmNamen, modell, monatMax, nurZaehlen: trocken, log,
          kontext: { charakter, bergbau: einstellungen.bergbau ?? FARM.bergbau, haeuser: farmVerlaeufe.map((v) => v.house.kind), gebuehr: kontext.gebuehr, trend },
          bisher: bisher + (claude.kosten ?? 0), maxKosten: maxKosten - (claude.kosten ?? 0) });
      } catch (err) {
        c2 = { status: "fehler", modell, kosten: 0, grund: fehlerGrund(err) };
      }
    }
    log(`Claude zum Farmen: ${c2.status}${c2.grund ? ` (${c2.grund})` : ""}${c2.kosten ? `, ${c2.kosten.toFixed(4)} $` : ""}`);
    const meinung = new Map((c2.ergebnis?.bewertungen ?? []).map((b) => [b.id, b]));
    farmMuster = f.kandidaten.map((c) => {
      const { id, art, house, item, platz, name, ...daten } = c, b = meinung.get(id);
      return { id, art, house, item, name, platz, urteil: b?.urteil ?? null, rang: b?.rang ?? null, titel: null, erklaerung: b?.einschaetzung ?? null,
        handlung: b?.tipp || null, risiko: b?.risiko ?? null, daten: { ...daten, name, ort: b?.ort ?? 0 } };
    }).sort((a, b) => (a.rang ?? 1e9) - (b.rang ?? 1e9) || a.platz - b.platz);
    farmLauf = { ...c2, ergebnis: undefined, zusammenfassung: c2.ergebnis?.zusammenfassung ?? null, charakter, stand: fundorte.stand,
      stufe: einstellungen.stufe ?? FARM.stufe, bergbau: einstellungen.bergbau ?? FARM.bergbau, gegenstaende: f.gegenstaende, plaetze: f.plaetze };
  } catch (err) {
    log(`Farmen: Rechnung gescheitert (${fehlerGrund(err)})`);
    farmMuster = [];
    farmLauf = farmGescheitert(`Rechnung gescheitert, ${fehlerGrund(err)}`);
  }
  const gefragt = [claude, farmLauf].find((c) => c && c.status !== "keine" && c.status !== "ohne-claude" && c.modell);
  const summe = (feld) => (claude.usage || farmLauf?.usage ? (claude.usage?.[feld] ?? 0) + (farmLauf?.usage?.[feld] ?? 0) : null);

  const info = {
    gegenstaende: items.size, gefunden: k.gefunden, nachFilter: k.nachFilter, weg: k.weg, gesendet: claude.gesendet ?? 0,
    schlimmsterFall: claude.schlimmsterFall ?? null, grund: claude.grund ?? null, bisher, monatMax, maxKosten,
    farm: farmLauf ?? undefined, kostenGeschaetzt: claude.kostenGeschaetzt || farmLauf?.kostenGeschaetzt || undefined, wenigDaten: wenigDaten || undefined, marktTage: kontext.marktTage, trend,
    versuche: claude.versuche, tage: tageMitDaten, haeuser: verlaeufe.map((v) => v.house.kind),
    wochentagAb: tageMitDaten < (wenigDaten ? WENIG_DATEN : STANDARD).wochentagTage ? (wenigDaten ? WENIG_DATEN : STANDARD).wochentagTage : undefined,
  };
  const lauf = {
    at: jetzt, von: erster, bis: letzte, scans, status: claude.status, modell: gefragt ? gefragt.modell ?? modell : null,
    kosten: (claude.kosten ?? 0) + (farmLauf?.kosten ?? 0), tokens_ein: summe("ein"), tokens_aus: summe("aus"),
    zusammenfassung: claude.ergebnis?.zusammenfassung ?? null, pruefen: [], info,
  };
  const alle = [...muster, ...farmMuster];
  if (!trocken) lauf.id = speichern(db, lauf, alle);
  return { lauf, muster: alle, claude };
}

// Schreibt einen Lauf in einer Transaktion und räumt alte Läufe weg. Gibt die id des Laufs zurück.
export function speichern(db, lauf, muster) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = db.prepare(`INSERT INTO muster_laeufe (at, von, bis, scans, status, modell, kosten, tokens_ein, tokens_aus, zusammenfassung, pruefen, info)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(lauf.at, lauf.von, lauf.bis, lauf.scans, lauf.status, lauf.modell, lauf.kosten,
      lauf.tokens_ein, lauf.tokens_aus, lauf.zusammenfassung, JSON.stringify(lauf.pruefen), JSON.stringify(lauf.info));
    const id = Number(r.lastInsertRowid);
    const ins = db.prepare(`INSERT INTO muster (lauf, id, art, house, item, platz, urteil, rang, titel, erklaerung, handlung, risiko, daten)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const m of muster) {
      ins.run(id, m.id, m.art, m.house, m.item, m.platz, m.urteil, m.rang, m.titel, m.erklaerung, m.handlung, m.risiko, JSON.stringify(m.daten));
    }
    // Läufe der letzten 31 Tage bleiben immer: Aus ihnen kommen die Kosten fürs Monatsbudget (kostenBisher).
    const alt = `SELECT id FROM muster_laeufe WHERE at < ? AND id NOT IN (SELECT id FROM muster_laeufe ORDER BY id DESC LIMIT ${BEHALTEN_LAEUFE})`;
    db.prepare(`DELETE FROM muster WHERE lauf IN (${alt})`).run(lauf.at - 31 * TAG);
    db.prepare(`DELETE FROM muster_laeufe WHERE id IN (${alt})`).run(lauf.at - 31 * TAG);
    db.exec("COMMIT");
    return id;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Bericht
// ---------------------------------------------------------------------------
export function geld(c) {
  if (!Number.isFinite(c)) return "–";
  const neg = c < 0 ? "−" : "";
  c = Math.round(Math.abs(c));
  const g = Math.floor(c / 10000), s = Math.floor((c % 10000) / 100), k = c % 100;
  return neg + [g ? `${g}g` : "", s ? `${s}s` : "", k || (!g && !s) ? `${k}c` : ""].filter(Boolean).join(" ");
}
const prozent = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)} %` : "–");
const HAUS = { Alliance: "Allianz", Horde: "Horde", Neutral: "neutral" };
const datum = (at) => new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", dateStyle: "medium", timeStyle: "short" }).format(new Date(at * 1000));
const zweistellig = (h) => `${String(h).padStart(2, "0")} Uhr`;

// Die Regel als Satz, für den Bericht (public/app.js hat dieselbe). einbruch und nachfrage gibt es nur noch in alten Läufen.
export function regelText(m) {
  const d = m.daten, r = d.regel, haus = HAUS[d.haus] ?? d.haus;
  switch (m.art) {
    case "haeuser": return `${HAUS[r.kaufHaus]} kaufen, ${HAUS[r.verkaufHaus]} verkaufen (Spanne an ${prozent(d.traegt)} der Tage)`;
    case "grenze": return `${haus}: bis ${geld(d.preise.kaufenBis)} kaufen, ab ${geld(r.verkaufAb)} verkaufen`;
    case "wochentag": return `${haus}: ${r.kauf} kaufen, ${r.verkauf} verkaufen`;
    case "uhrzeit": return r.kaufBis == null ? `${haus}: um ${zweistellig(r.kaufStunde)} kaufen, um ${zweistellig(r.verkaufStunde)} verkaufen`
      : `${haus}: ${r.kaufStunde}–${r.kaufBis} Uhr kaufen, ${r.verkaufStunde}–${r.verkaufBis} Uhr verkaufen`;
    case "einbruch": return `${haus}: unter ${prozent(r.unter)} des Üblichen kaufen, nach 24–48 Stunden verkaufen (${d.einbrueche} Einbrüche)`;
    case "nachfrage": return `${haus}: ${prozent(r.anteil)} der Käufe zwischen ${zweistellig(r.vonStunde)} und ${zweistellig(r.bisStunde)}`;
    default: return m.art;
  }
}
const WEG = { duennerMarkt: "zu dünner Markt", zuWenigEffekt: "unter 10 % Vorteil", zuWenigHandel: "zu selten", verlustImBacktest: "Verlust im Backtest",
  zuletztVerlust: "zuletzt Verlust", zuWenigGold: "zu wenig Gold" };

const zahlText = (n) => new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 }).format(n);
// Ein Farmplatz als Satz, für den Bericht (die Seite zeigt dasselbe, farmPlatz in public/app.js).
const DROPRATE = { gezaehlt: "selbst gezählt", quelle: "geprüft", strittig: "strittig, kleinerer Wert gerechnet" };
export function platzText(p) {
  const stufen = (k) => (k.min === k.max ? `Stufe ${k.min}` : `Stufe ${k.min}–${k.max}`);
  const was = p.art === "bergbau" ? `Bergbaurunde von etwa ${p.minuten} Minuten (${p.vorkommen.map((v) => `${v.name} ${v.jeStunde}/Std.`).join(", ")})`
    : `${p.kreaturen.map((k) => `${k.name} (${stufen(k)})`).join(", ")}, etwa ${p.anzahl} dort`;
  return `${p.zone}${p.grenzt ? ` oder ${p.grenzt}` : ""}, ${p.lage}${p.x != null ? ` (${p.x}, ${p.y})` : ""}: ${was}; ${zahlText(p.jeStunde)} Stück je Stunde für ${geld(p.gold)}, alles zusammen etwa ${geld(p.gesamt)} je Stunde; Absatz nach ${zahlText(p.stunden)} Std. erreicht${p.art !== "bergbau" && p.geprueft !== undefined ? `; Droprate ${DROPRATE[p.geprueft] ?? "ungeprüft (Classic-Wert)"}` : ""}`;
}
function farmBericht(i, farmen) {
  const f = i.farm, z = ["## Farmen", ""];
  z.push(`Für: ${f.charakter}, ${f.bergbau ? `Bergbau ${f.bergbau}` : "ohne Bergbau"}. ${f.gegenstaende} verkäufliche Gegenstände an ${f.plaetze} Plätzen geprüft. Claude: ${f.status}${f.grund ? ` (${f.grund})` : ""}${f.schlimmsterFall ? `, schlimmstenfalls ${f.schlimmsterFall.toFixed(3)} $` : ""}.`, "");
  if (f.zusammenfassung) z.push(f.zusammenfassung, "");
  if (!farmen.length) z.push("Nichts, das sich lohnt.", "");
  farmen.forEach((m, n) => {
    const d = m.daten, l = d.liquiditaet;
    z.push(`### ${n + 1}. ${m.name}${m.urteil ? ` (${m.urteil})` : ""}`, "");
    z.push(`- Verkauf ${HAUS[d.haus]} um ${geld(d.preis)}, ${l.angebote} Angebote${l.wegProTag != null ? `, etwa ${l.wegProTag} Stück je Tag weg` : ""}; Händler ${geld(d.haendler)}`);
    d.plaetze.forEach((p, k) => z.push(`- ${k === d.ort ? "**Platz:** " : "Auch: "}${platzText(p)}${p.dazu.length ? `. Dazu ${p.dazu.map((x) => `${x.name} ${zahlText(x.jeStunde)}/Std.`).join(", ")}` : ""}`));
    if (m.erklaerung) z.push(`- ${m.erklaerung}`);
    if (d.hinweis) z.push(`- Hinweis: ${d.hinweis}`);
    if (m.handlung) z.push(`- Tipp: ${m.handlung}`);
    if (m.risiko) z.push(`- Risiko: ${m.risiko}`);
    z.push("");
  });
  return z;
}

export function bericht({ lauf, muster: alle }) {
  const i = lauf.info, z = [], muster = alle.filter((m) => m.art !== "farm");
  z.push(`# Musterauswertung ${datum(lauf.at)}`, "");
  z.push(`Daten: ${datum(lauf.von)} bis ${datum(lauf.bis)} (${i.tage} Tage mit Daten, ${lauf.scans} Scans), ${i.gegenstaende} Gegenstände angesehen.`);
  z.push(`Kandidaten: ${i.gefunden} gefunden, ${i.nachFilter} nach Filtern (weg: ${Object.entries(i.weg).map(([k, n]) => `${n} ${WEG[k] ?? k}`).join(", ")}), ${muster.length} ausgewählt.`);
  if (i.trend?.length) z.push(`Markt in einer Woche: ${i.trend.map((t) => `${HAUS[t.haus]} ${prozent(t.woche)}`).join(", ")}.`);
  const kosten = lauf.status === "trocken"
    ? `Trocken: nichts geschickt. Schlimmstenfalls ${i.schlimmsterFall?.toFixed(3)} $ für ${i.gesendet} Kandidaten`
    : lauf.modell ? `Claude (${lauf.modell}): ${lauf.status}, ${lauf.kosten.toFixed(3)} $${i.schlimmsterFall ? ` (schlimmstenfalls ${i.schlimmsterFall.toFixed(3)} $)` : ""}` : `Ohne Claude (${lauf.status})`;
  z.push(`${kosten}; in den letzten 30 Tagen ${i.bisher.toFixed(2)} $ von ${i.monatMax} $.${i.grund ? ` Grund: ${i.grund}.` : ""}`, "");
  if (lauf.zusammenfassung) z.push("## Zusammenfassung", "", lauf.zusammenfassung, "");
  z.push("## Muster", "");
  if (!muster.length) z.push("Keine.", "");
  muster.forEach((m, n) => {
    const d = m.daten, bt = d.backtest, l = d.liquiditaet;
    z.push(`### ${n + 1}. ${`${m.name ?? `Gegenstand ${m.item}`}: ${m.art}`}${m.urteil ? ` (${m.urteil})` : ""}`, "");
    z.push(`- ${m.name ?? m.item} (${m.item}) · ${regelText(m)}`);
    z.push(`- Kaufen bis ${geld(d.preise.kaufenBis)}, verkaufen ${m.art === "grenze" ? `ab ${geld(d.regel.verkaufAb)}` : `um ${geld(d.preise.verkaufen)}`}, üblich am Kaufort ${geld(d.preise.ueblich)}; Vorteil nach Gebühr ${prozent(d.effekt)}, ${d.tage} Tage`);
    z.push(`- Backtest (walk-forward): ${bt.handel} Käufe, ${bt.gewonnen} mit Gewinn, im Schnitt ${geld(bt.schnittGewinn)} je Stück nach Gebühr (${prozent(bt.schnittRendite)}, letzte 7 Tage ${prozent(bt.zuletzt.schnittRendite)})`);
    if (d.erreicht) z.push(`- Grenze an ${d.erreicht.tage} von ${d.erreicht.von} Tagen erreicht, etwa ${d.erreicht.stunden} Stunden am Stück; verkauft nach etwa ${d.haltenTage} Tagen`);
    const menge = (x) => `${x.stueck} Stück in ${x.angebote} Angeboten${x.wegProTag != null ? `, etwa ${x.wegProTag} Stück je Tag weg` : ""}`;
    const lv = m.art === "haeuser" ? d.liquiditaetVerkauf : null;
    z.push(lv ? `- Menge: im Kaufhaus ${menge(l)}; im Verkaufshaus ${menge(lv)}` : `- Menge: ${menge(l)}`);
    if (m.erklaerung) z.push(`- ${m.erklaerung}`);
    if (m.risiko) z.push(`- Risiko: ${m.risiko}`);
    z.push("");
  });
  if (i.farm) z.push(...farmBericht(i, alle.filter((m) => m.art === "farm")));
  if (i.marktTage?.length) z.push("## Marktweite Tage", "", ...i.marktTage.map((m) => `- ${m.datum} (${m.wochentag}), ${HAUS[m.haus]}: ${prozent(m.abweichung)} (${m.gegenstaende} Gegenstände)`), "");
  return z.join("\n");
}

// ---------------------------------------------------------------------------
// Aufruf von der Kommandozeile
// ---------------------------------------------------------------------------
const hausListe = (text) => String(text ?? "").split(",").map((x) => x.trim()).filter(Boolean);
export function parseArgs(argv, env = process.env) {
  const o = {
    db: env.DB_PATH || "/var/lib/wow-auktionen/auktionen.db", tage: zahl(env.MUSTER_TAGE, 91), maxJeHaus: 200,
    haeuser: hausListe(env.MUSTER_HAEUSER).length ? hausListe(env.MUSTER_HAEUSER) : HAEUSER,
    wenigDaten: false, ohneClaude: false, trocken: false, bericht: null, json: null,
    modell: env.MUSTER_MODELL || MODELL, maxKosten: zahl(env.MUSTER_MAX_KOSTEN, 0.6), monatMax: zahl(env.MUSTER_MONAT_MAX, 10),
    farm: /^(aus|0|nein)$/i.test(env.MUSTER_FARM ?? "") ? false
      : { stufe: zahl(env.MUSTER_FARM_STUFE, FARM.stufe), bergbau: zahl(env.MUSTER_FARM_BERGBAU, FARM.bergbau), charakter: env.MUSTER_FARM_CHARAKTER || CHARAKTER },
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], wert = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} braucht einen Wert`);
      return argv[++i];
    };
    if (a === "--db") o.db = wert();
    else if (a === "--tage") o.tage = zahl(wert(), NaN);
    else if (a === "--max-gegenstaende") o.maxJeHaus = zahl(wert(), NaN);
    else if (a === "--haeuser") o.haeuser = hausListe(wert());
    else if (a === "--wenig-daten") o.wenigDaten = true;
    else if (a === "--ohne-claude") o.ohneClaude = true;
    else if (a === "--ohne-farmen") o.farm = false;
    else if (a === "--trocken") o.trocken = true;
    else if (a === "--bericht") o.bericht = wert();
    else if (a === "--json") o.json = wert();
    else throw new Error(`Unbekannter Schalter ${a}`);
  }
  if (!(o.tage >= 1) || !(o.maxJeHaus >= 1)) throw new Error("--tage und --max-gegenstaende brauchen eine Zahl ab 1");
  const fremd = o.haeuser.find((h) => !(h in GEBUEHR));
  if (fremd !== undefined || !o.haeuser.length) throw new Error(`MUSTER_HAEUSER/--haeuser: ${fremd ?? "leer"} (erlaubt: ${Object.keys(GEBUEHR).join(", ")})`);
  if (!PREISE[o.modell]) throw new Error(`MUSTER_MODELL ${o.modell}: kein Preis hinterlegt (${Object.keys(PREISE).join(", ")})`);
  return o;
}

// Für --trocken ohne Zugang: die Eingabe grob schätzen (etwa 3 Zeichen je Token bei JSON mit Zahlen) statt zu zählen.
const schaetzer = { messages: { countTokens: async (p) => ({ input_tokens: Math.ceil(JSON.stringify(p).length / 3) }) } };

async function main() {
  // (o.db ist der Pfad: nicht mit in analyse geben, dort heißt db die offene Datenbank.)
  const { db: pfad, ...o } = parseArgs(process.argv.slice(2));
  const db = new DatabaseSync(pfad);
  db.exec("PRAGMA busy_timeout = 10000");
  const log = (t) => console.log(t);
  let client = null;
  if (o.trocken && !o.ohneClaude) {
    try {
      client = await echterClient();
      await client.messages.countTokens({ model: o.modell, messages: [{ role: "user", content: "Test" }] });
    } catch (err) {
      log(`Token zählen über die API ging nicht (${err?.status ? `HTTP ${err.status}` : err?.name || "Fehler"}); die Eingabe wird geschätzt.`);
      client = schaetzer;
    }
  }
  const ergebnis = await analyse({ db, ...o, client, log });
  db.close();
  if (o.bericht) writeFileSync(o.bericht, bericht(ergebnis));
  if (o.json) writeFileSync(o.json, JSON.stringify({ lauf: ergebnis.lauf, muster: ergebnis.muster }, null, 1));
  if (ergebnis.lauf.id) log(`Lauf ${ergebnis.lauf.id} gespeichert: ${ergebnis.muster.length} Muster`);
  if (ergebnis.claude.status === "fehler" || ergebnis.lauf.info.farm?.status === "fehler") process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(`Musterauswertung: ${err?.message || err}`);
    process.exitCode = 1;
  });
}

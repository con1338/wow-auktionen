// Farmen, der rechnende Teil: Welche Gegenstände bekommt man in der offenen Welt leicht zusammen und im Auktionshaus
// auch wieder los? Bringt die Fundorte (farmdaten/farmdaten.json) mit den Preisen und Verkäufen der letzten Tage
// zusammen. Ohne Ein- und Ausgabe; scripts/muster-analyse.mjs ruft es auf und lässt Claude die Kandidaten beurteilen.
//
// Ein Platz ist ein Lager von Kreaturen (samt den Nachbarn im Umkreis von NACHBAR Yards) oder eine Bergbaurunde durch eine
// Zone. Das Zeitmodell ist das aus conUIs Gold-Farm-Guide: 20 s je Kampf bei gleicher Stufe, je Stufe darunter 8 %
// weniger, ein Viertel dazu zum Erholen, 5 s Beute, dann der Weg zur nächsten Kreatur. Es ist vorsichtig: Wer mehrere
// zugleich bekämpft, schafft mehr, solange genug nachkommen.
//
// Was die Rechnung nicht kennt: andere Spieler am selben Platz, Fähigkeiten der Kreaturen, und ob WoW: Forever dort etwas
// geändert hat (die Fundorte sind Werte aus Classic). Was jemand nachgeprüft hat, steht in farmdaten/korrekturen.json und
// geht vor; jeder Platz sagt dazu, wie sicher seine Droprate ist (siehe pruefe). Kräuter und Leder fehlen, sie brauchen
// den passenden Beruf.

import { GEBUEHR, median, tagesMedian, liquiditaet, zuletztMedian, frisch, erloes } from "./muster.js";

export const FARM = {
  stufe: 60,
  bergbau: 300, // Fertigkeit; 0 = kein Bergbau
  tempo: 11.2, // Yards je Sekunde beim Reiten (60 %)
  minTage: 3, // so viele Tage mit Preisen braucht ein Gegenstand
  minAngebote: 3,
  minUmsatz: 10, // Stück weg je Tag; darunter bleibt man darauf sitzen
  anteil: 0.2, // so viel vom Umsatz eines Tages traut die Rechnung einem Verkäufer zu
  minJeStunde: 0.5, // seltener ist Glück und zählt nicht mit
  minGlueck: 50000, // Kupfer: ab diesem Preis steht so ein seltener Fund beim Platz dabei
  minGewinn: 10000, // Kupfer, die der Gegenstand im Auktionshaus je Stunde mehr bringen muss als beim Händler
  minAnteil: 0.2, // … und mindestens so viel von allem, was der Platz bringt
  maxKandidaten: 16,
  maxPlaetze: 3, // je Gegenstand
  maxJePlatz: 2, // so viele Gegenstände mit demselben besten Platz kommen zuerst dran; weitere nur, wenn noch frei ist
};
const NACHBAR = 120; // Yards zwischen den Mitten zweier Lager, die man zusammen abfarmt
const RESPAWN = 300, ABSTEIGEN = 4, ABBAUEN = 4, UMWEG = 1.2, IM_FELD = 90; // Bergbau: Sekunden, Sekunden, Sekunden, Faktor, Yards
const RUNDE_MAX = 900; // Sekunden
// Beute mit einer Bedingung, die in den Fundorten nicht steht: Die sieben Arten E'ko in Winterquell. Als Beifang zählt sie nicht
// mit, sie steht nur dabei; wer sie selbst farmen will, bekommt sie mitgerechnet und die Bedingung dazu.
const EKO = "Fällt in Classic nur, wenn man den Behälter von Mau'ari im Gepäck hat (Quest in Ewige Warte, Winterquell).";
const HINWEIS = new Map([12430, 12431, 12432, 12433, 12434, 12435, 12436].map((id) => [id, EKO]));

const rund = (v, n = 0) => Math.round(v * 10 ** n) / 10 ** n;

// Die Datei in Objekte umsetzen. korrekturen: farmdaten/korrekturen.json, die nachgeprüften Dropraten (siehe pruefe).
export function ladeDaten(roh, korrekturen = null) {
  const items = new Map(Object.entries(roh.items).map(([id, [name, haendler, qualitaet]]) => [Number(id), { name, haendler, qualitaet }]));
  const paare = (a) => { const out = []; for (let i = 0; i < a.length; i += 2) out.push([a[i], a[i + 1]]); return out; };
  const daten = {
    stand: roh.stand, zonen: roh.zonen, items,
    kreaturen: roh.kreaturen.map(([npc, name, min, max, zone, grenzt, lage, x, y, karte, nord, west, anzahl, zurueck, weg, neutral, kupfer, beute]) => (
      { npc, name, min, max, zone, grenzt, lage, x, y, karte, nord, west, anzahl, zurueck, weg, neutral: !!neutral, kupfer, beute: paare(beute), geprueft: new Map() })),
    erze: Object.fromEntries(Object.entries(roh.erze).map(([k, e]) => [k, { ...e, beute: paare(e.beute) }])),
    adern: roh.adern.map(([zone, lage, x, y, karte, nord, west, stellen, je]) => ({ zone, lage, x, y, karte, nord, west, stellen, je: paare(je).map(([i, n]) => [roh.erzarten[i], n / 100]) })),
  };
  return korrekturen ? pruefe(daten, korrekturen) : daten;
}
// Die Fundorte sind Werte aus Classic, und gerade die Dropraten stimmen auf WoW: Forever nicht immer (Elementarluft in Desolace:
// 80 % in der Datenbank, im Spiel gezählt 1 auf etwa 20 Elementare). korrekturen.beute nennt die Paare aus Kreatur und
// Gegenstand, die jemand nachgeprüft hat: [npc, item, rate, quelle]. rate ist die Stückzahl je Kreatur, die stattdessen
// gilt, oder null, wenn der Wert der Datenbank bleibt; quelle ein Schlüssel aus korrekturen.quellen. Zwei Schlüssel haben
// eine feste Bedeutung, jeder andere heißt "von den Zählungen gedeckt". Ein Paar, das es in den Fundorten nicht gibt, ist
// ein Fehler: So fällt auf, wenn ein neuer Datenstand die Liste überholt. Wie die Raten zustande kommen, steht in
// farmdaten/README.md; korrekturen.zaehlungen hält fest, worauf eine eigene Zählung steht, und wird hier nicht gelesen.
export const GEZAEHLT = "gezaehlt"; // im Spiel selbst gezählt; gilt vor jeder anderen Quelle
export const STRITTIG = "strittig"; // die Zählungen widersprechen sich; rate ist die kleinere
export function pruefe(daten, korrekturen) {
  const npcs = new Map(daten.kreaturen.map((k) => [k.npc, k]));
  let geaendert = 0;
  for (const [npc, item, rate, quelle] of korrekturen.beute) {
    const k = npcs.get(npc), paar = k?.beute.find(([id]) => id === item);
    if (!paar) throw new Error(`korrekturen: Kreatur ${npc} lässt Gegenstand ${item} in den Fundorten nicht fallen`);
    if (!(rate === null || (typeof rate === "number" && rate > 0 && rate <= 50)) || !Object.hasOwn(korrekturen.quellen, quelle)) throw new Error(`korrekturen: Kreatur ${npc}, Gegenstand ${item}: Rate oder Quelle ungültig`);
    if (k.geprueft.has(item)) throw new Error(`korrekturen: Kreatur ${npc}, Gegenstand ${item} steht doppelt`);
    if (rate !== null) { paar[1] = rate; geaendert++; }
    k.geprueft.set(item, quelle);
  }
  const anzahl = (q) => korrekturen.beute.filter((z) => z[3] === q).length;
  daten.stand = { ...daten.stand, geprueft: { am: korrekturen.stand, paare: korrekturen.beute.length, geaendert, gezaehlt: anzahl(GEZAEHLT), strittig: anzahl(STRITTIG) } };
  return daten;
}
// Alle Gegenstände, die ein Platz hergibt (für die Auswahl beim Lesen der Scans).
export const farmGegenstaende = (daten) => new Set(daten.items.keys());

// Preis und Absatz eines Gegenstands in einem Haus, oder null, wenn es dort keinen brauchbaren Preis gibt. Gerechnet wird
// mit dem kleineren Median aus 3 und 7 Tagen: Eine Spitze von gestern ist beim Verkaufen vorbei. sicher: Es sind genug
// Angebote da, und es geht genug weg; nur dann zählt der Preis in der Rechnung.
export function marktwert(v, reihe, o = FARM) {
  const tm = tagesMedian(v, reihe);
  if (tm.size < o.minTage || !frisch(v, tm)) return null;
  const l = liquiditaet(v, reihe), woche = zuletztMedian(tm, 7);
  const preis = Math.round(Math.min(zuletztMedian(tm, 3), woche));
  if (!(preis > 0)) return null;
  const netto = erloes(preis, GEBUEHR[v.house.kind] ?? 0.05);
  // Ohne flow ein Zehntel der Stücke, die gerade stehen.
  const absatz = Math.max(1, Math.round(l.wegProTag != null ? l.wegProTag * o.anteil : l.stueck * 0.1));
  const sicher = l.angebote >= o.minAngebote && !(l.wegProTag != null && l.wegProTag < o.minUmsatz);
  return { house: v.house.id, haus: v.house.kind, preis, woche: Math.round(woche), netto, absatz, sicher, liquiditaet: l };
}
// Je Gegenstand das Haus, in dem ein Farmer am meisten dafür bekommt; eins, in dem er sicher zu verkaufen ist, geht vor.
// Das erste Haus der Liste ist das eigene; ein anderes zählt nur, wenn es mindestens 15 % mehr bringt (der Weg kostet Zeit).
export function maerkte(verlaeufe, daten, o = FARM) {
  const out = new Map();
  for (const id of daten.items.keys()) {
    let best = null;
    for (const v of verlaeufe) {
      const reihe = v.scans && v.reihen.get(id), m = reihe ? marktwert(v, reihe, o) : null;
      if (!m || m.netto <= daten.items.get(id).haendler) continue;
      if (!best || (m.sicher && !best.sicher) || (m.sicher === best.sicher && m.netto > best.netto * 1.15)) best = m;
    }
    if (best) out.set(id, best);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Was ein Platz je Stunde bringt
// ---------------------------------------------------------------------------
// stueck: Map Gegenstand → Stück je Stunde; kupfer: Münzen und alles, was nur der Händler nimmt. Verkauft wird je Tag
// höchstens der eigene Absatz, der Rest geht zum Händler. glueck: seltene oder schwer verkäufliche, aber teure Funde; sie
// zählen nur mit dem Händlerpreis, sonst stünde vorn, wer auf ein einzelnes Rezept hofft. bedingt: Beute mit einer Bedingung
// (HINWEIS), nicht in der Summe.
function ertrag(stueck, kupfer, markt, daten, o) {
  const posten = [], glueck = [], bedingt = [];
  let summe = kupfer;
  for (const [id, n] of stueck) {
    const m = markt.get(id), haendler = daten.items.get(id)?.haendler ?? 0;
    if (!m || !m.sicher || n < o.minJeStunde) {
      summe += n * haendler;
      if (m && m.preis >= o.minGlueck && n * m.netto >= o.minGewinn && !HINWEIS.has(id)) glueck.push({ item: id, stueck: n, wert: n * m.netto });
      continue;
    }
    const verkauft = Math.min(n, m.absatz), gold = verkauft * m.netto + (n - verkauft) * haendler;
    if (!HINWEIS.has(id)) summe += gold;
    (HINWEIS.has(id) ? bedingt : posten).push({ item: id, stueck: n, verkauft, gold, mehr: verkauft * (m.netto - haendler) });
  }
  return { summe, posten: posten.sort((a, b) => b.gold - a.gold), bedingt: bedingt.sort((a, b) => b.gold - a.gold), glueck: glueck.sort((a, b) => b.wert - a.wert).slice(0, 2) };
}

// Sekunden je Kreatur: Kampf, Erholen, Beute, Weg.
export const jeKreatur = (k, o = FARM) => 20 * Math.max(0.5, 1 + 0.08 * ((k.min + k.max) / 2 - o.stufe)) * 1.25 + 5 + Math.max(10, k.weg) / 7;
function lager(gruppe, markt, daten, o) {
  const nachschub = gruppe.map((k) => k.anzahl / k.zurueck), alle = nachschub.reduce((s, x) => s + x, 0);
  const zeit = gruppe.reduce((s, k, i) => s + (jeKreatur(k, o) * nachschub[i]) / alle, 0);
  const kills = Math.min(3600 / zeit, alle * 3600);
  const stueck = new Map(), herkunft = new Map(); // herkunft: Gegenstand → Stück je Stunde von Kreaturen, deren Droprate [selbst gezählt, gedeckt, strittig] ist
  let kupfer = 0;
  gruppe.forEach((k, i) => {
    const n = (kills * nachschub[i]) / alle;
    kupfer += n * k.kupfer;
    for (const [id, x] of k.beute) {
      stueck.set(id, (stueck.get(id) || 0) + n * x);
      const quelle = k.geprueft.get(id);
      if (!quelle) continue;
      const h = herkunft.get(id) ?? [0, 0, 0];
      h[quelle === GEZAEHLT ? 0 : quelle === STRITTIG ? 2 : 1] += n * x;
      herkunft.set(id, h);
    }
  });
  return { art: "kreaturen", gruppe, kills, knapp: alle * 3600 < 3600 / zeit, herkunft, ...ertrag(stueck, kupfer, markt, daten, o) };
}
// Wie sicher ist die Droprate eines Gegenstands an einem Platz? "gezaehlt": im Spiel selbst gezählt; "quelle": von den Zählungen
// gedeckt; "strittig": die Zählungen widersprechen sich, gerechnet ist der kleinere Wert; null: nur der Wert der Datenbank.
// Es zählt, woher vier Fünftel der Stücke kommen; reicht es für die bessere Stufe nicht, gilt die nächste.
function geprueft(p, ich) {
  const [gezaehlt, gedeckt, strittig] = p.herkunft.get(ich.item) ?? [0, 0, 0], genug = ich.stueck * 0.8;
  return gezaehlt >= genug ? GEZAEHLT : gezaehlt + gedeckt >= genug ? "quelle" : gezaehlt + gedeckt + strittig >= genug ? STRITTIG : null;
}
export function kreaturenPlaetze(daten, markt, o = FARM) {
  const plaetze = [], gesehen = new Set();
  for (const k of daten.kreaturen) {
    if (k.max > o.stufe + 1) continue;
    const nachbarn = daten.kreaturen.filter((n) => n !== k && n.karte === k.karte && n.zone === k.zone && n.max <= o.stufe + 1
      && Math.hypot(n.nord - k.nord, n.west - k.west) <= NACHBAR);
    const allein = lager([k], markt, daten, o), zusammen = nachbarn.length ? lager([k, ...nachbarn], markt, daten, o) : null;
    const p = zusammen && zusammen.summe > allein.summe ? zusammen : allein;
    const schluessel = p.gruppe.map((n) => n.npc).sort((a, b) => a - b).join(",");
    if (gesehen.has(schluessel)) continue;
    gesehen.add(schluessel);
    plaetze.push({ ...p, schluessel, zone: k.zone, grenzt: k.grenzt, lage: k.lage, x: k.x, y: k.y });
  }
  return plaetze;
}

// Wie oft man ein Vorkommen abbauen kann: unter min sicher, ab max nie, dazwischen nach der Regel des Spielkerns.
export function abbauten(erz, fertigkeit) {
  let n = 1, noch = 1;
  for (let k = 1; k < erz.max; k++) {
    if (k >= erz.min) noch *= Math.min(1, 0.8 ** ((4 * k) / erz.max) + fertigkeit / (erz.fertigkeit + 25) / 100);
    n += noch;
  }
  return n;
}
// Eine Runde je Zone: vom besten Feld aus kommt immer das Feld dazu, mit dem die Runde am meisten je Stunde bringt.
export function bergbauPlaetze(daten, markt, o = FARM) {
  if (!(o.bergbau > 0)) return [];
  const erze = {};
  for (const [name, e] of Object.entries(daten.erze)) {
    if (e.fertigkeit > o.bergbau) continue;
    const mal = abbauten(e, o.bergbau);
    let wert = e.kupfer;
    for (const [id, x] of e.beute) wert += x * Math.max(markt.get(id)?.sicher ? markt.get(id).netto : 0, daten.items.get(id)?.haendler ?? 0);
    erze[name] = { ...e, mal, wert: wert * mal, zeit: ABSTEIGEN + ABBAUEN * mal };
  }
  const zonen = new Map();
  for (const a of daten.adern) {
    const je = a.je.filter(([name]) => erze[name]);
    if (!je.length) continue;
    const summe = (f) => je.reduce((s, [name, n]) => s + n * f(erze[name]), 0);
    if (!zonen.has(a.zone)) zonen.set(a.zone, []);
    zonen.get(a.zone).push({ ...a, je, wert: summe((e) => e.wert), zeit: summe((e) => e.zeit) + ((a.stellen - 1) * IM_FELD) / o.tempo });
  }
  const weg = (a, b) => (Math.hypot(a.nord - b.nord, a.west - b.west) * UMWEG) / o.tempo;
  const plaetze = [];
  for (const [zone, felder] of zonen) {
    let beste = null;
    for (const start of [...felder].sort((a, b) => b.wert - a.wert).slice(0, 5)) {
      const runde = [start], offen = new Set(felder.filter((f) => f !== start));
      let wert = start.wert, zeit = start.zeit;
      const je = (w, z) => w / Math.max(RESPAWN, z);
      while (offen.size) {
        let wahl = null;
        for (const f of offen) for (let i = 0; i < runde.length; i++) {
          const a = runde[i], b = runde[(i + 1) % runde.length], dazu = weg(a, f) + weg(f, b) - weg(a, b) + f.zeit;
          const g = je(wert + f.wert, zeit + dazu);
          if (zeit + dazu <= RUNDE_MAX && (!wahl || g > wahl.g)) wahl = { g, f, i, dazu };
        }
        if (!wahl || wahl.g <= je(wert, zeit)) break;
        runde.splice(wahl.i + 1, 0, wahl.f);
        offen.delete(wahl.f);
        wert += wahl.f.wert;
        zeit += wahl.dazu;
      }
      if (runde.length > 3 && (!beste || je(wert, zeit) > je(beste.wert, beste.zeit))) beste = { runde, wert, zeit };
    }
    if (!beste) continue;
    const runden = 3600 / Math.max(RESPAWN, beste.zeit), stueck = new Map(), vorkommen = new Map();
    let kupfer = 0;
    for (const f of beste.runde) for (const [name, n] of f.je) {
      const e = erze[name];
      vorkommen.set(name, (vorkommen.get(name) || 0) + n * runden);
      kupfer += n * runden * e.mal * e.kupfer;
      for (const [id, x] of e.beute) stueck.set(id, (stueck.get(id) || 0) + n * runden * e.mal * x);
    }
    const lagen = new Map();
    for (const f of beste.runde) lagen.set(f.lage, (lagen.get(f.lage) || 0) + f.stellen);
    plaetze.push({ art: "bergbau", schluessel: `erz-${zone}`, zone, grenzt: null, lage: [...lagen].sort((a, b) => b[1] - a[1])[0][0], punkte: beste.runde.map((f) => [f.x, f.y]), minuten: Math.max(RESPAWN, beste.zeit) / 60,
      vorkommen: [...vorkommen].map(([name, n]) => ({ name: erze[name].name, jeStunde: n })).filter((x) => x.jeStunde >= 1).sort((a, b) => b.jeStunde - a.jeStunde),
      ...ertrag(stueck, kupfer, markt, daten, o) });
  }
  return plaetze;
}

// ---------------------------------------------------------------------------
// Die Kandidaten
// ---------------------------------------------------------------------------
// So steht ein Platz beim Kandidaten (und in der Datenbank). ich: der Posten des Gegenstands; gesamt: was der Platz mit ihm
// bringt. stunden: So lange dauert es, bis so viele beisammen sind, wie die Rechnung am Tag für verkäuflich hält. geprueft
// (nur bei Kreaturen): wie sicher die Droprate des Gegenstands dort ist (siehe geprueft); ältere Läufe haben das Feld nicht.
function platzZeile({ p, ich, gesamt }, daten, markt, name) {
  const item = ich.item, posten = (x) => ({ item: x.item, name: name(x.item), jeStunde: rund(x.stueck, 1), gold: Math.round(x.gold), haus: markt.get(x.item).haus });
  return {
    art: p.art, zone: daten.zonen[p.zone], grenzt: p.grenzt ? daten.zonen[p.grenzt] : null, lage: p.lage,
    ...(p.art === "bergbau" ? { punkte: p.punkte, minuten: Math.round(p.minuten), vorkommen: p.vorkommen.map((x) => ({ name: x.name, jeStunde: Math.round(x.jeStunde) })) }
      : { x: p.x, y: p.y, kills: Math.round(p.kills), knapp: p.knapp, anzahl: Math.round(p.gruppe.reduce((s, k) => s + k.anzahl, 0)), geprueft: geprueft(p, ich),
        kreaturen: [...p.gruppe].sort((a, b) => b.anzahl - a.anzahl).slice(0, 5).map((k) => ({ npc: k.npc, name: k.name, min: k.min, max: k.max, neutral: k.neutral })) }),
    jeStunde: rund(ich.stueck, 1), gold: Math.round(ich.gold), gesamt: Math.round(gesamt), stunden: rund(markt.get(item).absatz / ich.stueck, 1),
    dazu: p.posten.filter((x) => x.item !== item).slice(0, 4).map(posten),
    bedingt: p.bedingt.filter((x) => x.item !== item).slice(0, 3).map((x) => ({ ...posten(x), hinweis: HINWEIS.get(x.item) })),
    glueck: p.glueck.map((x) => ({ item: x.item, name: name(x.item), jeStunde: rund(x.stueck, 2), preis: markt.get(x.item).preis, haus: markt.get(x.item).haus, wegProTag: markt.get(x.item).liquiditaet.wegProTag })),
  };
}

// verlaeufe: [Verlauf] der letzten Tage (je Haus einer, das eigene zuerst). namen: Map Gegenstand → Name aus der
// Datenbank; fehlt einer, gilt der aus den Farmdaten. Gibt die Kandidaten sortiert zurück.
export function farmKandidaten(verlaeufe, daten, opt = {}, namen = new Map()) {
  const o = { ...FARM, ...opt };
  const markt = maerkte(verlaeufe, daten, o);
  const name = (id) => namen.get(id) || daten.items.get(id).name || `Gegenstand ${id}`;
  const plaetze = [...kreaturenPlaetze(daten, markt, o), ...bergbauPlaetze(daten, markt, o)].sort((a, b) => b.summe - a.summe);
  const jeItem = new Map();
  for (const p of plaetze) for (const ich of [...p.posten, ...p.bedingt]) {
    const gesamt = p.summe + (HINWEIS.has(ich.item) ? ich.gold : 0);
    if (ich.mehr < o.minGewinn || ich.gold < gesamt * o.minAnteil) continue;
    if (!jeItem.has(ich.item)) jeItem.set(ich.item, []);
    jeItem.get(ich.item).push({ p, ich, gesamt });
  }
  // Geordnet nach dem, was der beste Platz im Ganzen bringt: Wer Runenstoff farmt, nimmt den Rest mit.
  const reihen = [...jeItem].map(([item, liste]) => ({ item, liste: liste.sort((a, b) => b.gesamt - a.gesamt) }))
    .sort((a, b) => b.liste[0].gesamt - a.liste[0].gesamt || b.liste[0].ich.gold - a.liste[0].ich.gold);
  // Vom selben Platz zuerst nur zwei Gegenstände, damit nicht ein Lager die Liste füllt; bleibt am Ende etwas frei, kommen die übrigen.
  const proPlatz = new Map(), zuerst = [], spaeter = [], auswahl = [];
  for (const r of reihen) {
    const platz = r.liste[0].p.schluessel, n = proPlatz.get(platz) || 0;
    proPlatz.set(platz, n + 1);
    (n < o.maxJePlatz ? zuerst : spaeter).push(r);
  }
  for (const { item, liste } of [...zuerst, ...spaeter].slice(0, o.maxKandidaten)) {
    // Die Plätze eines Gegenstands: der beste, dann die nächsten in anderen Zonen, zuletzt andere Ecken derselben Zone.
    const orte = [liste[0]];
    for (const gleich of [(a, b) => a.p.zone === b.p.zone, (a, b) => a.p.zone === b.p.zone && a.p.lage === b.p.lage]) {
      for (const e of liste) if (orte.length < o.maxPlaetze && !orte.some((q) => gleich(e, q))) orte.push(e);
    }
    const m = markt.get(item), zeilen = orte.map((e) => platzZeile(e, daten, markt, name));
    auswahl.push({ art: "farm", id: `farm-${m.house}-${item}`, house: m.house, haus: m.haus, item, name: name(item), preis: m.preis, woche: m.woche,
      netto: Math.round(m.netto), haendler: daten.items.get(item).haendler, liquiditaet: m.liquiditaet, absatz: m.absatz, plaetze: zeilen, wert: zeilen[0].gesamt,
      ...(HINWEIS.has(item) ? { hinweis: HINWEIS.get(item) } : {}) });
  }
  auswahl.forEach((k, i) => { k.platz = i + 1; });
  return { kandidaten: auswahl, plaetze: plaetze.length, gegenstaende: [...markt.values()].filter((m) => m.sicher).length };
}

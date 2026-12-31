#!/usr/bin/env node
// Baut farmdaten/farmdaten.json: welche Kreaturen der offenen Welt was fallen lassen, wo sie stehen, wie viele es sind
// und wie schnell sie wiederkommen, dazu die Erzvorkommen je Zone. Daraus rechnet src/farm.js, was sich zu farmen lohnt.
//
//   node scripts/farmdaten-bauen.mjs --conui <Ordner von conUI> [--aus farmdaten/farmdaten.json]
//
// Nur auf dem eigenen PC und nur, wenn conUI neue Beutedaten hat; der Server liest die fertige Datei. Quelle ist
// conUIs Ordner EldoUI_LootData (abgeleitet aus cmangos/classic-db, GPL-3.0-or-later). Darum liegt das Ergebnis mit
// dieser Lizenz in einem eigenen Ordner (farmdaten/LICENSE, farmdaten/README.md).
//
// Die Beutedaten kennen nur Weltkoordinaten, keine Zone. Welche Zonen in Frage kommen, sagen die Kartenrahmen (RAHMEN); wo
// sich Rahmen überlappen, entscheiden Anker: Figuren, zu denen eine Quest eine Zone nennt und die auch in deren Rahmen
// stehen. Die nächsten neun stimmen ab, nähere zählen mehr. Der Lauf prüft das an sich selbst (jeder Anker ohne die eigene
// Stimme), an den Flugpunkten und an bekannten Orten und bricht ab, wenn etwas danebenliegt.

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, sonst) => { const i = process.argv.indexOf(name); return i < 0 ? sonst : process.argv[i + 1]; };
const CONUI = arg("--conui"), AUS = arg("--aus", join(ROOT, "farmdaten", "farmdaten.json"));
if (!CONUI) { console.error("Aufruf: node scripts/farmdaten-bauen.mjs --conui <Ordner von conUI>"); process.exit(2); }

// Zonen: uiMapID → deutscher Name. Städte sind nicht dabei, dort farmt niemand.
const ZONEN = {
  1411: "Durotar", 1412: "Mulgore", 1413: "Brachland", 1416: "Alteracgebirge", 1417: "Arathihochland", 1418: "Ödland",
  1419: "Verwüstete Lande", 1420: "Tirisfal", 1421: "Silberwald", 1422: "Westliche Pestländer", 1423: "Östliche Pestländer",
  1424: "Vorgebirge des Hügellands", 1425: "Hinterland", 1426: "Dun Morogh", 1427: "Sengende Schlucht", 1428: "Brennende Steppe",
  1429: "Wald von Elwynn", 1430: "Gebirgspass der Totenwinde", 1431: "Dämmerwald", 1432: "Loch Modan", 1433: "Rotkammgebirge",
  1434: "Schlingendorntal", 1435: "Sümpfe des Elends", 1436: "Westfall", 1437: "Sumpfland", 1438: "Teldrassil", 1439: "Dunkelküste",
  1440: "Eschental", 1441: "Tausend Nadeln", 1442: "Steinkrallengebirge", 1443: "Desolace", 1444: "Feralas",
  1445: "Marschen von Dustwallow", 1446: "Tanaris", 1447: "Azshara", 1448: "Teufelswald", 1449: "Un'Goro-Krater", 1450: "Mondlichtung",
  1451: "Silithus", 1452: "Winterquell",
};
// Die Rahmen der Zonenkarten in Weltkoordinaten: Norden, Süden, Westen, Osten. Bestimmt aus Figuren, deren Ort in der Welt und
// auf der Karte bekannt ist (siehe farmdaten/README.md); jeder Rahmen ist anderthalbmal so breit wie hoch, wie die Karten im Spiel.
const RAHMEN = {
  1411: [1808, -1717, -1963, -7250], 1412: [267, -3835, 2478, -3674], 1413: [1612, -5144, 2621, -7509],
  1416: [1500, -367, 784, -2017], 1417: [-133, -2533, -867, -4467], 1418: [-5889, -7548, -2079, -4568],
  1419: [-10567, -12799, -1243, -4591], 1420: [3839, 824, 3034, -1485], 1421: [1666, -1132, 3451, -750],
  1422: [3367, 500, 417, -3884], 1423: [3692, 825, -2256, -6558], 1424: [400, -1734, 1067, -2133],
  1425: [1467, -1100, -1575, -5425], 1426: [-3877, -7160, 1802, -3123], 1427: [-6100, -7588, -323, -2554],
  1428: [-7031, -8983, -266, -3196], 1429: [-7940, -10254, 1535, -1935], 1430: [-9867, -11533, -833, -3333],
  1431: [-9716, -11517, 833, -1867], 1432: [-4487, -6327, -1994, -4752], 1433: [-8575, -10023, -1681, -3853],
  1434: [-11169, -15423, 2221, -4161], 1435: [-9620, -11150, -2223, -4517], 1436: [-9400, -11733, 3016, -483],
  1437: [-2148, -4904, -390, -4525], 1438: [11831, 8438, 3815, -1278], 1439: [8333, 3967, 2941, -3607],
  1440: [4673, 829, 1700, -4067], 1441: [-3966, -6901, -433, -4833], 1442: [2917, -340, 3245, -1637],
  1443: [452, -2546, 4233, -262], 1444: [-2367, -7000, 5441, -1508], 1445: [-2033, -5533, -975, -6225],
  1446: [-5875, -10475, -219, -7119], 1447: [5342, 1961, -3277, -8348], 1448: [7133, 3300, 1642, -4108],
  1449: [-5966, -8433, 531, -3163], 1450: [8493, 6949, -1380, -3691], 1451: [-5958, -8281, 2537, -945],
  1452: [8534, 3800, -317, -7416],
};
// Kartenkoordinaten in Prozent, wie das Spiel sie zählt: x von links, y von oben.
const aufKarte = (zone, x, y) => { const [n, s, w, o] = RAHMEN[zone]; return [((w - y) / (w - o)) * 100, ((n - x) / (n - s)) * 100]; };
const imRahmen = (zone, x, y) => aufKarte(zone, x, y).every((v) => v >= -1 && v <= 101);
// Lager nah an einer Grenze, bei denen die Abstimmung danebenliegt (Syndikat, Centipaar, Schreckensfelsoger …), und die Bewohner
// des Gebirgspasses, in dem keine Quest spielt. Gefunden durch Vergleich mit Questie.
const VON_HAND = {
  1412: [2962, 2964, 2965, 2978],
  1413: [3238, 3249, 3278, 3280],
  1416: [2240, 2241, 2242, 2243, 2245, 2246, 2247, 2250, 2251, 2252, 2253, 2318, 2319, 2406, 2407, 2408, 6033],
  1417: [2578],
  1418: [2717, 2719, 2720, 2736],
  1419: [5974, 5975, 5976, 6007, 6008, 6009],
  1420: [1529, 1532, 1538, 1549, 1555],
  1421: [1780, 1781, 1909, 1953, 1954, 1955, 1956, 1957, 1958],
  1422: [1808, 1812],
  1424: [2248],
  1425: [4467],
  1430: [7369, 7370, 7371, 7372, 7376, 7379],
  1431: [213],
  1433: [440, 485],
  1435: [740],
  1441: [4107],
  1443: [4668],
  1445: [4361, 4363, 4397],
  1446: [5455, 5456, 5457, 5458, 5459],
};
// Vorkommen: deutscher Name und die Bergbaufertigkeit, die sie brauchen.
const ERZE = {
  "Copper Vein": ["Kupfervorkommen", 1], "Tin Vein": ["Zinnvorkommen", 65], "Silver Vein": ["Silbervorkommen", 75],
  "Iron Deposit": ["Eisenvorkommen", 125], "Gold Vein": ["Goldvorkommen", 155], "Mithril Deposit": ["Mithrilablagerung", 175],
  "Truesilver Deposit": ["Echtsilberablagerung", 230], "Dark Iron Deposit": ["Dunkeleisenablagerung", 230],
  "Small Thorium Vein": ["Kleines Thoriumvorkommen", 245], "Rich Thorium Vein": ["Reiches Thoriumvorkommen", 275],
};
const MIN_LAGER = 4; // so viele Kreaturen muss ein Lager haben, sonst wartet man nur
const MIN_BEUTE = 0.002; // seltener als einmal in 500 Kreaturen ist Glück, kein Farmen; zählt nur mit dem Händlerpreis

// ---------------------------------------------------------------------------
// conUIs Lua-Tabellen lesen (nur die Form, die ihr Generator schreibt: eine Zeile je Eintrag)
// ---------------------------------------------------------------------------
const lies = (pfad) => readFileSync(join(CONUI, pfad), "utf8");
function tabelle(text, name) {
  const a = text.indexOf(`\nLD.${name} = {`);
  if (a < 0) throw new Error(`LD.${name} fehlt`);
  const out = new Map();
  for (const m of text.slice(a, text.indexOf("\n}", a + 5)).matchAll(/^\["?([^\]"]+)"?\]="(.*)",$/gm)) {
    out.set(/^\d+$/.test(m[1]) ? Number(m[1]) : m[1], m[2].replace(/\\(.)/g, "$1"));
  }
  if (!out.size) throw new Error(`LD.${name} ist leer oder hat eine neue Form`);
  return out;
}
const gold = lies("EldoUI_LootData/Gold.lua"), deDE = lies("EldoUI_LootData/Locale/deDE.lua"), quests = lies("EldoUI_LootData/Quests.lua");
const kopf = lies("EldoUI_LootData/Core.lua"), forever = lies("EldoUI/Data/ForeverGold.lua");
if (!/LD\.goldFormat = 1\b/.test(gold)) throw new Error("LD.goldFormat ist nicht 1: erst dieses Skript an die neue Form anpassen");
const itemName = tabelle(deDE, "L.items"), mobName = tabelle(deDE, "L.mobs"), englisch = tabelle(gold, "goldNames");
const beimHaendler = tabelle(lies("EldoUI_LootData/Vendors.lua"), "vendorByItem");

// ---------------------------------------------------------------------------
// Zonen
// ---------------------------------------------------------------------------
const ort = new Map(); // npc → { map, x (Norden), y (Westen) }
for (const t of [tabelle(gold, "goldSpawns"), tabelle(lies("EldoUI_LootData/Spawns.lua"), "spawns")]) {
  for (const [id, s] of t) {
    const [map, punkte] = s.split("|");
    const p = punkte.split(";").map((x) => x.split(",").map(Number));
    if (p.length <= 40) ort.set(id, { map: Number(map), x: p[0][0], y: p[0][1] });
  }
}
for (const [id, s] of tabelle(lies("EldoUI_LootData/Services.lua"), "services")) {
  const f = s.split("|"), [x, y] = f[3].split(";")[0].split(",").map(Number);
  if (!ort.has(id)) ort.set(id, { map: Number(f[2]), x, y });
}
const gebiet = new Map(); // Zonennummer der Quests → uiMapID
for (const m of lies("EldoUI/Modules/LootGuide/Adventure/Next.lua").matchAll(/\[(\d+)\] = \{ (\d+), "[^"]+", (?:EK|KALIMDOR) \}/g)) gebiet.set(Number(m[2]), Number(m[1]));
for (const [a, z] of [[9, 1429], [132, 1426], [154, 1420], [363, 1411], [220, 1412], [188, 1438]]) gebiet.set(a, z);
if (gebiet.size < 45) throw new Error("Die Zonentabelle aus conUIs Next.lua hat eine neue Form");

const OESTLICH = new Set([...Array(23).keys()].map((n) => 1415 + n)); // Östliche Königreiche
const kontinent = (zone) => (OESTLICH.has(zone) ? 0 : 1);
const anker = new Map(); // "npc:zone" → { map, x, y, zone, id, gewicht }
function setzeAnker(id, zone, gewicht) {
  const o = ort.get(id);
  if (!o || !ZONEN[zone] || kontinent(zone) !== o.map || !imRahmen(zone, o.x, o.y)) return;
  const k = `${id}:${zone}`, da = anker.get(k);
  if (da) da.gewicht = Math.min(6, da.gewicht + gewicht);
  else anker.set(k, { ...o, zone, id, gewicht });
}
const npcs = (s) => [...(s || "").matchAll(/\bn(\d+)/g)].map((m) => Number(m[1]));
for (const [t, start, ziel] of [[tabelle(quests, "quests"), 11, 14], [tabelle(lies("EldoUI_LootData/Journey.lua"), "journey"), 6, null]]) {
  for (const s of t.values()) {
    const f = s.split("|"), zone = gebiet.get(Number(f[5]));
    if (zone) for (const n of [...npcs(f[start]), ...(ziel ? npcs(f[ziel]) : [])]) setzeAnker(n, zone, 1);
  }
}
const vonHand = new Map(Object.entries(VON_HAND).flatMap(([zone, liste]) => liste.map((n) => [n, Number(zone)])));
for (const [n, zone] of vonHand) {
  for (const [k, a] of anker) if (a.id === n && a.zone !== zone) anker.delete(k);
  setzeAnker(n, zone, 2);
}
function zoneVon(map, x, y, ohne) {
  const nah = [];
  const moeglich = new Set(Object.keys(ZONEN).map(Number).filter((z) => kontinent(z) === map && imRahmen(z, x, y)));
  for (const a of anker.values()) if (moeglich.has(a.zone) && a.id !== ohne) nah.push([Math.hypot(a.x - x, a.y - y), a]);
  nah.sort((p, q) => p[0] - q[0]);
  const stimmen = new Map();
  for (const [d, a] of nah.slice(0, 9)) stimmen.set(a.zone, (stimmen.get(a.zone) || 0) + a.gewicht / (60 + d));
  if (!nah.length) return { zone: [...moeglich][0] ?? null, sicher: 1, zweite: null };
  const r = [...stimmen].sort((p, q) => q[1] - p[1]), alle = r.reduce((s, p) => s + p[1], 0);
  return { zone: r[0][0], sicher: r[0][1] / alle, zweite: r[1]?.[0] ?? null };
}
{
  const eine = new Map();
  for (const a of anker.values()) if (!vonHand.has(a.id) && (!eine.has(a.id) || eine.get(a.id).gewicht < a.gewicht)) eine.set(a.id, a);
  const gut = [...eine.values()].filter((a) => zoneVon(a.map, a.x, a.y, a.id).zone === a.zone).length;
  const FLUG = { Winterspring: 1452, Tanaris: 1446, "Burning Steppes": 1428, "Eastern Plaguelands": 1423, "Western Plaguelands": 1422, Silithus: 1451,
    "Un'Goro Crater": 1449, Azshara: 1447, Felwood: 1448, Feralas: 1444, "The Hinterlands": 1425, Badlands: 1418, Desolace: 1443, "Searing Gorge": 1427,
    "Swamp of Sorrows": 1435, "Blasted Lands": 1419, Stranglethorn: 1434, Arathi: 1417, "Dustwallow Marsh": 1445, Ashenvale: 1440, "The Barrens": 1413 };
  let flug = 0;
  for (const m of lies("EldoUI/Data/Forever.lua").matchAll(/\{map=([01]),name="[^",]+, ([^"]+)",source="[^"]*TaxiNodes\.",x=([-\d.]+),y=([-\d.]+)\}/g)) {
    if (!FLUG[m[2]]) continue;
    flug++;
    const z = zoneVon(Number(m[1]), Number(m[3]), Number(m[4])).zone;
    if (z !== FLUG[m[2]]) throw new Error(`Zone falsch: Flugpunkt in ${m[2]} wird ${ZONEN[z]}`);
  }
  console.log(`Zonen: ${gut} von ${eine.size} Ankern richtig (ohne die eigene Stimme), ${flug} Flugpunkte geprüft`);
  if (gut / eine.size < 0.95 || flug < 25) throw new Error("Die Zonen sind zu unsicher");
}

// ---------------------------------------------------------------------------
// Beute
// ---------------------------------------------------------------------------
const items = new Map(); // id → { sell, quality, bound }
for (const t of [tabelle(gold, "goldItems"), tabelle(gold, "goldMineItems")]) {
  for (const [id, s] of t) { const [sell, quality, , , bound] = s.split(":"); items.set(id, { sell: Number(sell), quality: Number(quality), bound: bound === "1" }); }
}
for (const m of forever.matchAll(/^\t\t\[(\d+)\] = "(\d+):([01]):(\d+)"/gm)) if (items.has(Number(m[1]))) items.set(Number(m[1]), { sell: Number(m[2]), bound: m[3] === "1", quality: Number(m[4]) });
const verweise = tabelle(gold, "goldRefs");
// Alles, was eine Kreatur (oder ein Abbauvorgang) im Mittel gibt: Map Gegenstand → Stück, dazu Kupfer aus Pauschalen.
function beute(text, mal = 1, out = { stueck: new Map(), kupfer: 0 }) {
  for (const t of text ? text.split(",") : []) {
    const p = t.split(":");
    if (p[0][0] === "c") continue; // die Chance auf mindestens eins; gerechnet wird mit der mittleren Stückzahl
    if (p[0][0] === "q") out.kupfer += Number(p[2]) * mal;
    else if (p[0][0] === "r") beute(verweise.get(Number(p[0].slice(1))), mal * Number(p[1]), out);
    else out.stueck.set(Number(p[0]), (out.stueck.get(Number(p[0])) || 0) + Number(p[1]) * mal);
  }
  return out;
}
const genannt = new Set(); // Gegenstände, die in der Datei vorkommen
// Trennt, was ins Auktionshaus kann, vom Rest (grau, gebunden, zu selten, beim Händler zu haben): der zählt mit dem Händlerpreis.
function teile(text) {
  const b = beute(text), liste = [];
  let kupfer = b.kupfer;
  for (const [id, n] of b.stueck) {
    const it = items.get(id);
    if (!it) continue;
    if (it.bound || it.quality < 1 || n < MIN_BEUTE || beimHaendler.has(id)) kupfer += n * it.sell;
    else { liste.push([id, n]); genannt.add(id); }
  }
  return { kupfer, liste: liste.sort((a, b2) => b2[1] - a[1]).flatMap(([id, n]) => [id, Number(n.toPrecision(3))]) };
}

const kreaturen = [];
for (const [npc, s] of tabelle(gold, "goldMobs")) {
  const [stufe, muenzen, lager, seiten, drops] = s.split("|");
  const [min, max, rang] = stufe.split(":").map(Number), [map, x, y, anzahl, zurueck, weg] = lager.split(":").map(Number);
  // Offene Welt, keine Elite, ein richtiges Lager. Wer einer Seite freundlich ist, gehört zur anderen Fraktion: Wer so jemanden
  // angreift, steht auf einem PvE-Server danach im PvP.
  if (map > 1 || rang !== 0 || anzahl < MIN_LAGER || seiten.includes("f")) continue;
  const b = teile(drops), z = vonHand.has(npc) ? { zone: vonHand.get(npc), sicher: 1, zweite: null } : zoneVon(map, x, y);
  if (!z.zone) continue; // steht auf keiner Zonenkarte
  kreaturen.push({ npc, name: mobName.get(npc) || englisch.get(npc) || `#${npc}`, min, max, ...z, map, x, y, anzahl, zurueck, weg,
    neutral: seiten === "nn", kupfer: Math.round((Number(muenzen) + b.kupfer) * 10) / 10, beute: b.liste });
}

const erze = {};
for (const [name, s] of tabelle(gold, "goldMine")) {
  if (!ERZE[name]) continue;
  const [auf, drops] = s.split("|"), [min, max] = auf.split(":").map(Number), b = teile(drops);
  erze[name] = { name: ERZE[name][0], fertigkeit: ERZE[name][1], min, max, kupfer: Math.round(b.kupfer * 10) / 10, beute: b.liste };
}
const arten = gold.match(/LD\.goldMineKinds = \{([^}]*)\}/)[1].split(",").map((x) => x.replace(/"/g, ""));
const zelle = Number(gold.match(/LD\.goldMineCell = (\d+)/)[1]);
// Für die Erzfelder stimmen auch die Lager selbst mit ab: Es sind mehr, und sie stehen dort, wo keine Quest spielt.
for (const k of kreaturen) anker.set(`lager:${k.npc}`, { map: k.map, x: k.x, y: k.y, zone: k.zone, id: k.npc, gewicht: 1 });
const adern = [...tabelle(gold, "goldMineFill")].map(([k, s]) => {
  const [map, cx, cy] = k.split(":").map(Number), [summe, je] = s.split("|"), x = (cx + 0.5) * zelle, y = (cy + 0.5) * zelle;
  return { map, x, y, zone: zoneVon(map, x, y).zone, stellen: Number(summe.split(":")[0]),
    je: (je || "").split(",").filter(Boolean).flatMap((p) => { const [i, n] = p.split(":").map(Number); return [i - 1, n]; }) };
}).filter((a) => a.zone && a.je.length);

// Wo auf der Karte: die Himmelsrichtung (Drittel der Karte) und die Koordinaten, auf ganze Prozent.
const RICHTUNG = [["Nordwesten", "Norden", "Nordosten"], ["Westen", "Mitte", "Osten"], ["Südwesten", "Süden", "Südosten"]];
function lage(zone, x, y) {
  const [kx, ky] = aufKarte(zone, x, y).map((v) => Math.min(100, Math.max(0, v))), drittel = (v) => (v < 100 / 3 ? 0 : v > 200 / 3 ? 2 : 1);
  return [RICHTUNG[drittel(ky)][drittel(kx)], Math.round(kx), Math.round(ky)];
}
// Bekannte Orte, von Hand: die Teergruben von Un'Goro, das Dorf und das Lager der Winterfelle, die Oger der Totenwinde, die
// Chimären im Südwesten von Azshara. Die Mitte des Lagers darf um 8 Prozent der Karte abweichen.
for (const [npc, zone, x, y] of [[6519, 1449, 48, 22], [7440, 1452, 67, 36], [7442, 1452, 36, 40], [7369, 1430, 57, 63], [8763, 1447, 32, 81]]) {
  const k = kreaturen.find((m) => m.npc === npc), ist = k ? [k.zone, ...lage(k.zone, k.x, k.y)] : [];
  if (ist[0] !== zone || Math.hypot(ist[2] - x, ist[3] - y) > 8) throw new Error(`Bekannter Ort falsch: ${npc} soll ${ZONEN[zone]} ${x}, ${y} sein, ist ${ist}`);
}

// ---------------------------------------------------------------------------
// Schreiben: eine Zeile je Eintrag, damit ein neuer Stand im Diff lesbar bleibt
// ---------------------------------------------------------------------------
const stand = { quelle: "cmangos/classic-db", commit: kopf.match(/LD\.commit = "([^"]+)"/)?.[1] ?? null, conui: kopf.match(/LD\.version = "([^"]+)"/)?.[1] ?? null,
  forever: forever.match(/build = "([^"]+)"/)?.[1] ?? null, lizenz: "GPL-3.0-or-later" };
const zeilen = (liste) => liste.map((x) => JSON.stringify(x)).join(",\n");
const paare = (liste) => liste.map(([k, v]) => `${JSON.stringify(String(k))}:${JSON.stringify(v)}`).join(",\n");
const text = `{
"stand":${JSON.stringify(stand)},
"felder":{"items":["name","haendler","qualitaet"],"kreaturen":["npc","name","min","max","zone","grenzt","lage","x","y","karte","nord","west","anzahl","zurueck","weg","neutral","kupfer","beute"],"adern":["zone","lage","x","y","karte","nord","west","stellen","je"]},
"zonen":${JSON.stringify(ZONEN)},
"items":{
${paare([...genannt].sort((a, b) => a - b).map((id) => [id, [itemName.get(id) || null, items.get(id).sell, items.get(id).quality]]))}
},
"kreaturen":[
${zeilen(kreaturen.map((k) => [k.npc, k.name, k.min, k.max, k.zone, k.sicher < 0.65 ? k.zweite : null, ...lage(k.zone, k.x, k.y), k.map, k.x, k.y, k.anzahl, k.zurueck, k.weg, k.neutral ? 1 : 0, k.kupfer, k.beute]))}
],
"erzarten":${JSON.stringify(arten)},
"erze":{
${paare(Object.entries(erze))}
},
"adern":[
${zeilen(adern.map((a) => [a.zone, ...lage(a.zone, a.x, a.y), a.map, a.x, a.y, a.stellen, a.je]))}
]
}
`;
JSON.parse(text);
writeFileSync(AUS, text);
console.log(`${AUS}: ${kreaturen.length} Kreaturen, ${genannt.size} Gegenstände, ${adern.length} Felder mit Vorkommen, ${Math.round(text.length / 1024)} KB (${stand.conui}, classic-db ${stand.commit})`);

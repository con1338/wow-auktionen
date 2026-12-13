// Musterauswertung, der rechnende Teil: aus dem Stundenverlauf (rohe Scans) je Gegenstand und Haus Kandidaten für
// Muster suchen und jeden an der Vergangenheit prüfen (Backtest). Ohne Ein- und Ausgabe, damit es sich an Beispieldaten
// testen lässt; Datenbank und Claude-Aufruf stehen in scripts/muster-analyse.mjs.
//
// Arten von Kandidaten (art):
//   wochentag  an einem Wochentag billig, an einem anderen teuer (Berliner Kalendertage)
//   uhrzeit    zu einer Uhrzeit billig, zu einer anderen teuer (Berliner Stunden)
//   haeuser    in einem Haus dauerhaft billiger als im anderen (nur Paare, die ein Charakter handeln kann)
//   einbruch   der Preis fällt kurz weit unter das Übliche und erholt sich danach
//   nachfrage  wann Käufer zugreifen (aus dem Verkaufs-Schätzer flow; ohne Backtest, eine Kennzahl)
//
// Wochentag und Uhrzeit vergleichen den Preis mit einem Bezugswert (Median der Tagesmediane von 3 Tagen davor bis 3
// danach), damit ein Trend sie nicht überdeckt; ein Profil ist der auf 0,5–2 begrenzte Mittelwert dieser Verhältnisse.
//
// Backtest: immer „walk-forward“. Die Regel (welcher Tag, welche Stunde, ob die Spanne trägt) wird nur aus Daten
// gewählt, die vor dem Handelstag liegen, und dann an diesem Tag gehandelt. Ein Handel kauft ein Stück zum tiefsten
// Preis des Kaufzeitpunkts (bei wochentag: zum Median der stündlichen Tiefstpreise des Tages) und verkauft es zum dann
// tiefsten Preis minus 1 Kupfer, abzüglich der Gebühr des Hauses. Nicht eingerechnet: die Einstellgebühr (sie hängt am
// Händlerpreis, den die Daten nicht kennen) und ob das Stück zu diesem Preis wirklich verkauft wird; dafür steht bei
// jedem Kandidaten die Nachfrage (flow), soweit es sie schon gibt.

// Gebühr des Auktionshauses vom Verkaufspreis: Fraktionshäuser 5 %, das neutrale Haus (Schwarzmeerräuber) 15 %.
export const GEBUEHR = { Alliance: 0.05, Horde: 0.05, Neutral: 0.15 };
const WOCHENTAGE = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
export const wochentagName = (w) => WOCHENTAGE[w] ?? "?";

// Schwellen; die Tests und --wenig-daten setzen andere.
export const STANDARD = {
  wochentagTage: 14, // mindestens zwei Wochen, damit jeder Wochentag zweimal da ist
  uhrzeitTage: 3,
  haeuserTage: 3,
  einbruchTage: 4,
  nachfrageTage: 2,
  minEffekt: 0.03, // 3 % nach Gebühr
  minTagesGewinn: 5000, // erwarteter Gewinn je Tag in Kupfer (50 Silber), mit Nachfrage oder Angeboten als Menge
  einbruchFaktor: 0.7,
  maxKandidaten: 40,
  // Häuser: so viele Angebote braucht das Verkaufshaus im Median (wie die Auswahl der Gegenstände im Kaufhaus), es sei
  // denn, flow zeigt dort mindestens so viele Stück weg je Tag. Mit ein, zwei Angeboten ist der Verkaufspreis das
  // Gebot eines einzelnen Verkäufers, kein Marktpreis, und der Backtest handelt gegen genau dieses Gebot.
  minVerkaufAngebote: 3,
};

// ---------------------------------------------------------------------------
// Kleine Helfer
// ---------------------------------------------------------------------------
export function median(werte) {
  const a = werte.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
// Robuster Mittelwert von Verhältnissen (Preis zum Bezugswert): auf 0,5 bis 2 begrenzt, damit ein einzelnes
// Billigangebot oder Mondpreis nicht zählt. Anders als der Median lässt er sich Tag für Tag fortschreiben.
const begrenzt = (x) => Math.min(2, Math.max(0.5, x));
class Profil {
  constructor(n) { this.summe = new Float64Array(n); this.zahl = new Uint32Array(n); }
  add(k, x) { this.summe[k] += begrenzt(x); this.zahl[k]++; }
  werte(min = 2) { return Array.from(this.summe, (s, k) => (this.zahl[k] >= min ? s / this.zahl[k] : NaN)); }
}
const rund = (v, n = 3) => (Number.isFinite(v) ? Math.round(v * 10 ** n) / 10 ** n : null);
const argmin = (a) => a.reduce((best, v, i) => (Number.isFinite(v) && (best < 0 || v < a[best]) ? i : best), -1);
const argmax = (a) => a.reduce((best, v, i) => (Number.isFinite(v) && (best < 0 || v > a[best]) ? i : best), -1);

const BERLIN = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "short",
});
const WT = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
// Berliner Kalendertag (Tage seit 1970, wie daily.day), Wochentag (0 = Montag) und Stunde einer Unix-Zeit.
export function berlinZeit(at) {
  const p = {};
  for (const { type, value } of BERLIN.formatToParts(new Date(at * 1000))) p[type] = value;
  return { tag: Math.floor(Date.parse(`${p.year}-${p.month}-${p.day}T00:00:00Z`) / 86400000), wochentag: WT[p.weekday], stunde: Number(p.hour) };
}

// ---------------------------------------------------------------------------
// Verlauf: je Haus die Zeitpunkte der Scans und je ausgewähltem Gegenstand Preis, Stück, Angebote und flow
// ---------------------------------------------------------------------------
export class Verlauf {
  // house: { id, key, kind }; items: die IDs, die gesammelt werden (alle anderen Zeilen eines Scans fallen weg)
  constructor(house, items) {
    this.house = house;
    this.at = [];
    this.tag = [];
    this.wochentag = [];
    this.stunde = [];
    this.hatFluss = [];
    this.reihen = new Map([...items].map((id) => [id, { low: [], units: [], offers: [], weg: [], neu: [] }]));
  }

  // Ein Scan (das JSON-Objekt wie in scans.data), in zeitlicher Reihenfolge. Ein Scan mit derselben Zeit wie der
  // vorige zählt nicht doppelt.
  add(scan) {
    if (!Number.isSafeInteger(scan?.at) || !Array.isArray(scan.items)) return false;
    const n = this.at.length;
    if (n && scan.at <= this.at[n - 1]) return false;
    const z = berlinZeit(scan.at);
    this.at.push(scan.at);
    this.tag.push(z.tag);
    this.wochentag.push(z.wochentag);
    this.stunde.push(z.stunde);
    const zeilen = new Map();
    for (const row of scan.items) if (Array.isArray(row) && this.reihen.has(row[0])) zeilen.set(row[0], row);
    const fluss = new Map();
    const flussOk = Array.isArray(scan.flow?.items) && Number.isSafeInteger(scan.flow.since) && scan.at - scan.flow.since <= 5400;
    if (flussOk) for (const f of scan.flow.items) if (Array.isArray(f) && this.reihen.has(f[0])) fluss.set(f[0], f);
    this.hatFluss.push(flussOk);
    for (const [id, r] of this.reihen) {
      const row = zeilen.get(id);
      const ok = row && Number.isSafeInteger(row[3]) && row[3] > 0;
      r.low.push(ok ? row[3] : NaN);
      r.units.push(ok ? row[4] : NaN);
      r.offers.push(ok ? row[5] : NaN);
      const f = fluss.get(id);
      r.weg.push(flussOk ? (f && Number.isFinite(f[1]) ? f[1] : 0) : NaN);
      r.neu.push(flussOk ? (f && Number.isFinite(f[2]) ? f[2] : 0) : NaN);
    }
    return true;
  }

  get scans() { return this.at.length; }
}

// Je Berliner Tag der Median der stündlichen Tiefstpreise (mit mindestens minStunden Werten) als Map tag → Wert.
function tagesMedian(v, reihe, minStunden = 6) {
  const proTag = new Map();
  for (let i = 0; i < reihe.low.length; i++) {
    if (!Number.isFinite(reihe.low[i])) continue;
    let a = proTag.get(v.tag[i]);
    if (!a) proTag.set(v.tag[i], (a = []));
    a.push(reihe.low[i]);
  }
  const out = new Map();
  for (const [tag, werte] of proTag) if (werte.length >= minStunden) out.set(tag, median(werte));
  return out;
}

// Bezugswert je Tag: der Median der Tagesmediane von tag − 3 bis tag + 3 (mindestens drei davon), damit Wochentag
// und Uhrzeit nicht vom Trend überdeckt werden.
function bezug(tm) {
  const out = new Map();
  for (const tag of tm.keys()) {
    const umfeld = [];
    for (let d = tag - 3; d <= tag + 3; d++) if (tm.has(d)) umfeld.push(tm.get(d));
    if (umfeld.length >= 3) out.set(tag, median(umfeld));
  }
  return out;
}

function backtestErgebnis(gewinne, preise) {
  const n = gewinne.length;
  const renditen = gewinne.map((g, i) => g / preise[i]);
  return {
    methode: "walk-forward",
    handel: n,
    gewonnen: gewinne.filter((g) => g > 0).length,
    schnittGewinn: n ? Math.round(gewinne.reduce((s, g) => s + g, 0) / n) : null,
    medianGewinn: n ? Math.round(median(gewinne)) : null,
    schnittRendite: n ? rund(renditen.reduce((s, r) => s + r, 0) / n) : null,
    summe: Math.round(gewinne.reduce((s, g) => s + g, 0)),
  };
}

// Menge, die je Tag gehandelt werden könnte: Stück weg je Tag (flow), sonst der Median der Angebote.
function liquiditaet(v, reihe) {
  const wegProTag = new Map(), flussStunden = new Map();
  for (let i = 0; i < reihe.weg.length; i++) {
    if (!Number.isFinite(reihe.weg[i])) continue;
    wegProTag.set(v.tag[i], (wegProTag.get(v.tag[i]) || 0) + reihe.weg[i]);
    flussStunden.set(v.tag[i], (flussStunden.get(v.tag[i]) || 0) + 1);
  }
  // Nur Tage mit mindestens 12 Stunden flow, hochgerechnet auf 24.
  const tage = [...wegProTag].filter(([t]) => flussStunden.get(t) >= 12).map(([t, w]) => (w * 24) / flussStunden.get(t));
  return {
    stueck: Math.round(median(reihe.units)) || 0,
    angebote: Math.round(median(reihe.offers)) || 0,
    wegProTag: tage.length ? Math.round(median(tage)) : null,
    flussTage: tage.length,
  };
}
const tagesMenge = (l) => Math.max(1, l.wegProTag ?? Math.min(l.angebote, 20));

// ---------------------------------------------------------------------------
// Die Kandidaten
// ---------------------------------------------------------------------------
export function wochentagKandidat(v, reihe, gebuehr, opt = STANDARD) {
  const tm = tagesMedian(v, reihe);
  if (tm.size < opt.wochentagTage) return null;
  const ref = bezug(tm);
  const tage = [...tm.keys()].sort((a, b) => a - b);
  const wt = (tag) => (((tag + 3) % 7) + 7) % 7; // 1.1.1970 war ein Donnerstag
  const r = tage.filter((t) => ref.has(t)).map((t) => [t, tm.get(t) / ref.get(t)]);
  const ganz = new Profil(7);
  for (const [t, x] of r) ganz.add(wt(t), x);
  const voll = ganz.werte();
  const a = argmin(voll), b = argmax(voll);
  if (a < 0 || b < 0 || a === b) return null;
  const effekt = (voll[b] * (1 - gebuehr)) / voll[a] - 1;
  // Walk-forward: an jedem Tag die Regel aus Tagen wählen, deren Bezugswert keinen Tag ab heute enthält (bis t − 4).
  const gewinne = [], preise = [];
  const bisher = new Profil(7);
  let n = 0;
  for (const t of tage) {
    while (n < r.length && r[n][0] <= t - 4) { bisher.add(wt(r[n][0]), r[n][1]); n++; }
    const p = bisher.werte();
    const ka = argmin(p), kb = argmax(p);
    if (ka < 0 || kb < 0 || ka === kb || wt(t) !== ka || (p[kb] * (1 - gebuehr)) / p[ka] - 1 <= 0) continue;
    let verkauf = null;
    for (let d = t + 1; d <= t + 7; d++) if (wt(d) === kb && tm.has(d)) { verkauf = d; break; }
    if (verkauf === null) continue;
    const kauf = tm.get(t);
    gewinne.push((tm.get(verkauf) - 1) * (1 - gebuehr) - kauf);
    preise.push(kauf);
  }
  return {
    art: "wochentag", tage: tm.size, effekt: rund(effekt),
    regel: { kaufTag: a, verkaufTag: b, kauf: wochentagName(a), verkauf: wochentagName(b) },
    profil: voll.map((x) => rund(x)),
    backtest: backtestErgebnis(gewinne, preise),
  };
}

export function uhrzeitKandidat(v, reihe, gebuehr, opt = STANDARD) {
  const tm = tagesMedian(v, reihe);
  if (tm.size < opt.uhrzeitTage) return null;
  const ref = bezug(tm);
  const punkte = [];
  const erste = new Map(); // tag * 24 + stunde → erster Scan mit Preis
  for (let i = 0; i < reihe.low.length; i++) {
    if (!Number.isFinite(reihe.low[i])) continue;
    const key = v.tag[i] * 24 + v.stunde[i];
    if (!erste.has(key)) erste.set(key, i);
    if (ref.has(v.tag[i])) punkte.push({ tag: v.tag[i], h: v.stunde[i], r: reihe.low[i] / ref.get(v.tag[i]) });
  }
  const ganz = new Profil(24);
  for (const p of punkte) ganz.add(p.h, p.r);
  const voll = ganz.werte();
  const a = argmin(voll), b = argmax(voll);
  if (a < 0 || b < 0 || a === b) return null;
  const effekt = (voll[b] * (1 - gebuehr)) / voll[a] - 1;
  const gewinne = [], preise = [];
  const tage = [...new Set(v.tag)].sort((x, y) => x - y);
  const bisher = new Profil(24);
  let n = 0; // punkte sind nach Zeit geordnet, also auch nach Tag
  for (const t of tage) {
    while (n < punkte.length && punkte[n].tag <= t - 4) { bisher.add(punkte[n].h, punkte[n].r); n++; }
    const p = bisher.werte();
    const ka = argmin(p), kb = argmax(p);
    if (ka < 0 || kb < 0 || ka === kb || (p[kb] * (1 - gebuehr)) / p[ka] - 1 <= 0) continue;
    const i = erste.get(t * 24 + ka);
    if (i === undefined) continue;
    let j = -1;
    for (let k = i + 1; k < v.at.length && v.at[k] - v.at[i] <= 86400; k++) {
      if (v.stunde[k] === kb && Number.isFinite(reihe.low[k])) { j = k; break; }
    }
    if (j < 0) continue;
    gewinne.push((reihe.low[j] - 1) * (1 - gebuehr) - reihe.low[i]);
    preise.push(reihe.low[i]);
  }
  return {
    art: "uhrzeit", tage: tm.size, effekt: rund(effekt),
    regel: { kaufStunde: a, verkaufStunde: b },
    profil: voll.map((x) => rund(x)),
    backtest: backtestErgebnis(gewinne, preise),
  };
}

// Kaufen in Haus A, verkaufen in Haus B (einen Tag später, Zeit zum Umladen). vA, vB: die Verläufe beider Häuser.
export function haeuserKandidat(vA, reiheA, vB, reiheB, gebuehrB, opt = STANDARD) {
  const stundeB = new Map(vB.at.map((at, k) => [Math.round(at / 3600), k]));
  const relProTag = new Map();
  const rel = [];
  for (let i = 0; i < vA.at.length; i++) {
    const k = stundeB.get(Math.round(vA.at[i] / 3600));
    if (k === undefined || !Number.isFinite(reiheA.low[i]) || !Number.isFinite(reiheB.low[k])) continue;
    const x = ((reiheB.low[k] - 1) * (1 - gebuehrB) - reiheA.low[i]) / reiheA.low[i];
    rel.push(x);
    let a = relProTag.get(vA.tag[i]);
    if (!a) relProTag.set(vA.tag[i], (a = []));
    a.push(x);
  }
  const tagRel = new Map([...relProTag].filter(([, a]) => a.length >= 6).map(([t, a]) => [t, median(a)]));
  if (tagRel.size < opt.haeuserTage) return null;
  const tage = [...tagRel.keys()].sort((a, b) => a - b);
  const traegt = tage.filter((t) => tagRel.get(t) > 0).length / tage.length;
  const tmA = tagesMedian(vA, reiheA), tmB = tagesMedian(vB, reiheB);
  const gewinne = [], preise = [];
  for (const t of tage) {
    const vorher = tage.filter((d) => d < t).slice(-3).map((d) => tagRel.get(d));
    if (vorher.length < 2 || median(vorher) <= opt.minEffekt || !tmA.has(t) || !tmB.has(t + 1)) continue;
    gewinne.push((tmB.get(t + 1) - 1) * (1 - gebuehrB) - tmA.get(t));
    preise.push(tmA.get(t));
  }
  return {
    art: "haeuser", tage: tagRel.size, effekt: rund(median(rel)), traegt: rund(traegt, 2),
    regel: { kaufHaus: vA.house.kind, verkaufHaus: vB.house.kind },
    backtest: backtestErgebnis(gewinne, preise),
  };
}

export function einbruchKandidat(v, reihe, gebuehr, opt = STANDARD) {
  const tm = tagesMedian(v, reihe);
  if (tm.size < opt.einbruchTage) return null;
  const tage = [...tm.keys()].sort((a, b) => a - b);
  const ref = new Map();
  for (const t of tage) {
    const vorher = tage.filter((d) => d < t && d >= t - 3).map((d) => tm.get(d));
    if (vorher.length >= 2) ref.set(t, median(vorher));
  }
  const gewinne = [], preise = [], wann = [];
  let letzte = -Infinity;
  for (let i = 0; i < reihe.low.length; i++) {
    const r = ref.get(v.tag[i]);
    if (!r || !Number.isFinite(reihe.low[i]) || reihe.low[i] >= opt.einbruchFaktor * r || v.at[i] - letzte < 12 * 3600) continue;
    letzte = v.at[i];
    wann.push({ wochentag: v.wochentag[i], stunde: v.stunde[i] });
    const spaeter = [];
    for (let k = i + 1; k < v.at.length && v.at[k] - v.at[i] <= 48 * 3600; k++) {
      if (v.at[k] - v.at[i] >= 24 * 3600 && Number.isFinite(reihe.low[k])) spaeter.push(reihe.low[k]);
    }
    if (spaeter.length < 6) continue;
    gewinne.push((median(spaeter) - 1) * (1 - gebuehr) - reihe.low[i]);
    preise.push(reihe.low[i]);
  }
  if (wann.length < 2) return null;
  const proWt = Array(7).fill(0);
  for (const w of wann) proWt[w.wochentag]++;
  return {
    art: "einbruch", tage: tm.size, effekt: preise.length ? rund(median(gewinne.map((g, i) => g / preise[i]))) : null,
    regel: { unter: opt.einbruchFaktor, verkaufNachStunden: [24, 48] },
    einbrueche: wann.length, proWochentag: proWt,
    backtest: backtestErgebnis(gewinne, preise),
  };
}

export function nachfrageKandidat(v, reihe, opt = STANDARD) {
  const proH = Array(24).fill(0), stunden = Array(24).fill(0), tage = new Set();
  for (let i = 0; i < reihe.weg.length; i++) {
    if (!Number.isFinite(reihe.weg[i])) continue;
    proH[v.stunde[i]] += reihe.weg[i];
    stunden[v.stunde[i]]++;
    tage.add(v.tag[i]);
  }
  if (tage.size < opt.nachfrageTage) return null;
  const jeStunde = proH.map((w, h) => (stunden[h] ? w / stunden[h] : NaN));
  const summe = jeStunde.reduce((s, x) => s + (Number.isFinite(x) ? x : 0), 0);
  if (!(summe > 0)) return null;
  // Das stärkste Fenster aus 4 Stunden (über Mitternacht hinweg).
  let best = 0, bestAnteil = 0;
  for (let h = 0; h < 24; h++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += Number.isFinite(jeStunde[(h + k) % 24]) ? jeStunde[(h + k) % 24] : 0;
    if (s / summe > bestAnteil) { bestAnteil = s / summe; best = h; }
  }
  return {
    art: "nachfrage", tage: tage.size, effekt: rund(bestAnteil / (4 / 24) - 1),
    regel: { vonStunde: best, bisStunde: (best + 4) % 24, anteil: rund(bestAnteil, 2) },
    profil: jeStunde.map((x) => rund(x, 1)),
    backtest: null,
  };
}

// ---------------------------------------------------------------------------
// Alles zusammen
// ---------------------------------------------------------------------------
// Paare von Häusern, die ein Charakter handeln kann: ein Fraktionshaus und das neutrale (beide Richtungen).
export function hausPaare(verlaeufe) {
  const paare = [];
  for (const a of verlaeufe) for (const b of verlaeufe) {
    if (a === b) continue;
    if ((a.house.kind === "Neutral") !== (b.house.kind === "Neutral")) paare.push([a, b]);
  }
  return paare;
}

// Bewertung zum Sortieren: erwarteter Gewinn je Tag in Kupfer (je Handel × Menge, bei wenig Handel gedämpft). Bei
// Häusern zählt die dünnere Seite: gekauft wird im einen Haus, verkauft im anderen, und mehr als dort weggeht oder
// angeboten wird, lässt sich nicht handeln.
function wert(k) {
  const bt = k.backtest;
  const menge = k.art === "haeuser" && k.liquiditaetVerkauf
    ? Math.min(tagesMenge(k.liquiditaet), tagesMenge(k.liquiditaetVerkauf))
    : tagesMenge(k.liquiditaet);
  // Nachfrage ist ein Hinweis (wann einstellen), kein Handel: gedämpft, damit sie die Handelsmuster nicht verdrängt.
  if (k.art === "nachfrage") return Math.min(3, k.effekt ?? 0) * (k.preis ?? 0) * menge * 0.01;
  if (!bt || !bt.handel) return Math.max(0, k.effekt ?? 0) * (k.preis ?? 0) * menge * 0.25;
  const quote = bt.gewonnen / bt.handel;
  return Math.max(0, bt.schnittGewinn) * menge * quote * Math.min(1, bt.handel / 4);
}

// Ist das Verkaufshaus einer Spanne zu dünn (STANDARD.minVerkaufAngebote)?
function duenn(l, o) {
  if (!l) return true;
  return l.angebote < o.minVerkaufAngebote && !((l.wegProTag ?? 0) >= o.minVerkaufAngebote);
}

// verlaeufe: [Verlauf] (je Haus einer). Gibt die Kandidaten sortiert zurück, höchstens opt.maxKandidaten, dazu
// was wegfiel (Zahlen je Grund, für den Bericht).
export function kandidaten(verlaeufe, opt = {}) {
  const o = { ...STANDARD, ...opt };
  const alle = [];
  const weg = { zuWenigEffekt: 0, verlustImBacktest: 0, zuWenigGold: 0, duenneVerkaufsseite: 0 };
  const basis = (v, id, reihe) => ({ house: v.house.id, haus: v.house.kind, item: id, preis: Math.round(median(reihe.low)) || null,
    liquiditaet: liquiditaet(v, reihe) });
  for (const v of verlaeufe) {
    const g = GEBUEHR[v.house.kind] ?? 0.05;
    for (const [id, reihe] of v.reihen) {
      const b = basis(v, id, reihe);
      if (!b.preis) continue;
      for (const k of [wochentagKandidat(v, reihe, g, o), uhrzeitKandidat(v, reihe, g, o), einbruchKandidat(v, reihe, g, o), nachfrageKandidat(v, reihe, o)]) {
        if (k) alle.push({ ...b, ...k });
      }
    }
  }
  for (const [vA, vB] of hausPaare(verlaeufe)) {
    const g = GEBUEHR[vB.house.kind] ?? 0.05;
    for (const [id, reiheA] of vA.reihen) {
      const reiheB = vB.reihen.get(id);
      if (!reiheB) continue;
      const b = basis(vA, id, reiheA);
      if (!b.preis) continue;
      const k = haeuserKandidat(vA, reiheA, vB, reiheB, g, o);
      if (k) alle.push({ ...b, ...k, liquiditaetVerkauf: liquiditaet(vB, reiheB) });
    }
  }
  const behalten = [];
  for (const k of alle) {
    const bt = k.backtest;
    if (k.art !== "nachfrage" && !((k.effekt ?? 0) > o.minEffekt)) { weg.zuWenigEffekt++; continue; }
    if (k.art === "nachfrage" && !((k.effekt ?? 0) > 0.5)) { weg.zuWenigEffekt++; continue; }
    if (bt && bt.handel >= 2 && bt.schnittGewinn <= 0) { weg.verlustImBacktest++; continue; }
    if (k.art === "haeuser" && duenn(k.liquiditaetVerkauf, o)) { weg.duenneVerkaufsseite++; continue; }
    k.wert = Math.round(wert(k));
    if (k.art !== "nachfrage" && k.wert < o.minTagesGewinn) { weg.zuWenigGold++; continue; }
    behalten.push(k);
  }
  behalten.sort((a, b) => b.wert - a.wert);
  // Höchstens die Hälfte der Plätze für eine Art, damit eine laute Art die anderen nicht verdrängt.
  const proArt = new Map(), auswahl = [];
  for (const k of behalten) {
    const n = proArt.get(k.art) || 0;
    if (n >= Math.ceil(o.maxKandidaten / 2)) continue;
    proArt.set(k.art, n + 1);
    auswahl.push(k);
    if (auswahl.length >= o.maxKandidaten) break;
  }
  auswahl.forEach((k, i) => { k.id = `${k.art}-${k.house}-${k.item}` + (k.art === "haeuser" ? `-${k.regel.verkaufHaus}` : ""); k.platz = i + 1; });
  return { kandidaten: auswahl, gefunden: alle.length, nachFilter: behalten.length, weg };
}

// Marktweite Tage: an welchen Tagen die meisten ausgewählten Gegenstände eines Hauses zugleich billiger oder teurer
// als üblich waren (Median über alle, mehr als 7 % Abweichung). Hinweis auf Ereignisse (Patch, Wartung, Feiertag).
export function marktTage(verlaeufe) {
  const out = [];
  for (const v of verlaeufe) {
    const proTag = new Map();
    for (const reihe of v.reihen.values()) {
      const tm = tagesMedian(v, reihe);
      const ref = bezug(tm);
      for (const [t, x] of tm) if (ref.has(t)) {
        let a = proTag.get(t);
        if (!a) proTag.set(t, (a = []));
        a.push(x / ref.get(t));
      }
    }
    for (const [t, a] of [...proTag].sort((x, y) => x[0] - y[0])) {
      const m = median(a);
      if (a.length >= 20 && Math.abs(m - 1) > 0.07) out.push({ haus: v.house.kind, tag: t, abweichung: rund(m - 1), gegenstaende: a.length });
    }
  }
  return out;
}

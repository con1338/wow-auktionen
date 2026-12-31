// Musterauswertung, der rechnende Teil: aus dem Stundenverlauf (rohe Scans) je Gegenstand und Haus Kandidaten für
// Muster suchen und jeden an der Vergangenheit prüfen (Backtest). Ohne Ein- und Ausgabe, damit es sich an Beispieldaten
// testen lässt; Datenbank und Claude-Aufruf stehen in scripts/muster-analyse.mjs.
//
// Arten von Kandidaten (art), geordnet danach, wie wenig sie an eine Zeit binden:
//   haeuser    in einem Haus dauerhaft billiger als im anderen (nur Paare, die ein Charakter handeln kann)
//   grenze     beim Reinschauen kaufen, wenn der Preis unter einer festen Grenze liegt, später weg, sobald 10 % bleiben
//   wochentag  an einem Wochentag billig, an einem anderen teuer (Berliner Kalendertage)
//   uhrzeit    in einem Fenster von 4 Stunden billig, in einem anderen teuer (Berliner Stunden)
//
// Warum so (geprüft am 31.12.2026 an 22 Tagen Horde und neutral, Regel aus der ersten Hälfte, gehandelt in der zweiten):
//   - Spannen zwischen den Häusern halten: 804 von 866 mit über 10 % blieben im Plus.
//   - Uhrzeiten taugen bei der Horde ab etwa 10 % gelerntem Vorteil, mit Fenstern von 4 Stunden besser als mit einer
//     Stunde. Im neutralen Haus frisst die Gebühr von 15 % sie auf.
//   - „Einbrüche“ (kurz unter 70 % des Üblichen; die frühere Art einbruch) dauerten oft nur einen einzigen Scan oder
//     waren der Anfang eines Preissturzes. Wer erst in der zweiten Stunde kam, verlor im Mittel Geld. Darum gibt es
//     sie nicht mehr; an ihre Stelle tritt grenze, gerechnet für jemanden, der einmal am Tag zu wechselnder Stunde kommt.
//   - Wann Käufer zugreifen (früher die Art nachfrage) ist kein Handel, sondern steht als kaeufer beim Kandidaten.
//
// Wochentag und Uhrzeit vergleichen den Preis mit einem Bezugswert (Median der Tagesmediane von 3 Tagen davor bis 3
// danach), damit ein Trend sie nicht überdeckt; ein Profil ist der auf 0,5–2 begrenzte Mittelwert dieser Verhältnisse.
//
// Backtest: immer „walk-forward“. Die Regel (welcher Tag, welche Stunde, welche Grenze, ob die Spanne trägt) wird nur
// aus Daten gewählt, die vor dem Handelstag liegen, und dann an diesem Tag gehandelt. Nicht eingerechnet: die
// Einstellgebühr (sie hängt am Händlerpreis, den die Daten nicht kennen) und ob das Stück zu diesem Preis wirklich
// verkauft wird; dafür steht bei jedem Kandidaten der Umsatz (flow), soweit es ihn schon gibt.

// Gebühr des Auktionshauses vom Verkaufspreis: Fraktionshäuser 5 %, das neutrale Haus (Schwarzmeerräuber) 15 %.
export const GEBUEHR = { Alliance: 0.05, Horde: 0.05, Neutral: 0.15 };
const WOCHENTAGE = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
export const wochentagName = (w) => WOCHENTAGE[w] ?? "?";
export const FENSTER = 4; // Stunden je Kauf- und Verkaufsfenster (uhrzeit)
const BESUCH = 23; // grenze: so viele Scans (Stunden) zwischen zwei Besuchen, damit die Stunde durch den Tag wandert

// Schwellen; die Tests und --wenig-daten setzen andere.
export const STANDARD = {
  wochentagTage: 28, // vier Wochen: mit zweien ist ein Wochentag nicht von einer schlechten Woche zu trennen
  uhrzeitTage: 10,
  haeuserTage: 7,
  grenzeTage: 10, // 7 Tage für die erste Grenze und ein paar zum Handeln
  minEffekt: 0.1, // 10 % nach Gebühr; darunter hielt in den echten Daten kaum etwas
  minQuote: 0.6, // Anteil der Käufe mit Gewinn im Backtest
  minTagesGewinn: 10000, // erwarteter Gewinn je Tag in Kupfer (1 Gold) mit der eigenen Menge (tagesMenge)
  // Mit wenigen Angeboten ist der Tiefstpreis das Gebot eines einzelnen Verkäufers, kein Marktpreis, und der Backtest
  // handelt gegen genau dieses Gebot. Bei Häusern genügt am Verkaufsort auch belegter Umsatz (flow).
  minAngebote: 8,
  minVerkaufAngebote: 5,
  minUmsatz: 5, // Stück weg je Tag
  anteil: 0.1, // vom Umsatz eines Tages traut die Rechnung einem Spieler höchstens so viel zu …
  maxStueck: 200, // … und nie mehr als so viele Stück am Tag
  ziel: 0.1, // so viel soll nach Gebühr bleiben: daraus folgt der höchste Kaufpreis (preise.kaufenBis)
  grenzeQuantil: 0.1, // grenze: so tief lag der Preis in einem Zehntel der Stunden der letzten 7 Tage
  grenzeMaxTage: 7, // grenze: verkauft wird, sobald ziel erreicht ist, spätestens nach so vielen Tagen
  maxKandidaten: 24,
  maxJeArt: 8,
  maxJeGegenstand: 2,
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
// Mittel über FENSTER Stunden ab jeder Stunde (über Mitternacht hinweg); fehlt mehr als die Hälfte davon, NaN.
const fenster = (a) => a.map((_, h) => {
  let s = 0, n = 0;
  for (let k = 0; k < FENSTER; k++) { const x = a[(h + k) % a.length]; if (Number.isFinite(x)) { s += x; n++; } }
  return n * 2 >= FENSTER ? s / n : NaN;
});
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
export function tagesMedian(v, reihe, minStunden = 6) {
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

// trades: [{ gewinn, preis, tag }] in Kupfer je Stück. zuletzt: nur die Käufe der letzten 7 Tage vor bisTag (hält das
// Muster noch?). je: durch so viele teilen (grenze spielt 23 Besucher zugleich durch, gemeint ist einer).
// opt.mitKaeufen: die einzelnen Käufe mitgeben (für den Test, dass keine Regel in die Zukunft schaut).
function backtestErgebnis(trades, bisTag, opt, je = 1) {
  const kurz = (t) => {
    const n = t.length, handel = Math.round((n / je) * 10) / 10;
    return {
      handel, gewonnen: n ? Math.round((t.filter((x) => x.gewinn > 0).length / n) * handel * 10) / 10 : 0,
      schnittRendite: n ? rund(t.reduce((s, x) => s + x.gewinn / x.preis, 0) / n) : null,
    };
  };
  const n = trades.length;
  return {
    methode: "walk-forward", ...kurz(trades),
    quote: n ? rund(trades.filter((x) => x.gewinn > 0).length / n, 2) : null,
    schnittGewinn: n ? Math.round(trades.reduce((s, x) => s + x.gewinn, 0) / n) : null,
    medianGewinn: n ? Math.round(median(trades.map((x) => x.gewinn))) : null,
    zuletzt: kurz(trades.filter((x) => x.tag > bisTag - 7)),
    ...(opt.mitKaeufen ? { kaeufe: trades } : {}),
  };
}

const letzterTag = (v) => v.tag[v.tag.length - 1];
// Gibt es für m (Map tag → Wert) noch Daten aus den letzten Tagen des Hauses? Sonst ist der Gegenstand dort weg, und
// „üblich“ wäre ein Preis von vor Wochen.
export const frisch = (v, m) => Math.max(...m.keys()) >= letzterTag(v) - 2;
// Median der letzten n Werte einer Map tag → Wert.
export const zuletztMedian = (m, n) => median([...m.keys()].sort((a, b) => a - b).slice(-n).map((t) => m.get(t)));
// Was nach dem Verkauf (1 Kupfer unter dem Tiefstpreis) übrig bleibt, und der höchste Kaufpreis, bei dem ziel bleibt.
export const erloes = (preis, gebuehr) => (preis - 1) * (1 - gebuehr);
const kaufenBis = (verkauf, gebuehr, o) => Math.max(1, Math.floor(erloes(verkauf, gebuehr) / (1 + o.ziel)));
function quantil(werte, q) {
  const a = [...werte].sort((x, y) => x - y);
  return a.length ? a[Math.min(a.length - 1, Math.floor(q * a.length))] : NaN;
}

// Menge der letzten 14 Tage: Stück und Angebote im Median, Stück weg je Tag (flow).
export function liquiditaet(v, reihe) {
  const ab = letzterTag(v) - 14;
  const wegProTag = new Map(), flussStunden = new Map(), units = [], offers = [];
  for (let i = 0; i < reihe.weg.length; i++) {
    if (v.tag[i] <= ab) continue;
    units.push(reihe.units[i]);
    offers.push(reihe.offers[i]);
    if (!Number.isFinite(reihe.weg[i])) continue;
    wegProTag.set(v.tag[i], (wegProTag.get(v.tag[i]) || 0) + reihe.weg[i]);
    flussStunden.set(v.tag[i], (flussStunden.get(v.tag[i]) || 0) + 1);
  }
  // Nur Tage mit mindestens 12 Stunden flow, hochgerechnet auf 24.
  const tage = [...wegProTag].filter(([t]) => flussStunden.get(t) >= 12).map(([t, w]) => (w * 24) / flussStunden.get(t));
  return {
    stueck: Math.round(median(units)) || 0,
    angebote: Math.round(median(offers)) || 0,
    wegProTag: tage.length ? Math.round(median(tage)) : null,
    flussTage: tage.length,
  };
}
// Was ein einzelner Spieler je Tag davon handeln könnte: ein Zehntel des Umsatzes, ohne flow ein Viertel der Angebote.
const eigeneMenge = (l, o) => Math.max(1, Math.min(o.maxStueck, Math.round(l.wegProTag != null ? l.wegProTag * o.anteil : Math.min(l.angebote, 20) / 4)));
// Bei Häusern zählt die dünnere Seite: gekauft wird im einen Haus, verkauft im anderen.
export const tagesMenge = (k, o = STANDARD) => (k.liquiditaetVerkauf
  ? Math.min(eigeneMenge(k.liquiditaet, o), eigeneMenge(k.liquiditaetVerkauf, o)) : eigeneMenge(k.liquiditaet, o));

// Die 4 Stunden, in denen Käufer am meisten zugreifen (flow), wenn sie klar herausstechen, sonst null.
export function kaeuferZeit(v, reihe) {
  const summe = Array(24).fill(0), stunden = Array(24).fill(0);
  for (let i = 0; i < reihe.weg.length; i++) if (Number.isFinite(reihe.weg[i])) { summe[v.stunde[i]] += reihe.weg[i]; stunden[v.stunde[i]]++; }
  if (stunden.some((n) => n < 2)) return null;
  const jeStunde = summe.map((w, h) => w / stunden[h]);
  const alle = jeStunde.reduce((s, x) => s + x, 0);
  if (!(alle > 0)) return null;
  const f = fenster(jeStunde), von = argmax(f), anteil = (f[von] * FENSTER) / alle;
  return anteil >= 0.25 ? { vonStunde: von, bisStunde: (von + FENSTER) % 24, anteil: rund(anteil, 2) } : null; // gleichmäßig wären 0,17
}

// ---------------------------------------------------------------------------
// Die Kandidaten
// ---------------------------------------------------------------------------
export function haeuserKandidat(vA, reiheA, vB, reiheB, gebuehrB, opt = STANDARD) {
  const stundeB = new Map(vB.at.map((at, k) => [Math.round(at / 3600), k]));
  const relProTag = new Map();
  for (let i = 0; i < vA.at.length; i++) {
    const k = stundeB.get(Math.round(vA.at[i] / 3600));
    if (k === undefined || !Number.isFinite(reiheA.low[i]) || !Number.isFinite(reiheB.low[k])) continue;
    let a = relProTag.get(vA.tag[i]);
    if (!a) relProTag.set(vA.tag[i], (a = []));
    a.push((erloes(reiheB.low[k], gebuehrB) - reiheA.low[i]) / reiheA.low[i]);
  }
  const tagRel = new Map([...relProTag].filter(([, a]) => a.length >= 6).map(([t, a]) => [t, median(a)]));
  if (tagRel.size < opt.haeuserTage || !frisch(vA, tagRel) || !frisch(vB, tagRel)) return null;
  const tage = [...tagRel.keys()].sort((a, b) => a - b);
  const traegt = tage.filter((t) => tagRel.get(t) > 0).length / tage.length;
  const tmA = tagesMedian(vA, reiheA), tmB = tagesMedian(vB, reiheB);
  const trades = [];
  for (const t of tage) {
    const vorher = tage.filter((d) => d < t).slice(-3).map((d) => tagRel.get(d));
    if (vorher.length < 2 || median(vorher) <= opt.minEffekt || !tmA.has(t) || !tmB.has(t + 1)) continue;
    trades.push({ gewinn: erloes(tmB.get(t + 1), gebuehrB) - tmA.get(t), preis: tmA.get(t), tag: t });
  }
  const verkaufen = Math.round(zuletztMedian(tmB, 3)), ueblich = Math.round(zuletztMedian(tmA, 3));
  if (!(verkaufen > 0) || !(ueblich > 0)) return null;
  return {
    art: "haeuser", tage: tagRel.size, effekt: rund(zuletztMedian(tagRel, 7)), traegt: rund(traegt, 2),
    regel: { kaufHaus: vA.house.kind, verkaufHaus: vB.house.kind },
    preise: { kaufen: ueblich, kaufenBis: kaufenBis(verkaufen, gebuehrB, opt), verkaufen, ueblich },
    jeTag: 1, backtest: backtestErgebnis(trades, letzterTag(vA), opt),
  };
}

// Preisgrenze: Wer einmal am Tag zu irgendeiner Stunde hereinschaut, kauft, wenn der Preis unter dem unteren Zehntel der
// letzten 7 Tage liegt, und verkauft bei einem späteren Besuch, sobald nach Gebühr ziel bleibt, spätestens nach
// grenzeMaxTage. Vorsichtig gerechnet: Der Preis muss zwei Scans nacheinander gegolten haben (ein einzelnes Angebot, das
// nach einer Stunde weg ist, zählt nicht); gekauft wird zum höheren der beiden, verkauft zum niedrigeren.
export function grenzeKandidat(v, reihe, gebuehr, opt = STANDARD) {
  const tm = tagesMedian(v, reihe);
  if (tm.size < opt.grenzeTage || !frisch(v, tm)) return null;
  const low = reihe.low, n = low.length, proTag = new Map();
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(low[i])) continue;
    if (!proTag.has(v.tag[i])) proTag.set(v.tag[i], []);
    proTag.get(v.tag[i]).push(low[i]);
  }
  // Die Grenze eines Tages: aus den 7 Tagen davor (mindestens 4 Tage voll Scans).
  const grenzeAm = (t) => {
    const a = [];
    for (let d = t - 7; d < t; d++) if (proTag.has(d)) a.push(...proTag.get(d));
    return a.length >= 96 ? quantil(a, opt.grenzeQuantil) : NaN;
  };
  const grenzen = new Map([...new Set(v.tag)].map((t) => [t, grenzeAm(t)]));
  const beide = (i) => i > 0 && Number.isFinite(low[i]) && Number.isFinite(low[i - 1]);
  const kauf = low.map((x, i) => (beide(i) ? Math.max(x, low[i - 1]) : NaN));
  const verkauf = low.map((x, i) => (beide(i) ? erloes(Math.min(x, low[i - 1]), gebuehr) : NaN));

  const trades = [];
  for (let o = 0; o < BESUCH; o++) {
    let pos = null, letzter = -1;
    const zu = (i) => { trades.push({ gewinn: verkauf[i] - pos.preis, preis: pos.preis, tag: pos.tag, von: v.at[pos.i], bis: v.at[i] }); pos = null; };
    for (let i = o; i < n; i += BESUCH) {
      if (!Number.isFinite(kauf[i])) continue;
      letzter = i;
      if (pos) {
        if (verkauf[i] >= pos.preis * (1 + opt.ziel) || v.tag[i] - pos.tag >= opt.grenzeMaxTage) zu(i);
      } else if (kauf[i] <= grenzen.get(v.tag[i]) && i + 48 < n) pos = { preis: kauf[i], tag: v.tag[i], i };
    }
    if (pos && letzter > pos.i) zu(letzter); // am Ende der Daten noch offen: zum letzten gesehenen Preis bewertet
  }
  // Wie oft und wie lange es in den letzten 14 Tagen so billig war wie die Grenze von heute (die auf der Seite steht, nicht
  // die der damaligen Tage), und wann: phasen [erster Scan, letzter Scan, tiefster Preis].
  const bis = letzterTag(v), grenze = Math.floor(grenzeAm(bis + 1)), ueblich = Math.round(zuletztMedian(tm, 7));
  if (!(grenze > 0) || !(ueblich > 0)) return null;
  const tageDa = new Set(), tageErreicht = new Set(), phasen = [];
  let offen = null;
  for (let i = 0; i < n; i++) {
    if (v.tag[i] <= bis - 14) continue;
    if (beide(i)) tageDa.add(v.tag[i]);
    if (!(kauf[i] <= grenze)) { offen = null; continue; }
    tageErreicht.add(v.tag[i]);
    if (!offen) phasen.push((offen = [v.at[i - 1], 0, low[i - 1], 1]));
    offen[1] = v.at[i];
    offen[2] = Math.min(offen[2], low[i]);
    offen[3]++;
  }
  const handelsTage = [...grenzen.values()].filter(Number.isFinite).length;
  const backtest = backtestErgebnis(trades, bis, opt, BESUCH);
  return {
    art: "grenze", tage: tm.size, effekt: rund((erloes(ueblich, gebuehr) - grenze) / grenze),
    regel: { quantil: opt.grenzeQuantil, maxTage: opt.grenzeMaxTage, verkaufAb: Math.ceil((grenze * (1 + opt.ziel)) / (1 - gebuehr)) + 1 },
    preise: { kaufen: grenze, kaufenBis: grenze, verkaufen: ueblich, ueblich },
    erreicht: { tage: tageErreicht.size, von: tageDa.size, stunden: phasen.length ? Math.round(median(phasen.map((x) => x[3]))) : null,
      zuletzt: phasen.slice(-5).map(([a, b, tief]) => [a, b, tief]) },
    haltenTage: trades.length ? rund(median(trades.map((x) => (x.bis - x.von) / 86400)), 1) : null,
    jeTag: handelsTage ? rund(backtest.handel / handelsTage) : 0, backtest,
  };
}

export function wochentagKandidat(v, reihe, gebuehr, opt = STANDARD) {
  const tm = tagesMedian(v, reihe);
  if (tm.size < opt.wochentagTage || !frisch(v, tm)) return null;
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
  const trades = [];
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
    trades.push({ gewinn: erloes(tm.get(verkauf), gebuehr) - tm.get(t), preis: tm.get(t), tag: t });
  }
  const ueblich = zuletztMedian(tm, 7), verkaufen = Math.round(ueblich * voll[b]);
  return {
    art: "wochentag", tage: tm.size, effekt: rund(effekt),
    regel: { kaufTag: a, verkaufTag: b, kauf: wochentagName(a), verkauf: wochentagName(b) },
    preise: { kaufen: Math.round(ueblich * voll[a]), kaufenBis: kaufenBis(verkaufen, gebuehr, opt), verkaufen, ueblich: Math.round(ueblich) },
    profil: voll.map((x) => rund(x)),
    jeTag: rund(1 / 7), backtest: backtestErgebnis(trades, letzterTag(v), opt),
  };
}

// Das billigste und das teuerste Fenster eines Stundenprofils, ohne Überschneidung: [Kaufstunde, Verkaufsstunde] oder null.
function fensterWahl(profil) {
  const f = fenster(profil), a = argmin(f);
  if (a < 0) return null;
  const b = argmax(f.map((x, h) => { const d = (h - a + 24) % 24; return d >= FENSTER && d <= 24 - FENSTER ? x : NaN; }));
  return b < 0 ? null : { a, b, kauf: f[a], verkauf: f[b] };
}

export function uhrzeitKandidat(v, reihe, gebuehr, opt = STANDARD) {
  const tm = tagesMedian(v, reihe);
  if (tm.size < opt.uhrzeitTage || !frisch(v, tm)) return null;
  const ref = bezug(tm);
  const punkte = [];
  const preis = new Map(); // tag * 24 + stunde → Preis des ersten Scans der Stunde
  for (let i = 0; i < reihe.low.length; i++) {
    if (!Number.isFinite(reihe.low[i])) continue;
    const key = v.tag[i] * 24 + v.stunde[i];
    if (!preis.has(key)) preis.set(key, reihe.low[i]);
    if (ref.has(v.tag[i])) punkte.push({ tag: v.tag[i], h: v.stunde[i], r: reihe.low[i] / ref.get(v.tag[i]) });
  }
  const ganz = new Profil(24);
  for (const p of punkte) ganz.add(p.h, p.r);
  const voll = ganz.werte(), wahl = fensterWahl(voll);
  if (!wahl) return null;
  const effekt = (wahl.verkauf * (1 - gebuehr)) / wahl.kauf - 1;
  // Der Median der Preise in den FENSTER Stunden ab key (mindestens die Hälfte davon muss da sein).
  const imFenster = (key) => {
    const a = [];
    for (let k = 0; k < FENSTER; k++) if (preis.has(key + k)) a.push(preis.get(key + k));
    return a.length * 2 >= FENSTER ? median(a) : NaN;
  };
  const trades = [];
  const tage = [...new Set(v.tag)].sort((x, y) => x - y);
  const bisher = new Profil(24);
  let n = 0; // punkte sind nach Zeit geordnet, also auch nach Tag
  for (const t of tage) {
    while (n < punkte.length && punkte[n].tag <= t - 4) { bisher.add(punkte[n].h, punkte[n].r); n++; }
    const w = fensterWahl(bisher.werte());
    if (!w || (w.verkauf * (1 - gebuehr)) / w.kauf - 1 <= 0) continue;
    const kauf = imFenster(t * 24 + w.a), verkauf = imFenster(t * 24 + w.a + ((w.b - w.a + 24) % 24));
    if (Number.isFinite(kauf) && Number.isFinite(verkauf)) trades.push({ gewinn: erloes(verkauf, gebuehr) - kauf, preis: kauf, tag: t });
  }
  const ueblich = zuletztMedian(tm, 3), verkaufen = Math.round(ueblich * wahl.verkauf);
  return {
    art: "uhrzeit", tage: tm.size, effekt: rund(effekt),
    regel: { kaufStunde: wahl.a, kaufBis: (wahl.a + FENSTER) % 24, verkaufStunde: wahl.b, verkaufBis: (wahl.b + FENSTER) % 24 },
    preise: { kaufen: Math.round(ueblich * wahl.kauf), kaufenBis: kaufenBis(verkaufen, gebuehr, opt), verkaufen, ueblich: Math.round(ueblich) },
    profil: voll.map((x) => rund(x)),
    jeTag: 1, backtest: backtestErgebnis(trades, letzterTag(v), opt),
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

// Zu dünner Markt? Bei Häusern entscheidet der Verkaufsort (STANDARD.minVerkaufAngebote, minUmsatz).
function duenn(k, o) {
  const l = k.liquiditaetVerkauf ?? k.liquiditaet, min = k.liquiditaetVerkauf ? o.minVerkaufAngebote : o.minAngebote;
  if (l.wegProTag != null && l.wegProTag < o.minUmsatz) return true;
  return l.angebote < min && !(k.liquiditaetVerkauf && l.wegProTag != null);
}

// Warum ein Kandidat wegfällt (Schlüssel in weg), oder null, wenn er bleibt. Setzt k.menge, k.gewinn (je Stück nach
// Gebühr: zu den heutigen Preisen, höchstens so viel wie im Backtest) und k.wert (erwarteter Gewinn je Tag in Kupfer:
// gewinn × eigene Menge × Käufe je Tag, bei wenig Handel gedämpft).
function aussortiert(k, o) {
  if (duenn(k, o)) return "duennerMarkt";
  if (!(k.effekt >= o.minEffekt)) return "zuWenigEffekt";
  const bt = k.backtest;
  if (bt.handel < 2 || k.erreicht?.tage === 0) return "zuWenigHandel";
  if (!(bt.schnittGewinn > 0) || bt.quote < o.minQuote) return "verlustImBacktest";
  if (k.art !== "wochentag" && bt.zuletzt.handel >= 1 && !(bt.zuletzt.schnittRendite > 0)) return "zuletztVerlust";
  k.menge = tagesMenge(k, o);
  k.gewinn = Math.round(Math.min(bt.schnittGewinn, erloes(k.preise.verkaufen, GEBUEHR[k.regel.verkaufHaus ?? k.haus] ?? 0.05) - k.preise.kaufen));
  k.wert = Math.round(k.gewinn * k.menge * k.jeTag * Math.min(1, bt.handel / 4));
  return k.wert < o.minTagesGewinn ? "zuWenigGold" : null;
}

// verlaeufe: [Verlauf] (je Haus einer). Gibt die Kandidaten sortiert zurück, höchstens opt.maxKandidaten, dazu
// was wegfiel (Zahlen je Grund, für den Bericht).
export function kandidaten(verlaeufe, opt = {}) {
  const o = { ...STANDARD, ...opt };
  const alle = [];
  const weg = { duennerMarkt: 0, zuWenigEffekt: 0, zuWenigHandel: 0, verlustImBacktest: 0, zuletztVerlust: 0, zuWenigGold: 0 };
  const basis = (v, id, reihe) => ({ house: v.house.id, haus: v.house.kind, item: id, preis: Math.round(median(reihe.low)) || null,
    liquiditaet: liquiditaet(v, reihe), kaeufer: kaeuferZeit(v, reihe) });
  for (const v of verlaeufe) {
    if (!v.scans) continue;
    const g = GEBUEHR[v.house.kind] ?? 0.05;
    for (const [id, reihe] of v.reihen) {
      const b = basis(v, id, reihe);
      if (!b.preis) continue;
      for (const k of [grenzeKandidat(v, reihe, g, o), wochentagKandidat(v, reihe, g, o), uhrzeitKandidat(v, reihe, g, o)]) {
        if (k) alle.push({ ...b, ...k });
      }
    }
  }
  for (const [vA, vB] of hausPaare(verlaeufe.filter((v) => v.scans))) {
    const g = GEBUEHR[vB.house.kind] ?? 0.05;
    for (const [id, reiheA] of vA.reihen) {
      const reiheB = vB.reihen.get(id);
      if (!reiheB) continue;
      const k = haeuserKandidat(vA, reiheA, vB, reiheB, g, o);
      // Käufer: am Verkaufsort.
      if (k) alle.push({ ...basis(vA, id, reiheA), ...k, liquiditaetVerkauf: liquiditaet(vB, reiheB), kaeufer: kaeuferZeit(vB, reiheB) });
    }
  }
  const behalten = [];
  for (const k of alle) {
    const grund = aussortiert(k, o);
    if (grund) weg[grund]++;
    else behalten.push(k);
  }
  behalten.sort((a, b) => b.wert - a.wert);
  // Höchstens maxJeArt je Art und maxJeGegenstand je Gegenstand, damit weder eine laute Art noch ein Gegenstand die
  // Liste füllt.
  const proArt = new Map(), proItem = new Map(), auswahl = [];
  for (const k of behalten) {
    const n = proArt.get(k.art) || 0, m = proItem.get(k.item) || 0;
    if (n >= o.maxJeArt || m >= o.maxJeGegenstand) continue;
    proArt.set(k.art, n + 1);
    proItem.set(k.item, m + 1);
    auswahl.push(k);
    if (auswahl.length >= o.maxKandidaten) break;
  }
  auswahl.forEach((k, i) => { k.id = `${k.art}-${k.house}-${k.item}` + (k.art === "haeuser" ? `-${k.regel.verkaufHaus}` : ""); k.platz = i + 1; });
  return { kandidaten: auswahl, gefunden: alle.length, nachFilter: behalten.length, weg };
}

// Wohin der Markt eines Hauses geht: Median über alle Gegenstände, die letzten 3 Tage gegen die 3 Tage eine Woche davor.
export function marktTrend(verlaeufe) {
  const out = [];
  for (const v of verlaeufe) {
    if (!v.scans) continue;
    const bis = letzterTag(v), x = [];
    for (const reihe of v.reihen.values()) {
      const tm = tagesMedian(v, reihe);
      const um = (t) => median([t - 2, t - 1, t].map((d) => tm.get(d) ?? NaN));
      const r = um(bis) / um(bis - 7);
      if (Number.isFinite(r)) x.push(r);
    }
    if (x.length >= 20) out.push({ haus: v.house.kind, woche: rund(median(x) - 1), gegenstaende: x.length });
  }
  return out;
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

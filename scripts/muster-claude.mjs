// Musterauswertung, der Teil mit Claude: ein Aufruf der Messages-API mit den Kandidaten aus src/muster.js. Claude
// beurteilt und ordnet sie, sortiert Rauschen aus und nennt das Risiko; die Antwort ist JSON nach SCHEMA (structured
// outputs). Was zu tun ist (Preise, Häuser, Uhrzeiten), schreibt nicht Claude, sondern die Seite aus den gerechneten
// Zahlen: Das ist immer gleich aufgebaut, kann nicht danebenliegen und spart Ausgabe. Benutzt von scripts/muster-analyse.mjs.
// Denselben Aufruf mit einem anderen Auftrag (aufgabe) nimmt der Teil Farmen, siehe scripts/farm-claude.mjs.
//
// Kosten: hart begrenzt, bevor etwas abgeschickt wird. Die Eingabe wird gezählt (count_tokens), die Ausgabe ist durch
// max_tokens begrenzt (Denken zählt mit), und weil eine abgelehnte Anfrage serverseitig noch einmal auf einem
// Ersatzmodell laufen kann (fallbacks), zählt der schlimmste Fall doppelt. Passt das nicht unter maxKosten (je Lauf)
// und unter das, was von monatMax in den letzten 30 Tagen übrig ist, werden Kandidaten weggelassen (die schwächsten
// zuerst) und, wenn auch das nicht reicht, gar nichts geschickt.
//
// Abgeschnitten (stop_reason max_tokens): Bis 12/2026 gingen 40 Kandidaten mit langen Texten hinaus; Antwort und Denken
// brauchten 13.500 bis über 16.000 Token bei einer Grenze von 16.000, und 7 von 10 Läufen scheiterten. Jetzt sind es
// höchstens 24 mit kurzen Texten bei 24.000, und eine abgeschnittene Antwort wird einmal mit der besseren Hälfte der
// Kandidaten wiederholt, wenn das Budget des Laufs dafür noch reicht.
//
// Zugang: ANTHROPIC_API_KEY aus der Umgebung (auf dem Server in /etc/wow-auktionen.env), gelesen vom SDK selbst. Der
// Schlüssel erscheint in keiner Ausgabe.

// Preise in Dollar je Million Token [Eingabe, Ausgabe, Cache schreiben (5 min), Cache lesen], Stand 11/2026.
export const PREISE = {
  "claude-sonnet-5-5": [2, 10, 2.5, 0.1],
  "claude-sonnet-5": [2, 10, 2.5, 0.2],
  "claude-opus-5-5": [4, 20, 5, 0.2],
  "claude-haiku-5-5": [0.1, 0.5, 0.125, 0.01],
};
export const MODELL = "claude-sonnet-5-5";
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
// Zuschlag auf die gezählte Eingabe (das Schema, falls count_tokens es nicht ganz mitzählt).
const EINGABE_ZUSCHLAG = 1.1;
export const MAX_TOKENS = 24000;
const MIN_TOKENS = 4000;
const VERSUCHE = 2;

export const URTEILE = ["stark", "mittel", "schwach", "rauschen"];
export const SCHEMA = {
  type: "object",
  properties: {
    zusammenfassung: { type: "string" },
    bewertungen: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          urteil: { type: "string", enum: URTEILE },
          rang: { type: "integer" },
          einschaetzung: { type: "string" },
          risiko: { type: "string" },
        },
        required: ["id", "urteil", "rang", "einschaetzung", "risiko"],
        additionalProperties: false,
      },
    },
  },
  required: ["zusammenfassung", "bewertungen"],
  additionalProperties: false,
};

export const SYSTEM = `Du prüfst Handelsmuster im Auktionshaus von World of Warcraft: Forever (Regeln wie WoW Classic) für einen einzelnen Spieler. Er schaut unregelmäßig ins Auktionshaus, an manchen Tagen gar nicht, und kann es nicht stundenlang beobachten. Er kauft und verkauft immer selbst im Spiel; die Ergebnisse sind nur Hinweise auf seiner Webseite und im Addon.

Ein Programm hat die Kandidaten aus stündlichen Scans berechnet und geprüft:
- haeuser: in einem Haus dauerhaft billiger als im anderen. Kaufen und Verkaufen gehen zu jeder Zeit. traegt = Anteil der Tage, an denen die Spanne nach Gebühr positiv war.
- grenze: beim Reinschauen kaufen, wenn der Preis höchstens kaufenBis_g ist, bei einem späteren Besuch verkaufen, sobald er mindestens regel.verkaufAb_g ist (dann bleiben 10 %), spätestens nach regel.maxTage Tagen zum Preis des Tages. erreicht = an wie vielen der letzten Tage der Preis so tief war und wie viele Stunden am Stück. haltenTage = übliche Zeit bis zum Verkauf.
- wochentag: an einem Wochentag billig, an einem anderen teuer (Berliner Zeit).
- uhrzeit: in einem Fenster von vier Stunden billig, in einem anderen teuer (Berliner Zeit). Verlangt zwei Besuche zu festen Zeiten.
- effekt: erwarteter Vorteil nach der Gebühr des Verkaufshauses (5 % Fraktion, 15 % neutral) als Anteil (0.12 = 12 %).
- preise: kaufenBis_g = höchster sinnvoller Kaufpreis, verkaufen_g = erwarteter Verkaufspreis, ueblich_g = heute üblicher Preis am Kaufort, alles je Stück in Gold.
- backtest: walk-forward; die Regel wurde jeweils nur aus früheren Tagen gewählt. handel = Käufe, quote = Anteil mit Gewinn, schnittRendite = mittlerer Gewinn nach Gebühr als Anteil, zuletzt = dasselbe nur für die letzten 7 Tage. Ohne Einstellgebühr und unter der Annahme, dass zum damaligen Tiefstpreis verkauft wird.
- umsatz: angebote im Median, wegProTag = geschätzte Stück, die je Tag gekauft (oder zurückgezogen) wurden. Bei haeuser zählt vor allem umsatzVerkauf. menge = Stück je Tag, die das Programm einem Spieler zutraut; gewinn_g = was zu den heutigen Preisen je Stück nach Gebühr bleibt.
- frueher: Urteile über dasselbe Muster aus früheren Läufen; gesehen = in wie vielen der letzten Läufe es vorkam. Ein Urteil nur ändern, wenn die Zahlen es verlangen.
- kontext.trend: wie sich der ganze Markt eines Hauses in einer Woche bewegt hat. In einem fallenden Markt sind grenze-Käufe riskant.

Aufgabe:
1. Beurteile jeden Kandidaten: stark (klar, wiederholt, auch zuletzt, genug Umsatz am Verkaufsort), mittel, schwach, oder rauschen (Zufall, Einzelangebote, unglaubwürdige Preise, zu wenig Umsatz oder Gold, Spielmechanik spricht dagegen). Sei streng, vor allem bei Spannen über 100 %: Oft steht der hohe Preis nur da und niemand zahlt ihn.
2. rang: 1 = für diesen Spieler am lohnendsten. Was ohne feste Zeiten geht, ist für ihn mehr wert als gleich viel Gewinn zu festen Uhrzeiten.
3. einschaetzung: ein bis zwei kurze Sätze, warum das Urteil so ausfällt. Kauf- und Verkaufspreise, Häuser und Zeiten nicht wiederholen, sie stehen schon daneben. risiko: ein kurzer Satz.
4. zusammenfassung: höchstens drei Sätze. Was lohnt sich gerade am ehesten, und wie belastbar ist es?
Schreibe einfaches, klares Deutsch ohne Fachwörter wie Backtest, Median oder walk-forward und ohne Anrede. Bewerte genau die Kandidaten mit ihrer id; erfinde keine neuen.`;

// Kosten einer Antwort in Dollar aus usage (bei einem Ersatzmodell je Durchgang, sonst gesamt).
export function kostenAus(usage, modell) {
  const preis = (m) => PREISE[m] ?? PREISE[modell];
  const teil = (u, p) => ((u.input_tokens || 0) * p[0] + (u.output_tokens || 0) * p[1] +
    (u.cache_creation_input_tokens || 0) * p[2] + (u.cache_read_input_tokens || 0) * p[3]) / 1e6;
  const iter = Array.isArray(usage?.iterations) ? usage.iterations.filter((u) => u && (u.type === "message" || u.type === "fallback_message")) : [];
  if (iter.length) return iter.reduce((s, u) => s + teil(u, preis(u.model || modell)), 0);
  return teil(usage || {}, preis(modell));
}

// Schlimmster Fall vor dem Abschicken: gezählte Eingabe (mit Zuschlag) und volle Ausgabe, zweimal (Ersatzmodell).
export const schlimmsterFall = (eingabe, maxTokens, modell) =>
  2 * ((eingabe * EINGABE_ZUSCHLAG * PREISE[modell][0]) / 1e6 + (maxTokens * PREISE[modell][1]) / 1e6);

// Größtes max_tokens, das zum Budget passt (höchstens MAX_TOKENS), oder 0.
export function passendeTokens(eingabe, budget, modell) {
  const p = PREISE[modell];
  const frei = budget / 2 - (eingabe * EINGABE_ZUSCHLAG * p[0]) / 1e6;
  return Math.max(0, Math.min(MAX_TOKENS, Math.floor((frei * 1e6) / p[1])));
}

// Was Claude über einen Kandidaten liest: knapp, Preise in Gold.
const gold = (c) => (Number.isFinite(c) ? Math.round(c) / 10000 : null);
export function fuerClaude(k, name) {
  const bt = k.backtest;
  const umsatz = (l) => ({ angebote: l.angebote, wegProTag: l.wegProTag });
  const out = { id: k.id, art: k.art, gegenstand: name || `Gegenstand ${k.item}`, haus: k.haus, tage: k.tage, effekt: k.effekt, regel: k.regel,
    preise: { kaufenBis_g: gold(k.preise?.kaufenBis), verkaufen_g: gold(k.preise?.verkaufen), ueblich_g: gold(k.preise?.ueblich) },
    backtest: bt && { handel: bt.handel, quote: bt.quote, schnittRendite: bt.schnittRendite, schnittGewinn_g: gold(bt.schnittGewinn),
      zuletzt: { handel: bt.zuletzt?.handel, schnittRendite: bt.zuletzt?.schnittRendite } },
    umsatz: umsatz(k.liquiditaet), menge: k.menge, gewinn_g: gold(k.gewinn) };
  if (k.art === "grenze") out.regel = { maxTage: k.regel.maxTage, verkaufAb_g: gold(k.regel.verkaufAb) };
  if (k.traegt != null) out.traegt = k.traegt;
  if (k.erreicht) { out.erreicht = { tage: k.erreicht.tage, von: k.erreicht.von, stunden: k.erreicht.stunden }; out.haltenTage = k.haltenTage; }
  if (k.liquiditaetVerkauf) out.umsatzVerkauf = umsatz(k.liquiditaetVerkauf);
  if (k.frueher?.length) out.frueher = k.frueher;
  if (k.gesehen) out.gesehen = k.gesehen;
  return out;
}

export function nachricht(kontext, kandidaten, namen) {
  const daten = { kontext, kandidaten: kandidaten.map((k) => fuerClaude(k, namen.get(k.item))) };
  return [{ role: "user", content: `Hier sind die Daten als JSON. Beurteile die Kandidaten.\n\n${JSON.stringify(daten)}` }];
}

// Ein Auftrag: was Claude tun soll (system), die Form der Antwort (schema), die Daten (nachricht) und, wenn die Antwort
// mehr hat als die gemeinsamen Felder, wie die geprüft werden (felder).
export const MUSTER_AUFGABE = { name: "Muster", system: SYSTEM, schema: SCHEMA, nachricht };

// Prüft Claudes Antwort gegen die Kandidaten: nur bekannte ids, jede einmal, Texte gekürzt. Gibt { ... } oder wirft.
export function pruefeAntwort(json, kandidaten, felder = null) {
  if (!json || typeof json !== "object" || !Array.isArray(json.bewertungen)) throw new Error("Antwort ohne bewertungen");
  const ids = new Map(kandidaten.map((k) => [k.id, k]));
  const text = (s, n) => (typeof s === "string" ? s.trim().slice(0, n) : "");
  const gesehen = new Set(), bewertungen = [];
  for (const b of json.bewertungen) {
    if (!b || !ids.has(b.id) || gesehen.has(b.id) || !URTEILE.includes(b.urteil)) continue;
    gesehen.add(b.id);
    bewertungen.push({ id: b.id, urteil: b.urteil, rang: Number.isSafeInteger(b.rang) ? b.rang : 999,
      einschaetzung: text(b.einschaetzung, 500), risiko: text(b.risiko, 300), ...(felder ? felder(b, ids.get(b.id), text) : {}) });
  }
  if (!bewertungen.length && ids.size) throw new Error("Antwort ohne ein einziges Urteil");
  return { zusammenfassung: text(json.zusammenfassung, 1200), bewertungen };
}

// Der Aufruf. client: ein Anthropic-Client (oder im Test ein nachgebauter mit messages.countTokens und
// beta.messages.stream). bisher: Kosten der letzten 30 Tage in Dollar.
// Gibt { status, modell, kosten, schlimmsterFall, usage, gesendet, versuche, ergebnis | grund } zurück:
//   status "ok", "budget" (nichts geschickt), "abgelehnt" (refusal), "fehler", "trocken" (nurZaehlen).
// kosten und usage sind die Summe aller Versuche; auch zusammen bleiben sie unter maxKosten. Einen zweiten Versuch gibt
// es nach einer abgeschnittenen Antwort (mit der besseren Hälfte) und nach einer abgewiesenen Anfrage (überlastet, 429
// oder 5xx: nichts berechnet; nach pause Millisekunden mit denselben Kandidaten).
// nurZaehlen: alles bis auf den eigentlichen Aufruf (für --trocken); gibt dann status "trocken" zurück.
export async function bewerten({ kandidaten, monatMax = 10, bisher = 0, maxKosten = 0.6, pause = 20000, log = () => {}, ...rest }) {
  let liste = kandidaten.slice(), kosten = 0, usage = null, r;
  for (let versuch = 1; ; versuch++) {
    let neu;
    try {
      neu = await einAufruf({ ...rest, kandidaten: liste, monatMax, bisher: bisher + kosten, maxKosten: maxKosten - kosten, log });
    } catch (err) {
      // Schon das Zählen scheiterte. Beim zweiten Versuch darf das die Kosten des ersten nicht verschlucken.
      if (versuch === 1) throw err;
      return { ...r, grund: `${r.grund}; der zweite Versuch kam nicht zustande (${fehlerText(err)})` };
    }
    // Reicht das Budget nicht für den zweiten Versuch, bleibt es beim Fehler des ersten.
    if (versuch > 1 && neu.status === "budget") return { ...r, grund: `${r.grund}; für einen zweiten Versuch reichte das Budget nicht` };
    kosten += neu.kosten;
    if (neu.usage) usage = { ein: (usage?.ein ?? 0) + neu.usage.ein, aus: (usage?.aus ?? 0) + neu.usage.aus };
    r = { ...neu, kosten, versuche: versuch, ...(usage ? { usage } : {}) };
    if (versuch >= VERSUCHE) return r;
    if (neu.abgewiesen) {
      log(`Claude: ${neu.grund}, zweiter Versuch in ${Math.round(pause / 1000)} Sekunden`);
      await new Promise((fertig) => setTimeout(fertig, pause));
    } else if (neu.abgeschnitten && liste.length > 1) {
      liste = liste.slice(0, Math.ceil(neu.gesendet / 2));
      log(`Claude: ${neu.grund}, zweiter Versuch mit ${liste.length} Kandidaten`);
    } else return r;
  }
}

const fehlerText = (err) => `${err?.status ? `HTTP ${err.status}` : err?.name || "Fehler"}: ${String(err?.message || err).slice(0, 300)}`;

// Der Text der Antwort. Hat unterwegs ein Ersatzmodell übernommen, steht vor dem Block „fallback“ der angefangene Text des
// ersten Modells: Es gilt, was danach kommt; ergibt das allein kein JSON, setzte es den Anfang fort.
function antwortJson(content = []) {
  const text = (bloecke) => bloecke.filter((b) => b.type === "text").map((b) => b.text).join("");
  for (const teil of [content.slice(content.findLastIndex((b) => b.type === "fallback") + 1), content]) {
    try {
      return JSON.parse(text(teil));
    } catch { /* weiter */ }
  }
  return undefined;
}

async function einAufruf({ client, aufgabe = MUSTER_AUFGABE, kandidaten, kontext, namen, modell = MODELL, maxKosten, monatMax, bisher, effort = null, nurZaehlen = false, log }) {
  if (!PREISE[modell]) return { status: "fehler", modell, kosten: 0, gesendet: 0, grund: `kein Preis für ${modell} hinterlegt (PREISE in scripts/muster-claude.mjs)` };
  const budget = Math.min(maxKosten, monatMax - bisher);
  if (!(budget > 0)) return { status: "budget", modell, kosten: 0, gesendet: 0, grund: `Monatsbudget erreicht (${bisher.toFixed(2)} von ${monatMax} $ in 30 Tagen)` };
  const output_config = { format: { type: "json_schema", schema: aufgabe.schema }, ...(effort ? { effort } : {}) };
  let liste = kandidaten.slice(), messages, eingabe = 0, maxTokens = 0;
  for (;;) {
    if (!liste.length) return { status: "budget", modell, kosten: 0, gesendet: 0, grund: `auch ein Kandidat passt nicht unter ${budget.toFixed(2)} $` };
    messages = aufgabe.nachricht(kontext, liste, namen);
    eingabe = (await client.messages.countTokens({ model: modell, system: aufgabe.system, messages, output_config })).input_tokens;
    maxTokens = passendeTokens(eingabe, budget, modell);
    if (maxTokens >= Math.min(MAX_TOKENS, Math.max(MIN_TOKENS, 600 * liste.length))) break;
    liste = liste.slice(0, Math.floor(liste.length * 0.7));
  }
  const grenze = schlimmsterFall(eingabe, maxTokens, modell);
  log(`Claude (${aufgabe.name}): ${liste.length} Kandidaten, ${eingabe} Token Eingabe, max_tokens ${maxTokens}, schlimmstenfalls ${grenze.toFixed(3)} $ (Grenze ${budget.toFixed(2)} $)`);
  if (nurZaehlen) return { status: "trocken", modell, kosten: 0, schlimmsterFall: grenze, eingabe, maxTokens, gesendet: liste.length };
  let antwort;
  try {
    // Als Stream, damit eine lange Antwort nicht an einer Zeitgrenze für die ganze Anfrage scheitert.
    antwort = await client.beta.messages.stream({
      model: modell,
      max_tokens: maxTokens,
      system: aufgabe.system,
      messages,
      output_config,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
      // Nie von selbst wiederholen: Jede Anfrage kann etwas kosten, gezählt würde nur die letzte (siehe bewerten).
    }, { maxRetries: 0 }).finalMessage();
  } catch (err) {
    // Typ und Status nennen, nie Kopfzeilen (dort stünde der Schlüssel). Mit einer HTTP-Antwort wurde die Anfrage
    // abgewiesen und nicht berechnet; ohne (Zeitüberschreitung, Verbindung weg) ist das unbekannt, dann zählt der
    // schlimmste Fall fürs Monatsbudget.
    return { status: "fehler", modell, kosten: err?.status ? 0 : grenze, kostenGeschaetzt: !err?.status, schlimmsterFall: grenze,
      gesendet: liste.length, abgewiesen: err?.status === 429 || err?.status >= 500, grund: fehlerText(err) };
  }
  const kosten = kostenAus(antwort.usage, modell);
  const usage = { ein: antwort.usage?.input_tokens ?? 0, aus: antwort.usage?.output_tokens ?? 0 };
  const basis = { modell: antwort.model || modell, kosten, schlimmsterFall: grenze, usage, gesendet: liste.length };
  if (antwort.stop_reason === "refusal") {
    return { status: "abgelehnt", ...basis, grund: `abgelehnt (${antwort.stop_details?.category ?? "ohne Kategorie"})` };
  }
  if (antwort.stop_reason === "max_tokens") {
    return { status: "fehler", ...basis, abgeschnitten: true, grund: `Antwort zu lang, bei ${maxTokens} Token abgeschnitten` };
  }
  const json = antwortJson(antwort.content);
  if (json === undefined) return { status: "fehler", ...basis, grund: "Antwort ist kein JSON" };
  try {
    return { status: "ok", ...basis, ergebnis: pruefeAntwort(json, liste, aufgabe.felder) };
  } catch (err) {
    return { status: "fehler", ...basis, grund: err.message };
  }
}

// Der echte Client, erst hier geladen: Abruf, Server und Tests ohne Claude brauchen das SDK nicht. maxRetries gilt nur
// fürs Zählen (kostenlos); der Aufruf selbst schaltet es ab.
export async function echterClient() {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  return new Anthropic({ maxRetries: 1, timeout: 10 * 60 * 1000 });
}

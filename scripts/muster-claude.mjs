// Musterauswertung, der Teil mit Claude: ein Aufruf der Messages-API mit den Kandidaten aus src/muster.js. Claude
// beurteilt, erklärt und ordnet sie, sortiert Rauschen aus und schlägt weitere Prüfungen vor; die Antwort ist JSON
// nach SCHEMA (structured outputs). Benutzt von scripts/muster-analyse.mjs.
//
// Kosten: hart begrenzt, bevor etwas abgeschickt wird. Die Eingabe wird gezählt (count_tokens), die Ausgabe ist durch
// max_tokens begrenzt (Denken zählt mit), und weil eine abgelehnte Anfrage serverseitig noch einmal auf einem
// Ersatzmodell laufen kann (fallbacks), zählt der schlimmste Fall doppelt. Passt das nicht unter maxKosten (je Lauf)
// und unter das, was von monatMax in den letzten 30 Tagen übrig ist, werden Kandidaten weggelassen (die schwächsten
// zuerst) und, wenn auch das nicht reicht, gar nichts geschickt.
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
const MAX_TOKENS = 16000;
const MIN_TOKENS = 4000;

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
          titel: { type: "string" },
          erklaerung: { type: "string" },
          handlung: { type: "string" },
          risiko: { type: "string" },
        },
        required: ["id", "urteil", "rang", "titel", "erklaerung", "handlung", "risiko"],
        additionalProperties: false,
      },
    },
    pruefen: { type: "array", items: { type: "string" } },
  },
  required: ["zusammenfassung", "bewertungen", "pruefen"],
  additionalProperties: false,
};

export const SYSTEM = `Du prüfst Muster im Auktionshaus von World of Warcraft: Forever (Regeln wie WoW Classic) für einen einzelnen Spieler, der nebenbei handelt. Er kauft und verkauft immer selbst im Spiel; die Ergebnisse erscheinen nur als Hinweise auf seiner Webseite und im Addon.

Die Kandidaten hat ein Programm aus stündlichen Scans der drei Häuser (Allianz, Horde, neutral) berechnet:
- wochentag: an einem Wochentag (Berliner Zeit) billig, an einem anderen teuer. profil = Preis je Wochentag (Mo bis So) relativ zum Wochenumfeld.
- uhrzeit: zu einer Stunde billig, zu einer anderen teuer. profil = Preis je Stunde (0 bis 23 Uhr) relativ zum Tagesumfeld.
- haeuser: in einem Haus dauerhaft billiger als im anderen; traegt = Anteil der Tage, an denen die Spanne nach Gebühr positiv war. Ein Charakter kann ein Fraktionshaus und das neutrale Haus nutzen.
- einbruch: der Tiefstpreis fiel unter einen Anteil (regel.unter) des Üblichen der Vortage; gekauft im Einbruch, verkauft 24 bis 48 Stunden später.
- nachfrage: wann Käufer zugreifen (Stück, die mit langer Restzeit binnen einer Stunde verschwanden, gekauft oder zurückgezogen); ohne Backtest.
- effekt: erwarteter Vorteil nach der Gebühr des Verkaufshauses (5 % Fraktion, 15 % neutral) als Anteil (0.12 = 12 %).
- backtest: walk-forward; die Regel wurde jeweils nur aus früheren Tagen gewählt. handel = Zahl der Käufe, gewonnen = davon mit Gewinn, schnittGewinn_g = mittlerer Gewinn je Stück in Gold nach Gebühr. Ohne Einstellgebühr und unter der Annahme, dass zum damaligen Tiefstpreis verkauft wird.
- liquiditaet: stueck und angebote im Median, wegProTag = geschätzte Stück, die je Tag gekauft (oder zurückgezogen) wurden (null, solange es dafür noch keine Daten gibt). Bei haeuser gilt liquiditaet für das Kaufhaus und liquiditaetVerkauf ebenso für das Verkaufshaus; die dünnere Seite begrenzt, was sich handeln lässt.
- tage = Tage mit Daten. Wenige Tage oder wenige Käufe heißen: unsicher.

Deine Aufgabe:
1. Beurteile jeden Kandidaten: stark (klar, wiederholt, genug Menge), mittel, schwach, oder rauschen (Zufall, zu wenige Tage oder Käufe, Gewinn nur aus einzelnen Ausreißern, zu wenig Menge oder Gold, Spielmechanik spricht dagegen). Sei streng; mit wenigen Tagen ist fast alles schwach oder rauschen.
2. Gib jedem einen Rang (1 = am lohnendsten), einen kurzen Titel mit dem Gegenstand, eine Erklärung in ein bis drei Sätzen, die konkrete Handlung (zum Beispiel "Mo/Di früh kaufen, Sa abends einstellen") und das größte Risiko.
3. Schreibe Deutsch, sachlich, ohne Anrede (kein du, Sie oder Ihr). Beträge in Gold, Silber, Kupfer (1 g = 100 s = 10.000 c).
4. Unter pruefen: höchstens fünf weitere Prüfungen, die die Daten noch nicht zeigen, aber nützen würden.
5. zusammenfassung: zwei bis vier Sätze zum Gesamtbild und dazu, wie belastbar es ist.
Bewerte genau die Kandidaten mit ihrer id; erfinde keine neuen.`;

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
  const bt = k.backtest && {
    handel: k.backtest.handel, gewonnen: k.backtest.gewonnen,
    schnittGewinn_g: gold(k.backtest.schnittGewinn), medianGewinn_g: gold(k.backtest.medianGewinn), schnittRendite: k.backtest.schnittRendite,
  };
  const out = { id: k.id, art: k.art, gegenstand: name || `Gegenstand ${k.item}`, haus: k.haus, preis_g: gold(k.preis), tage: k.tage,
    effekt: k.effekt, regel: k.regel, backtest: bt, liquiditaet: k.liquiditaet };
  if (k.profil) out.profil = k.profil;
  if (k.traegt != null) out.traegt = k.traegt;
  if (k.einbrueche != null) { out.einbrueche = k.einbrueche; out.proWochentag = k.proWochentag; }
  if (k.liquiditaetVerkauf) out.liquiditaetVerkauf = k.liquiditaetVerkauf;
  return out;
}

export function nachricht(kontext, kandidaten, namen) {
  const daten = { kontext, kandidaten: kandidaten.map((k) => fuerClaude(k, namen.get(k.item))) };
  return [{ role: "user", content: `Hier sind die Daten als JSON. Beurteile die Kandidaten.\n\n${JSON.stringify(daten)}` }];
}

// Prüft Claudes Antwort gegen die Kandidaten: nur bekannte ids, jede einmal, Texte gekürzt. Gibt { ... } oder wirft.
export function pruefeAntwort(json, kandidaten) {
  if (!json || typeof json !== "object" || !Array.isArray(json.bewertungen)) throw new Error("Antwort ohne bewertungen");
  const ids = new Set(kandidaten.map((k) => k.id));
  const text = (s, n) => (typeof s === "string" ? s.trim().slice(0, n) : "");
  const gesehen = new Set(), bewertungen = [];
  for (const b of json.bewertungen) {
    if (!b || !ids.has(b.id) || gesehen.has(b.id) || !URTEILE.includes(b.urteil)) continue;
    gesehen.add(b.id);
    bewertungen.push({ id: b.id, urteil: b.urteil, rang: Number.isSafeInteger(b.rang) ? b.rang : 999, titel: text(b.titel, 120),
      erklaerung: text(b.erklaerung, 700), handlung: text(b.handlung, 240), risiko: text(b.risiko, 300) });
  }
  return { zusammenfassung: text(json.zusammenfassung, 1200), bewertungen,
    pruefen: Array.isArray(json.pruefen) ? json.pruefen.map((p) => text(p, 300)).filter(Boolean).slice(0, 5) : [] };
}

// Der Aufruf. client: ein Anthropic-Client (oder im Test ein nachgebauter mit messages.countTokens und
// beta.messages.create). bisher: Kosten der letzten 30 Tage in Dollar.
// Gibt { status, modell, kosten, schlimmsterFall, usage, gesendet, ergebnis | grund } zurück:
//   status "ok", "budget" (nichts geschickt), "abgelehnt" (refusal), "fehler", "trocken" (nurZaehlen).
// nurZaehlen: alles bis auf den eigentlichen Aufruf (für --trocken); gibt dann status "trocken" zurück.
export async function bewerten({ client, kandidaten, kontext, namen, modell = MODELL, maxKosten = 0.6, monatMax = 10, bisher = 0, effort = null, nurZaehlen = false, log = () => {} }) {
  if (!PREISE[modell]) return { status: "fehler", modell, kosten: 0, gesendet: 0, grund: `kein Preis für ${modell} hinterlegt (PREISE in scripts/muster-claude.mjs)` };
  const budget = Math.min(maxKosten, monatMax - bisher);
  if (!(budget > 0)) return { status: "budget", modell, kosten: 0, gesendet: 0, grund: `Monatsbudget erreicht (${bisher.toFixed(2)} von ${monatMax} $ in 30 Tagen)` };
  const output_config = { format: { type: "json_schema", schema: SCHEMA }, ...(effort ? { effort } : {}) };
  let liste = kandidaten.slice(), messages, eingabe = 0, maxTokens = 0;
  for (;;) {
    if (!liste.length) return { status: "budget", modell, kosten: 0, gesendet: 0, grund: `auch ein Kandidat passt nicht unter ${budget.toFixed(2)} $` };
    messages = nachricht(kontext, liste, namen);
    eingabe = (await client.messages.countTokens({ model: modell, system: SYSTEM, messages, output_config })).input_tokens;
    maxTokens = passendeTokens(eingabe, budget, modell);
    if (maxTokens >= Math.min(MAX_TOKENS, Math.max(MIN_TOKENS, 600 * liste.length))) break;
    liste = liste.slice(0, Math.floor(liste.length * 0.7));
  }
  const grenze = schlimmsterFall(eingabe, maxTokens, modell);
  log(`Claude: ${liste.length} Kandidaten, ${eingabe} Token Eingabe, max_tokens ${maxTokens}, schlimmstenfalls ${grenze.toFixed(3)} $ (Grenze ${budget.toFixed(2)} $)`);
  if (nurZaehlen) return { status: "trocken", modell, kosten: 0, schlimmsterFall: grenze, eingabe, maxTokens, gesendet: liste.length };
  let antwort;
  try {
    antwort = await client.beta.messages.create({
      model: modell,
      max_tokens: maxTokens,
      system: SYSTEM,
      messages,
      output_config,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
    });
  } catch (err) {
    // Typ und Status nennen, nie Kopfzeilen (dort stünde der Schlüssel). Mit einer HTTP-Antwort wurde die Anfrage
    // abgewiesen und nicht berechnet; ohne (Zeitüberschreitung, Verbindung weg) ist das unbekannt, dann zählt der
    // schlimmste Fall fürs Monatsbudget.
    const status = err?.status ? `HTTP ${err.status}` : err?.name || "Fehler";
    return { status: "fehler", modell, kosten: err?.status ? 0 : grenze, kostenGeschaetzt: !err?.status, schlimmsterFall: grenze,
      gesendet: liste.length, grund: `${status}: ${String(err?.message || err).slice(0, 300)}` };
  }
  const kosten = kostenAus(antwort.usage, modell);
  const usage = { ein: antwort.usage?.input_tokens ?? 0, aus: antwort.usage?.output_tokens ?? 0 };
  const basis = { modell: antwort.model || modell, kosten, schlimmsterFall: grenze, usage, gesendet: liste.length };
  if (antwort.stop_reason === "refusal") {
    return { status: "abgelehnt", ...basis, grund: `abgelehnt (${antwort.stop_details?.category ?? "ohne Kategorie"})` };
  }
  if (antwort.stop_reason === "max_tokens") return { status: "fehler", ...basis, grund: "Antwort bei max_tokens abgeschnitten" };
  const textBlock = (antwort.content || []).find((b) => b.type === "text");
  let json;
  try {
    json = JSON.parse(textBlock?.text ?? "");
  } catch {
    return { status: "fehler", ...basis, grund: "Antwort ist kein JSON" };
  }
  try {
    return { status: "ok", ...basis, ergebnis: pruefeAntwort(json, liste) };
  } catch (err) {
    return { status: "fehler", ...basis, grund: err.message };
  }
}

// Der echte Client, erst hier geladen: Abruf, Server und Tests ohne Claude brauchen das SDK nicht.
export async function echterClient() {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  return new Anthropic({ maxRetries: 1, timeout: 5 * 60 * 1000 });
}

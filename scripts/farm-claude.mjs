// Farmen, der Teil mit Claude: der Auftrag für einen zweiten Aufruf im selben Lauf (Kosten, Wiederholung und Prüfung wie bei
// den Mustern, siehe scripts/muster-claude.mjs). Claude beurteilt, wie leicht sich die Kandidaten aus src/farm.js für den
// eigenen Charakter farmen und verkaufen lassen, und sucht unter den gerechneten Plätzen den bequemsten aus. Zahlen, Orte
// und Kreaturen schreibt die Seite aus der Rechnung, damit nichts Erfundenes dasteht.

import { URTEILE } from "./muster-claude.mjs";

export const CHARAKTER = "Paladin Stufe 60, Vergeltung oder Schutz, spielt allein, mit Reittier";

const SCHEMA = {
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
          ort: { type: "integer" },
          einschaetzung: { type: "string" },
          tipp: { type: "string" },
          risiko: { type: "string" },
        },
        required: ["id", "urteil", "rang", "ort", "einschaetzung", "tipp", "risiko"],
        additionalProperties: false,
      },
    },
  },
  required: ["zusammenfassung", "bewertungen"],
  additionalProperties: false,
};

const SYSTEM = `Du suchst für einen einzelnen Spieler in World of Warcraft: Forever (Regeln wie WoW Classic, Höchststufe 60) heraus, was sich zu farmen lohnt: Gegenstände, die er in der offenen Welt leicht zusammenbekommt und im Auktionshaus schnell wieder los wird. Sein Charakter steht in kontext.charakter, seine Bergbau-Fertigkeit in kontext.bergbau (0 = kein Bergbau). Gegner der offenen Welt sind für ihn kein Problem; er will ohne Gruppe und ohne Instanz farmen.

Ein Programm hat die Kandidaten berechnet: Fundorte, Mengen und Erscheinungszeiten aus einer Datenbank mit Classic-Werten, Preise und Verkäufe aus stündlichen Scans des Auktionshauses. Gold steht in Feldern auf _g.
- preis_g: vorsichtiger Verkaufspreis je Stück, woche_g: üblich in den letzten 7 Tagen, haendler_g: was der Händler zahlt.
- wegProTag: geschätzte Stück, die im Auktionshaus je Tag gekauft (oder zurückgezogen) werden; null = noch unbekannt. absatz: wie viele davon das Programm ihm je Tag zutraut; mehr rechnet es nur zum Händlerpreis.
- plaetze: bis zu drei Orte, der ergiebigste zuerst, nr zählt ab 1. jeStunde: Stück dieses Gegenstands je Stunde, gold_g: was sie bringen, gesamt_g: alles zusammen je Stunde (mit Münzen, Händlerware und dazu). stundenBisAbsatz: nach so vielen Stunden am Tag hat er so viele, wie absatz zulässt; länger lohnt der Platz für diesen Gegenstand nicht. karte: Koordinaten auf der Zonenkarte. anzahl: so viele Gegner stehen dort, nachschubKnapp: sie kommen langsamer nach, als er sie besiegt. Bei Bergbau stehen Rundenzeit und Vorkommen je Stunde statt der Gegner, und lage ist nur der Teil der Zone mit den meisten Vorkommen; die Runde kann weiter reichen.
- droprate (nur bei Gegnern): wie sicher die Droprate des Gegenstands an diesem Platz ist. "selbst gezählt": vom Spieler auf WoW: Forever gezählt, das Beste, was es gibt. "geprüft": zwei Zählungen von Spielern (Wowhead für Forever und für Classic seit 2023) stimmen überein, gerechnet ist die kleinere. "strittig": die beiden widersprechen sich, gerechnet ist der kleinere Wert; es kann mehr sein. "ungeprüft": nur der Classic-Wert der Datenbank. Der war bei einem nachgezählten Gegenstand sechzehnmal zu hoch. Hängt das Gold eines Platzes fast ganz an einem Gegenstand mit ungeprüfter Droprate, gib höchstens "mittel" und nenne es in risiko. Die Angabe gilt nur für den Gegenstand des Kandidaten; die Beute unter dazu ist immer ungeprüft.
- seltenerFund: teure, aber sehr seltene oder schwer verkäufliche Beute; nicht in gesamt_g enthalten.
- nurMitBedingung: Beute, die es dort nur unter der genannten Bedingung gibt; nicht in gesamt_g enthalten.
- hinweis: eine Bedingung, ohne die es den Gegenstand dort nicht gibt. Die Datenbank kennt solche Bedingungen nicht; weißt du sicher von einer weiteren (Quest, Gegenstand im Gepäck, Beruf), nenne sie in risiko.
- Lücken der Datenbank: Vorkommen fehlen ganz im Ödland, in den Östlichen Pestländern und in Silithus, fast ganz in Un'Goro, der Brennenden Steppe, den Westlichen Pestländern, den Verwüsteten Landen und den Sümpfen des Elends. Dass dort keine Bergbaurunde steht, heißt also nichts. Die Bergbaurunden nehmen an, dass die Vorkommen nach fünf Minuten wieder da sind; das ist unsicher und eher zu günstig.
- frueher: Urteile aus früheren Läufen. Ein Urteil nur ändern, wenn die Zahlen es verlangen.

Aufgabe:
1. urteil je Kandidat: stark (verkauft sich zuverlässig, bringt gutes Gold und ist für ihn bequem), mittel, schwach, oder rauschen (lohnt nicht: kaum Käufer, Preis unglaubwürdig, Ort für einen Alleingänger untauglich, bringt fast nichts). Sei streng.
2. rang: 1 = das würdest du ihm zuerst empfehlen. Verkäuflichkeit und Bequemlichkeit zählen so viel wie das Gold je Stunde. Bequem sind Gegner, die er in Gruppen mit Flächenschaden bekämpfen kann, dicht stehend, mit gutem Nachschub. Unbequem sind Fernkämpfer und Zauberer, die er einzeln holen muss, Gegner, die fliehen, Hilfe rufen, das Mana verbrennen oder gegen Heilig unempfindlich sind, überlaufene Orte, enge Höhlen und sehr kleine Lager. Gegen Untote und Dämonen hat ein Paladin eigene Zauber.
3. ort: die nr des Platzes, den du ihm rätst. Das darf ein anderer als der ergiebigste sein, wenn er deutlich bequemer ist.
4. einschaetzung: ein bis zwei kurze Sätze, warum das Urteil so ausfällt. tipp: ein kurzer Satz, wie er es dort am besten angeht. risiko: ein kurzer Satz. Zahlen, Zonen und Namen der Gegner nicht wiederholen, sie stehen schon daneben.
5. zusammenfassung: höchstens drei Sätze. Was soll er zuerst farmen und warum?
Was du über Gegner und Orte nicht sicher weißt, lass weg oder kennzeichne es als Vermutung. Schreibe einfaches, klares Deutsch ohne Anrede. Bewerte genau die Kandidaten mit ihrer id; erfinde keine neuen Gegenstände oder Orte.`;

const gold = (c) => (Number.isFinite(c) ? Math.round(c) / 10000 : null);
const DROPRATE = { gezaehlt: "selbst gezählt", quelle: "geprüft", strittig: "strittig" }; // platz.geprueft aus src/farm.js in Worten
export function farmFuerClaude(k) {
  const stufen = (x) => (x.min === x.max ? `${x.min}` : `${x.min}-${x.max}`);
  return {
    id: k.id, gegenstand: k.name, haus: k.haus, preis_g: gold(k.preis), woche_g: gold(k.woche), haendler_g: gold(k.haendler),
    angebote: k.liquiditaet.angebote, wegProTag: k.liquiditaet.wegProTag, absatz: k.absatz,
    plaetze: k.plaetze.map((p, i) => ({
      nr: i + 1, art: p.art, zone: p.zone, lage: p.lage, ...(p.x != null ? { karte: `${p.x}, ${p.y}` } : {}), ...(p.grenzt ? { oderZone: p.grenzt } : {}),
      ...(p.art === "bergbau" ? { rundeMinuten: p.minuten, vorkommen: p.vorkommen.map((v) => `${v.name} ${v.jeStunde}`) }
        : { gegner: p.kreaturen.map((x) => `${x.name} (${stufen(x)}${x.neutral ? ", neutral" : ""})`), anzahl: p.anzahl, besiegtJeStunde: p.kills, nachschubKnapp: p.knapp,
          ...(p.geprueft !== undefined ? { droprate: DROPRATE[p.geprueft] ?? "ungeprüft" } : {}) }),
      jeStunde: p.jeStunde, gold_g: gold(p.gold), gesamt_g: gold(p.gesamt), stundenBisAbsatz: p.stunden,
      ...(p.dazu.length ? { dazu: p.dazu.map((x) => `${x.name} ${x.jeStunde}`) } : {}),
      ...(p.bedingt.length ? { nurMitBedingung: p.bedingt.map((x) => ({ name: x.name, jeStunde: x.jeStunde, bedingung: x.hinweis })) } : {}),
      ...(p.glueck.length ? { seltenerFund: p.glueck.map((x) => ({ name: x.name, preis_g: gold(x.preis), jeStunde: x.jeStunde, wegProTag: x.wegProTag })) } : {}),
    })),
    ...(k.hinweis ? { hinweis: k.hinweis } : {}), ...(k.frueher?.length ? { frueher: k.frueher } : {}),
  };
}

export const FARM_AUFGABE = {
  name: "Farmen",
  system: SYSTEM,
  schema: SCHEMA,
  nachricht: (kontext, kandidaten) => [{ role: "user",
    content: `Hier sind die Daten als JSON. Beurteile die Kandidaten.\n\n${JSON.stringify({ kontext, kandidaten: kandidaten.map(farmFuerClaude) })}` }],
  // Zusätzlich zu den gemeinsamen Feldern: der empfohlene Platz (als Stelle in plaetze) und der Tipp.
  felder: (b, k, text) => ({ ort: Number.isSafeInteger(b.ort) && b.ort >= 1 && b.ort <= k.plaetze.length ? b.ort - 1 : 0, tipp: text(b.tipp, 300) }),
};

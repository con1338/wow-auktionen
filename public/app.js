"use strict";
// Auktionshaus-Seite: eine Seite, die Ansichten wechseln über den #-Teil der Adresse.
//   #/                Übersicht: die Häuser, ihr letzter Scan, die letzten Scans
//   #/item/2589       ein Gegenstand: Preisverlauf und Stückzahl beider Häuser
//   #/vergleich       der letzte Scan beider Häuser nebeneinander
//   #/aenderungen     die größten Preisänderungen eines Hauses
// Alle Daten kommen von /api/ (src/worker.js); ohne Anmeldung zeigt die Seite das Anmeldefeld.
// Der Leistenplaner liegt unter /planer/ (server/server.mjs). Ohne Anmeldung liefert der Server dort diese Seite aus:
// Sie zeigt das Anmeldefeld und lädt danach neu, dann kommt der Planer.

const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const NUM = new Intl.NumberFormat("de-DE");
const PCT = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1, minimumFractionDigits: 1 });
const DATE = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit", timeZone: "UTC" });
const STAMP = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

class Stop extends Error {}

// ---------------------------------------------------------------------------
// Daten
// ---------------------------------------------------------------------------
async function api(path, options) {
  const res = await fetch(path, { credentials: "same-origin", ...options });
  if (res.status === 401) {
    statusCache = null;
    showLogin();
    throw new Stop();
  }
  let data;
  try {
    data = await res.json();
  } catch {
    data = { error: `Antwort ${res.status} ist kein JSON` };
  }
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// Welche zwei Häuser verglichen werden ([Basis, anderes]: „anderes zu Basis“). Die Wahl bleibt im Browser
// (nach dem Schlüssel des Hauses, z. B. "Region-PvE - Horde"); ohne Wahl Horde gegen Neutral.
const PAIR_KEY = "ah-vergleich";
function comparePair(houses) {
  if (houses.length < 2) return houses.slice();
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(PAIR_KEY)); } catch { /* kein Speicher */ }
  if (Array.isArray(saved)) {
    const a = houses.find((h) => h.key === saved[0]), b = houses.find((h) => h.key === saved[1]);
    if (a && b && a !== b) return [a, b];
  }
  const neutral = houses.find((h) => h.kind === "Neutral"), horde = houses.find((h) => h.kind === "Horde");
  return neutral && horde ? [neutral, horde] : [houses[0], houses[1]];
}
// Zwei Auswahlfelder „<anderes> zu <Basis>“. onChange bekommt das neue Paar, nachdem es gespeichert ist.
function pairControls(houses, pair, onChange) {
  let current = pair.slice();
  const options = (sel) => houses.map((h) => `<option value="${esc(h.key)}" ${h === sel ? "selected" : ""}>${esc(houseName(h))}</option>`).join("");
  const html = `<label>Vergleich<select id="pairB">${options(current[1])}</select></label>
    <label>zu<select id="pairA">${options(current[0])}</select></label>`;
  const bind = () => {
    for (const id of ["#pairA", "#pairB"]) {
      $(id).addEventListener("change", (ev) => {
        let a = houses.find((h) => h.key === $("#pairA").value), b = houses.find((h) => h.key === $("#pairB").value);
        // Dasselbe Haus zweimal: das andere Feld bekommt das Haus, das hier vorher stand (die beiden tauschen).
        if (a === b) [a, b] = ev.target.id === "pairA" ? [a, current[0]] : [current[1], b];
        current = [a, b];
        $("#pairA").value = a.key;
        $("#pairB").value = b.key;
        try { localStorage.setItem(PAIR_KEY, JSON.stringify([a.key, b.key])); } catch { /* kein Speicher */ }
        onChange(current);
      });
    }
  };
  return { html, bind };
}

// Der Hinweis unten auf der Seite, immer passend zum aktuellen Zugang (leer: voll oder abgemeldet).
function showAccess(access) {
  $("#access").textContent = access === "read" ? "Mit Lesezugang angemeldet · " : "";
}

let statusCache = null;
let namesCache = null;
async function status(fresh) {
  if (!statusCache || fresh) {
    const next = await api("/api/status");
    // Ein neuer Scan kann neue Namen gebracht haben.
    if (statusCache && next.scans[0]?.at !== statusCache.scans[0]?.at) namesCache = null;
    statusCache = next;
    showAccess(next.access);
  }
  return statusCache;
}

// Alle Namen, die je ein Scan brachte (id -> [Name, Qualität]). Damit bekommen Zeilen eines Scans einen
// Namen, wenn conUI ihn in diesem Scan noch nicht kannte.
function names() {
  if (!namesCache) {
    namesCache = api("/api/names").then((data) => new Map(data.items.map(([id, name, quality]) => [id, [name, quality]])));
    namesCache.catch(() => { namesCache = null; });
  }
  return namesCache;
}
async function withNames(scan) {
  let known;
  try {
    known = await names();
  } catch (err) {
    if (err instanceof Stop) throw err;
    return scan; // ohne die Namen geht es auch, nur mit Nummern
  }
  for (const row of scan.items) {
    if (row[1] != null) continue;
    const hit = known.get(row[0]);
    if (hit) { row[1] = hit[0]; if (row[2] == null) row[2] = hit[1]; }
  }
  return scan;
}

const scanCache = new Map();
// Der neueste Scan eines Hauses bis `before` (Unix-Zeit). Für den letzten Scan `before` = h.at aus einem
// frischen Status: so ändert sich die Antwort zu einem Schlüssel nie, und ein offener Tab zeigt keinen alten
// Scan unter neuer Uhrzeit. Höchstens 8 Scans im Speicher, die ältesten fliegen raus.
async function scanOf(house, before) {
  const key = house + "|" + before;
  if (!scanCache.has(key)) {
    while (scanCache.size >= 8) scanCache.delete(scanCache.keys().next().value);
    const promise = api(`/api/scan?house=${house}` + (before ? `&before=${before}` : "")).then(withNames).catch((err) => {
      scanCache.delete(key);
      throw err;
    });
    scanCache.set(key, promise);
  }
  return scanCache.get(key);
}

// ---------------------------------------------------------------------------
// Darstellung
// ---------------------------------------------------------------------------
const HOUSE_CLASS = { Neutral: "n", Horde: "h", Alliance: "a" };
const HOUSE_NAME = { Neutral: "Neutral", Horde: "Horde", Alliance: "Allianz" };
const houseClass = (h) => HOUSE_CLASS[h.kind] || "n";
const houseName = (h) => HOUSE_NAME[h.kind] || h.key;

function money(copper) {
  if (copper == null || !isFinite(copper)) return '<span class="dim">–</span>';
  const c = Math.round(copper);
  const g = Math.floor(c / 10000), s = Math.floor(c / 100) % 100, k = c % 100;
  const parts = [];
  if (g) parts.push(`<span class="g">${NUM.format(g)}</span><i class="g">g</i>`);
  if (s || (g && k && g < 100)) parts.push(`<span class="s">${s}</span><i class="s">s</i>`);
  if ((k || !parts.length) && g < 100) parts.push(`<span class="c">${k}</span><i class="c">c</i>`);
  return `<span class="money">${parts.join("")}</span>`;
}

function itemLink(id, name, quality) {
  const label = name ? esc(name) : `Gegenstand ${id}`;
  return `<a class="q${quality ?? 1}" href="#/item/${id}">${label}</a>`;
}

function ago(at, now = Date.now() / 1000) {
  const s = Math.max(0, now - at);
  if (s < 90) return "gerade eben";
  if (s < 3600) return `vor ${Math.round(s / 60)} Min.`;
  if (s < 86400 * 2) return `vor ${Math.round(s / 3600)} Std.`;
  return `vor ${Math.round(s / 86400)} Tagen`;
}
const stamp = (at) => STAMP.format(new Date(at * 1000));
const dayDate = (day) => DATE.format(new Date(day * 86400000));

function change(now, then) {
  if (!then) return '<span class="dim">–</span>';
  const p = ((now - then) / then) * 100;
  const cls = p > 0.05 ? "up" : p < -0.05 ? "down" : "dim";
  return `<span class="${cls}">${p > 0 ? "+" : ""}${PCT.format(p)} %</span>`;
}

function message(html, error) {
  view.innerHTML = `<div class="msg${error ? " err" : ""}">${html}</div>`;
}

function setNav(name) {
  for (const a of document.querySelectorAll("[data-nav]")) a.classList.toggle("on", a.dataset.nav === name);
}

// Eine sortierbare Tabelle, die zuerst `limit` Zeilen zeigt und dann mehr.
function table(container, { columns, rows, sort, limit = 150, empty = "Keine Zeilen." }) {
  let shown = limit;
  const state = { ...sort };
  function draw() {
    const col = columns.find((c) => c.key === state.key) || columns[0];
    const value = col.value || ((r) => r[col.key]);
    const sorted = rows.slice().sort((a, b) => {
      const x = value(a), y = value(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      const d = typeof x === "string" ? x.localeCompare(y, "de") : x - y;
      return state.desc ? -d : d;
    });
    const head = columns.map((c) => `<th class="${c.cls || ""}${c.key === state.key ? " sorted" : ""}" data-sort="${c.key}"
      title="${esc(c.title || "Sortieren")}">${c.label}${c.key === state.key ? (state.desc ? " ▾" : " ▴") : ""}</th>`).join("");
    const body = sorted.slice(0, shown).map((r) => `<tr>${columns.map((c) => `<td class="${c.cls || ""}">${c.cell(r)}</td>`).join("")}</tr>`).join("");
    container.innerHTML = rows.length
      ? `<div class="tablewrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>` +
        (sorted.length > shown ? `<button class="more" type="button">Mehr zeigen (${NUM.format(sorted.length - shown)} weitere)</button>` : "")
      : `<p class="dim">${empty}</p>`;
    for (const th of container.querySelectorAll("th[data-sort]")) {
      th.addEventListener("click", () => {
        if (state.key === th.dataset.sort) state.desc = !state.desc;
        else {
          state.key = th.dataset.sort;
          const c = columns.find((x) => x.key === state.key);
          state.desc = c.desc !== false;
        }
        draw();
      });
    }
    const more = container.querySelector(".more");
    if (more) more.addEventListener("click", () => { shown += 300; draw(); });
  }
  draw();
}

// Ein Liniendiagramm in SVG: x sind Tage, jede Reihe { cls, label, points: [[tag, wert], ...] }.
function lineChart({ series, format, height = 240 }) {
  const wrap = document.createElement("div");
  wrap.className = "chart";
  const all = series.flatMap((s) => s.points);
  if (!all.length) {
    wrap.innerHTML = '<p class="dim">Noch keine Werte.</p>';
    return wrap;
  }
  const W = 900, H = height, L = 78, R = 12, T = 10, B = 26;
  let x0 = Math.min(...all.map((p) => p[0])), x1 = Math.max(...all.map((p) => p[0]));
  if (x0 === x1) { x0 -= 1; x1 += 1; }
  let y0 = Math.min(...all.map((p) => p[1])), y1 = Math.max(...all.map((p) => p[1]));
  const pad = (y1 - y0) * 0.08 || Math.max(1, y1 * 0.1);
  y0 = Math.max(0, y0 - pad);
  y1 += pad;
  const X = (d) => L + ((d - x0) / (x1 - x0)) * (W - L - R);
  const Y = (v) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const ticks = [];
  for (let i = 0; i <= 4; i++) ticks.push(y0 + ((y1 - y0) * i) / 4);
  const days = x1 - x0;
  const step = Math.max(1, Math.ceil(days / 8));
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img">`;
  for (const t of ticks) {
    svg += `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/>`;
    svg += `<text class="tick" x="${L - 6}" y="${Y(t) + 4}" text-anchor="end">${esc(format.axis(t))}</text>`;
  }
  for (let d = x0; d <= x1; d += step) {
    svg += `<text class="tick" x="${X(d)}" y="${H - 6}" text-anchor="middle">${dayDate(d).slice(0, 6)}</text>`;
  }
  svg += `<line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>`;
  for (const s of series) {
    if (!s.points.length) continue;
    // Eine Lücke von mehr als einem Tag unterbricht die Linie nicht; Punkte zeigen, wo Werte sind.
    svg += `<path class="line ${s.cls}" d="${s.points.map((p, i) => (i ? "L" : "M") + X(p[0]).toFixed(1) + " " + Y(p[1]).toFixed(1)).join(" ")}"/>`;
    if (s.points.length <= 60) for (const p of s.points) svg += `<circle class="dot ${s.cls}" r="3" cx="${X(p[0])}" cy="${Y(p[1])}"/>`;
  }
  svg += `<line class="cursor" y1="${T}" y2="${H - B}" x1="-10" x2="-10"/></svg>`;
  wrap.innerHTML = svg + '<div class="tip" hidden></div>';
  const el = wrap.querySelector("svg"), tip = wrap.querySelector(".tip"), cursor = wrap.querySelector(".cursor");
  const maps = series.map((s) => new Map(s.points));
  el.addEventListener("mousemove", (ev) => {
    const box = el.getBoundingClientRect();
    const vx = ((ev.clientX - box.left) / box.width) * W;
    const d = Math.round(x0 + ((vx - L) / (W - L - R)) * (x1 - x0));
    if (d < x0 || d > x1) { tip.hidden = true; return; }
    cursor.setAttribute("x1", X(d));
    cursor.setAttribute("x2", X(d));
    const lines = series.map((s, i) => maps[i].has(d) ? `<div class="${esc(s.cls)}">${esc(s.label)}: ${format.tip(maps[i].get(d))}</div>` : "").join("");
    tip.innerHTML = `<div class="dim">${dayDate(d)}</div>` + (lines || '<div class="dim">kein Wert</div>');
    tip.hidden = false;
    const px = ((X(d) / W) * box.width);
    tip.style.left = Math.min(px + 12, box.width - tip.offsetWidth - 4) + "px";
    tip.style.top = "8px";
  });
  el.addEventListener("mouseleave", () => { tip.hidden = true; cursor.setAttribute("x1", -10); cursor.setAttribute("x2", -10); });
  return wrap;
}

function moneyAxis(v) {
  if (v >= 10000) return NUM.format(Math.round(v / 100) / 100) + " g";
  if (v >= 100) return NUM.format(Math.round(v) / 100) + " s";
  return Math.round(v) + " c";
}

// ---------------------------------------------------------------------------
// Anmeldung
// ---------------------------------------------------------------------------
const onPlaner = () => location.pathname.startsWith("/planer/");

function showLogin() {
  setNav(onPlaner() ? "planer" : "");
  showAccess(null);
  view.innerHTML = `<form class="card login" id="login">
    <h1>Anmelden</h1>
    ${onPlaner() ? '<p>Der Leistenplaner braucht dieselbe Anmeldung wie das Auktionshaus.</p>' : ""}
    <p class="dim small">Der Token steht in <code>uploader\\config.json</code> auf deinem PC (Feld <code>token</code>).
    Mit einem Lesezugang: den Token, den du bekommen hast. Der Browser merkt sich die Anmeldung ein Jahr lang.</p>
    <input id="token" type="password" autocomplete="current-password" placeholder="Token" required>
    <button class="primary" type="submit">Anmelden</button>
    <p id="loginErr" class="up small" hidden></p>
  </form>`;
  $("#token").focus();
  $("#login").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const err = $("#loginErr");
    err.hidden = true;
    try {
      const done = await api("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: $("#token").value }) });
      showAccess(done.access);
      statusCache = null;
      route();
    } catch (e) {
      if (e instanceof Stop) return;
      err.textContent = e.message;
      err.hidden = false;
    }
  });
}

$("#logout").addEventListener("click", async (ev) => {
  ev.preventDefault();
  await fetch("/api/logout", { method: "POST", credentials: "same-origin" });
  statusCache = null;
  namesCache = null;
  scanCache.clear();
  showLogin();
});

// ---------------------------------------------------------------------------
// Übersicht
// ---------------------------------------------------------------------------
async function pageStart() {
  setNav("start");
  const st = await status(true);
  const byId = new Map(st.houses.map((h) => [h.id, h]));
  if (!st.houses.length) {
    message(`<h1>Noch kein Scan</h1><p>Sobald conUI einen Vollscan gespeichert und der Uploader ihn geschickt hat, erscheint er hier.</p>
      <ol><li>In conUI: Einstellungen › Auktionshaus › <b>Vollscans für eine Webseite speichern</b> an.</li>
      <li>Am Auktionator <b>Vollscan</b> klicken, danach <b>/reload</b> (conUI fragt).</li>
      <li>Der Uploader auf deinem PC schickt ihn innerhalb weniger Sekunden.</li></ol>`);
    return;
  }
  const cards = st.houses.map((h) => `<div class="card house-${esc(h.kind)}">
      <h2>${esc(houseName(h))}</h2>
      ${h.at ? `<div class="big">${ago(h.at, st.now)}</div><div class="dim small">${stamp(h.at)} · ${esc(h.key)}</div>
      <dl class="kv" style="margin-top:.6rem"><dt>Gegenstände</dt><dd>${NUM.format(h.items)}</dd><dt>Angebote</dt><dd>${NUM.format(h.listings)}</dd></dl>`
      : '<p class="dim">Kein Scan in den letzten Wochen.</p>'}
    </div>`).join("");
  view.innerHTML = `<h1>Übersicht</h1><div class="grid">${cards}</div>
    <div class="section"><h2>Ansichten</h2><div class="grid">
      <a class="card" href="#/vergleich"><b>Beide Häuser</b><div class="dim small">Der letzte Scan zweier Häuser nebeneinander, mit dem Preisunterschied.</div></a>
      <a class="card" href="#/aenderungen"><b>Größte Änderungen</b><div class="dim small">Was seit dem letzten Scan, gestern oder letzter Woche am stärksten gefallen oder gestiegen ist.</div></a>
      <a class="card" href="#/muster"><b>Muster</b><div class="dim small">Wiederkehrende Preis-Muster mit Backtest, von Claude beurteilt (alle 2 Tage).</div></a>
      <a class="card" href="/planer/"><b>Leistenplaner</b><div class="dim small">Paladin und Magier: Leisten, Makros, Stufenplan, Route, Berufe und Ausrüstung.</div></a>
      <div class="card"><b>Preisverlauf</b><div class="dim small">Oben einen Gegenstand suchen: Preis und Stückzahl der Häuser über die Tage.</div></div>
    </div></div>
    <div class="section"><h2>Letzte Scans</h2><div id="scans"></div></div>`;
  table($("#scans"), {
    rows: st.scans,
    sort: { key: "at", desc: true },
    limit: 20,
    columns: [
      { key: "at", label: "Zeit", cell: (r) => `${stamp(r.at)} <span class="dim small">${ago(r.at, st.now)}</span>` },
      { key: "house", label: "Haus", value: (r) => houseName(byId.get(r.house) || {}), cell: (r) => {
        const h = byId.get(r.house);
        return h ? `<span class="${houseClass(h)}">${esc(houseName(h))}</span>` : r.house;
      } },
      { key: "items", label: "Gegenstände", cell: (r) => NUM.format(r.items) },
      { key: "listings", label: "Angebote", cell: (r) => NUM.format(r.listings) },
    ],
  });
}

// ---------------------------------------------------------------------------
// Ein Gegenstand
// ---------------------------------------------------------------------------
const itemState = { range: 30, field: "low" };

async function pageItem(id) {
  setNav("");
  const data = await api(`/api/item/${id}`);
  const { item, houses } = data;
  const rows = data.days.map(([house, day, low, last, units, offers, seen]) => ({ house, day, low, last, units, offers, seen }));
  const withData = houses.filter((h) => rows.some((r) => r.house === h.id));
  document.title = (item.name || `Gegenstand ${item.id}`) + " · Auktionshaus";

  const cards = withData.map((h) => {
    const mine = rows.filter((r) => r.house === h.id);
    const latest = mine[mine.length - 1];
    const before = mine.length > 1 ? mine[mine.length - 2] : null;
    const lows = mine.slice(-14).map((r) => r.low).sort((a, b) => a - b);
    const median = lows.length ? (lows.length % 2 ? lows[(lows.length - 1) / 2] : (lows[lows.length / 2 - 1] + lows[lows.length / 2]) / 2) : null;
    // daily.seen ist der letzte Scan, der etwas geändert hat; ob er im neuesten Scan steht, sagt h.present.
    const stale = h.at && !h.present ? `<div class="up small">Im letzten Scan (${stamp(h.at)}) nicht gesehen.</div>` : "";
    return `<div class="card house-${esc(h.kind)}">
      <h2>${esc(houseName(h))}</h2>
      <div class="big">${money(latest.last)}</div>
      <div class="dim small">Stand ${stamp(h.at && h.present ? h.at : latest.seen)}${before ? ` · zum Vortag ${change(latest.low, before.low)}` : ""}</div>${stale}
      <dl class="kv" style="margin-top:.6rem">
        <dt>Tiefstpreis heute</dt><dd>${money(latest.low)}</dd>
        <dt>Mittel 14 Tage</dt><dd>${money(median)}</dd>
        <dt>Stück</dt><dd>${NUM.format(latest.units)}</dd>
        <dt>Angebote</dt><dd>${NUM.format(latest.offers)}</dd>
      </dl></div>`;
  }).join("");

  view.innerHTML = `<div class="row"><h1 class="q${item.quality ?? 1}">${esc(item.name || `Gegenstand ${item.id}`)}</h1><span class="spacer"></span>
      <a class="small" href="https://www.wowhead.com/classic/de/item=${item.id}" target="_blank" rel="noopener">Wowhead ↗</a></div>
    <p class="dim small" style="margin-top:-.3rem">ID ${item.id}</p>
    ${withData.length ? `<div class="grid">${cards}</div>` : '<p class="dim">Noch keine Preise.</p>'}
    <div class="section card">
      <div class="controls" style="margin-top:0">
        <div class="seg" id="range">${[[14, "14 T"], [30, "30 T"], [90, "90 T"], [0, "Alles"]].map(([v, l]) =>
          `<button type="button" data-v="${v}" class="${itemState.range === v ? "on" : ""}">${l}</button>`).join("")}</div>
        <div class="seg" id="field">${[["low", "Tiefstpreis des Tages"], ["last", "Letzter Scan des Tages"]].map(([v, l]) =>
          `<button type="button" data-v="${v}" class="${itemState.field === v ? "on" : ""}">${l}</button>`).join("")}</div>
        <span class="spacer"></span>
        <div class="legend">${withData.map((h) => `<span class="${houseClass(h)}">${esc(houseName(h))}</span>`).join("")}</div>
      </div>
      <h3>Preis pro Stück</h3><div id="priceChart"></div>
      <h3 style="margin-top:1rem">Angebotene Stück</h3><div id="unitChart"></div>
    </div>
    <div class="section card" id="itemMuster" hidden></div>
    <div class="section"><h2>Tage</h2>${withData.length > 1 ? '<div class="controls" id="dayPair"></div>' : ""}<div id="dayTable"></div></div>`;
  itemMuster(id, $("#itemMuster"));

  function draw() {
    const lastDay = rows.length ? rows[rows.length - 1].day : 0;
    const from = itemState.range ? lastDay - itemState.range + 1 : -Infinity;
    const shown = rows.filter((r) => r.day >= from);
    const series = (field) => withData.map((h) => ({
      cls: houseClass(h), label: houseName(h), points: shown.filter((r) => r.house === h.id).map((r) => [r.day, r[field]]),
    }));
    $("#priceChart").replaceChildren(lineChart({ series: series(itemState.field), format: { axis: moneyAxis, tip: money } }));
    $("#unitChart").replaceChildren(lineChart({ series: series("units"), height: 170, format: { axis: (v) => NUM.format(Math.round(v)), tip: (v) => NUM.format(v) + " Stück" } }));
  }
  draw();
  for (const [sel, key, num] of [["#range", "range", true], ["#field", "field", false]]) {
    $(sel).addEventListener("click", (ev) => {
      const b = ev.target.closest("button");
      if (!b) return;
      itemState[key] = num ? Number(b.dataset.v) : b.dataset.v;
      for (const x of $(sel).querySelectorAll("button")) x.classList.toggle("on", x === b);
      draw();
    });
  }

  // Die Tage-Tabelle: eine Zeile pro Tag, je Haus Tiefstpreis, Stück und Angebote.
  const byDay = new Map();
  for (const r of rows) {
    if (!byDay.has(r.day)) byDay.set(r.day, { day: r.day });
    byDay.get(r.day)[r.house] = r;
  }
  const columns = [{ key: "day", label: "Tag", cell: (r) => dayDate(r.day) }];
  for (const h of withData) {
    const c = houseClass(h), n = houseName(h);
    columns.push(
      { key: "low" + h.id, label: `${esc(n)} Tiefst`, cls: c, value: (r) => r[h.id]?.low, cell: (r) => money(r[h.id]?.low) },
      { key: "units" + h.id, label: "Stück", cls: c, value: (r) => r[h.id]?.units, cell: (r) => r[h.id] ? NUM.format(r[h.id].units) : "–" },
      { key: "offers" + h.id, label: "Angebote", cls: c, value: (r) => r[h.id]?.offers, cell: (r) => r[h.id] ? NUM.format(r[h.id].offers) : "–" },
    );
  }
  // Der Unterschied zwischen den zwei gewählten Häusern (bei drei Häusern wählbar, Standard Horde zu Neutral).
  function drawDays(pair) {
    const cols = columns.slice();
    if (pair.length === 2) {
      const [a, b] = pair;
      cols.push({ key: "diff", label: `${esc(houseName(b))} zu ${esc(houseName(a))}`, title: `Wie viel teurer (rot) oder günstiger (grün) ${houseName(b)} ist als ${houseName(a)}`,
        value: (r) => r[a.id] && r[b.id] ? (r[b.id].low - r[a.id].low) / r[a.id].low : null,
        cell: (r) => r[a.id] && r[b.id] ? change(r[b.id].low, r[a.id].low) : '<span class="dim">–</span>' });
    }
    table($("#dayTable"), { rows: [...byDay.values()], sort: { key: "day", desc: true }, limit: 30, columns: cols });
  }
  const pair = comparePair(withData);
  if (pair.length === 2) {
    const ctl = pairControls(withData, pair, drawDays);
    $("#dayPair").innerHTML = ctl.html;
    ctl.bind();
  }
  drawDays(pair);
}

// ---------------------------------------------------------------------------
// Beide Häuser
// ---------------------------------------------------------------------------
const compareState = { text: "", minGold: 0, both: true, minUnits: 0 };

async function pageCompare() {
  setNav("vergleich");
  const st = await status(true);
  const withScan = st.houses.filter((h) => h.at);
  if (!withScan.length) return message("Noch kein Scan. Siehe Übersicht.");
  // Zwei Häuser nebeneinander; bei drei Häusern wählbar (Standard Horde gegen Neutral).
  const houses = comparePair(withScan);
  view.innerHTML = '<h1>Beide Häuser</h1><p class="dim">Lade die letzten Scans …</p>';
  const scans = await Promise.all(houses.map((h) => scanOf(h.id, h.at)));
  const rows = new Map();
  scans.forEach((scan, i) => {
    for (const [id, name, quality, low, units, offers] of scan.items) {
      let r = rows.get(id);
      if (!r) rows.set(id, (r = { id, name, quality }));
      if (!r.name && name) { r.name = name; r.quality = quality; }
      r[i] = { low, units, offers };
    }
  });
  const all = [...rows.values()];
  let pairCtl = null;
  view.innerHTML = `<h1>Beide Häuser</h1>
    <p class="dim small">${houses.map((h, i) => `<span class="${houseClass(h)}">${esc(houseName(h))}</span>: ${stamp(h.at)} (${NUM.format(scans[i].items.length)} Gegenstände)`).join(" · ")}</p>
    <div class="controls">
      ${houses.length > 1 ? (pairCtl = pairControls(withScan, houses, () => pageCompare().catch((e) => { if (!(e instanceof Stop)) message(`<b>Fehler:</b> ${esc(e.message)}`, true); }))).html : ""}
      <label>Name enthält<input id="cText" type="search" value="${esc(compareState.text)}"></label>
      <label>Preis ab (Gold)<input id="cGold" type="number" min="0" step="0.01" value="${compareState.minGold}" style="width:7rem"></label>
      <label>Stück ab<input id="cUnits" type="number" min="0" step="1" value="${compareState.minUnits}" style="width:6rem"></label>
      ${houses.length > 1 ? `<label class="check"><input id="cBoth" type="checkbox" ${compareState.both ? "checked" : ""}> nur in beiden Häusern</label>` : ""}
      <span class="spacer"></span><span id="cCount" class="dim small"></span>
    </div>
    <div id="cTable"></div>`;
  const columns = [{ key: "name", label: "Gegenstand", desc: false, value: (r) => r.name || "~" + r.id, cell: (r) => itemLink(r.id, r.name, r.quality) }];
  houses.forEach((h, i) => {
    const c = houseClass(h);
    columns.push(
      { key: "low" + i, label: `${esc(houseName(h))} Preis`, cls: c, value: (r) => r[i]?.low, cell: (r) => money(r[i]?.low) },
      { key: "units" + i, label: "Stück", cls: c, value: (r) => r[i]?.units, cell: (r) => r[i] ? NUM.format(r[i].units) : "–" },
      { key: "offers" + i, label: "Angebote", cls: c, value: (r) => r[i]?.offers, cell: (r) => r[i] ? NUM.format(r[i].offers) : "–" },
    );
  });
  if (houses.length > 1) {
    columns.push({ key: "diff", label: `${esc(houseName(houses[1]))} zu ${esc(houseName(houses[0]))}`,
      title: `Wie viel teurer (rot) oder günstiger (grün) ${houseName(houses[1])} ist als ${houseName(houses[0])}`,
      value: (r) => r[0] && r[1] ? (r[1].low - r[0].low) / r[0].low : null, cell: (r) => r[0] && r[1] ? change(r[1].low, r[0].low) : '<span class="dim">–</span>' });
  }
  function draw() {
    const text = compareState.text.trim().toLowerCase();
    const min = Math.round((Number(compareState.minGold) || 0) * 10000);
    const units = Number(compareState.minUnits) || 0;
    const shown = all.filter((r) => {
      if (text && !(r.name || "").toLowerCase().includes(text) && String(r.id) !== text) return false;
      if (compareState.both && houses.length > 1 && !(r[0] && r[1])) return false;
      const lows = houses.map((_, i) => r[i]?.low).filter((x) => x != null);
      if (min && Math.max(...lows) < min) return false;
      if (units && !houses.some((_, i) => (r[i]?.units || 0) >= units)) return false;
      return true;
    });
    $("#cCount").textContent = `${NUM.format(shown.length)} von ${NUM.format(all.length)} Gegenständen`;
    table($("#cTable"), { rows: shown, columns, sort: houses.length > 1 ? { key: "diff", desc: true } : { key: "name", desc: false } });
  }
  draw();
  let timer;
  const bind = (sel, key, prop = "value") => $(sel)?.addEventListener("input", (ev) => {
    compareState[key] = ev.target[prop];
    clearTimeout(timer);
    timer = setTimeout(draw, 150);
  });
  pairCtl?.bind();
  bind("#cText", "text");
  bind("#cGold", "minGold");
  bind("#cUnits", "minUnits");
  bind("#cBoth", "both", "checked");
}

// ---------------------------------------------------------------------------
// Größte Änderungen
// ---------------------------------------------------------------------------
const PERIODS = [["scan", "Vorheriger Scan"], ["1", "1 Tag"], ["7", "7 Tage"], ["14", "14 Tage"]];
const MODES = [["down", "Gefallen"], ["up", "Gestiegen"], ["new", "Neu im Angebot"], ["gone", "Verschwunden"]];
const changeState = { house: null, period: "1", mode: "down", minGold: 0.1, minUnits: 0, text: "" };

async function pageChanges() {
  setNav("aenderungen");
  const st = await status(true);
  const houses = st.houses.filter((h) => h.at);
  if (!houses.length) return message("Noch kein Scan. Siehe Übersicht.");
  if (!houses.some((h) => h.id === changeState.house)) changeState.house = houses[0].id;
  view.innerHTML = `<h1>Größte Änderungen</h1>
    <div class="controls">
      <label>Haus<select id="chHouse">${houses.map((h) => `<option value="${h.id}" ${h.id === changeState.house ? "selected" : ""}>${esc(houseName(h))}</option>`).join("")}</select></label>
      <label>Verglichen mit<select id="chPeriod">${PERIODS.map(([v, l]) => `<option value="${v}" ${v === changeState.period ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <div class="seg" id="chMode">${MODES.map(([v, l]) => `<button type="button" data-v="${v}" class="${v === changeState.mode ? "on" : ""}">${l}</button>`).join("")}</div>
      <label>Preis ab (Gold)<input id="chGold" type="number" min="0" step="0.01" value="${changeState.minGold}" style="width:7rem"></label>
      <label>Stück ab<input id="chUnits" type="number" min="0" step="1" value="${changeState.minUnits}" style="width:6rem"></label>
      <label>Name enthält<input id="chText" type="search" value="${esc(changeState.text)}"></label>
    </div>
    <p id="chInfo" class="dim small"></p><div id="chTable"></div>`;

  // Die Zeilen des geladenen Vergleichs; die Filter zeichnen sie neu, ohne zu laden.
  let current = null;
  async function load() {
    const house = houses.find((h) => h.id === changeState.house);
    $("#chInfo").textContent = "Lade …";
    $("#chTable").innerHTML = "";
    const now = await scanOf(house.id, house.at);
    const before = changeState.period === "scan" ? now.at - 1 : now.at - Number(changeState.period) * 86400 + 1800;
    let then;
    try {
      then = await scanOf(house.id, before);
    } catch (e) {
      if (e instanceof Stop) throw e;
      $("#chInfo").innerHTML = `Kein älterer Scan von ${esc(houseName(house))} bis ${stamp(before)}. Rohe Scans werden nur begrenzt aufbewahrt (Standard 183 Tage).`;
      return;
    }
    const old = new Map(then.items.map((r) => [r[0], r]));
    const cur = new Map(now.items.map((r) => [r[0], r]));
    const rows = [];
    for (const [id, name, quality, low, units, offers] of now.items) {
      const o = old.get(id);
      rows.push({ id, name, quality, low, units, offers, oldLow: o?.[3], oldUnits: o?.[4], oldOffers: o?.[5] });
    }
    for (const [id, name, quality, low, units, offers] of then.items) {
      if (!cur.has(id)) rows.push({ id, name, quality, oldLow: low, oldUnits: units, oldOffers: offers });
    }
    for (const r of rows) r.pct = r.low != null && r.oldLow != null ? (r.low - r.oldLow) / r.oldLow : null;
    $("#chInfo").innerHTML = `Jetzt: ${stamp(now.at)} · vorher: ${stamp(then.at)} (${ago(then.at, now.at).replace("vor ", "")} davor)`;
    current = rows;
    draw(rows);
  }

  function draw(rows) {
    const mode = changeState.mode;
    const min = Math.round((Number(changeState.minGold) || 0) * 10000);
    const units = Number(changeState.minUnits) || 0;
    const text = changeState.text.trim().toLowerCase();
    const shown = rows.filter((r) => {
      if (text && !(r.name || "").toLowerCase().includes(text)) return false;
      if (mode === "down" && !(r.pct < 0)) return false;
      if (mode === "up" && !(r.pct > 0)) return false;
      if (mode === "new" && r.oldLow != null) return false;
      if (mode === "gone" && r.low != null) return false;
      if (min && Math.max(r.low || 0, r.oldLow || 0) < min) return false;
      if (units && Math.max(r.units || 0, r.oldUnits || 0) < units) return false;
      return true;
    });
    const columns = [
      { key: "name", label: "Gegenstand", desc: false, value: (r) => r.name || "~" + r.id, cell: (r) => itemLink(r.id, r.name, r.quality) },
      { key: "low", label: "Jetzt", cell: (r) => money(r.low) },
      { key: "oldLow", label: "Vorher", cell: (r) => money(r.oldLow) },
      { key: "pct", label: "Änderung", desc: mode !== "down", cell: (r) => r.pct == null ? '<span class="dim">–</span>' : change(r.low, r.oldLow) },
      { key: "units", label: "Stück jetzt", cell: (r) => r.units != null ? NUM.format(r.units) : "–" },
      { key: "oldUnits", label: "Stück vorher", cell: (r) => r.oldUnits != null ? NUM.format(r.oldUnits) : "–" },
      { key: "offers", label: "Angebote", cell: (r) => r.offers != null ? NUM.format(r.offers) : "–" },
    ];
    const sort = mode === "down" ? { key: "pct", desc: false } : mode === "up" ? { key: "pct", desc: true }
      : mode === "new" ? { key: "low", desc: true } : { key: "oldLow", desc: true };
    table($("#chTable"), { rows: shown, columns, sort, limit: 100, empty: "Nichts, das zu den Filtern passt." });
  }

  const reload = async () => {
    try {
      current = null;
      await load();
    } catch (e) {
      if (!(e instanceof Stop)) $("#chInfo").innerHTML = `<span class="up">${esc(e.message)}</span>`;
    }
  };
  $("#chHouse").addEventListener("change", (ev) => { changeState.house = Number(ev.target.value); reload(); });
  $("#chPeriod").addEventListener("change", (ev) => { changeState.period = ev.target.value; reload(); });
  $("#chMode").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    changeState.mode = b.dataset.v;
    for (const x of $("#chMode").querySelectorAll("button")) x.classList.toggle("on", x === b);
    if (current) draw(current);
  });
  let timer;
  for (const [sel, key] of [["#chGold", "minGold"], ["#chUnits", "minUnits"], ["#chText", "text"]]) {
    $(sel).addEventListener("input", (ev) => {
      changeState[key] = ev.target.value;
      clearTimeout(timer);
      timer = setTimeout(() => current && draw(current), 150);
    });
  }
  await reload();
}

// ---------------------------------------------------------------------------
// Suche oben
// ---------------------------------------------------------------------------
(function search() {
  const input = $("#q"), box = $("#suggest");
  let timer, seq = 0, results = [], sel = -1;
  function show() {
    box.hidden = !input.value.trim();
    box.innerHTML = results.length
      ? results.map((r, i) => `<a href="#/item/${r.id}" class="${i === sel ? "sel" : ""}"><span class="q${r.quality ?? 1}">${esc(r.name || "Gegenstand " + r.id)}</span><span class="dim small">${r.id}</span></a>`).join("")
      : '<div class="none">Nichts gefunden.</div>';
  }
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) { box.hidden = true; return; }
    timer = setTimeout(async () => {
      const mine = ++seq;
      try {
        const data = await api("/api/search?q=" + encodeURIComponent(q));
        if (mine !== seq) return;
        results = data.items;
        sel = results.length ? 0 : -1;
        show();
      } catch { /* angemeldet sein muss man ohnehin */ }
    }, 180);
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      if (!results.length) return;
      sel = (sel + (ev.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
      show();
    } else if (ev.key === "Escape") {
      box.hidden = true;
    }
  });
  $("#search").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const q = input.value.trim();
    const pick = results[sel] || results[0];
    if (pick) location.hash = `#/item/${pick.id}`;
    else if (/^\d+$/.test(q)) location.hash = `#/item/${q}`;
    else return;
    box.hidden = true;
    input.value = "";
    input.blur();
  });
  box.addEventListener("click", () => { box.hidden = true; input.value = ""; });
  document.addEventListener("click", (ev) => { if (!ev.target.closest("#search")) box.hidden = true; });
})();

// ---------------------------------------------------------------------------
// Muster (scripts/muster-analyse.mjs, alle 2 Tage auf dem Server)
// ---------------------------------------------------------------------------
const URTEIL = { stark: "stark", mittel: "mittel", schwach: "schwach", rauschen: "Rauschen" };
const ART = { wochentag: "Wochentag", uhrzeit: "Uhrzeit", haeuser: "Zwischen Häusern", einbruch: "Einbruch", nachfrage: "Nachfrage" };
const STATUS = {
  ok: "von Claude beurteilt", "ohne-claude": "ohne Claude gerechnet", budget: "nicht an Claude geschickt (Budget)",
  abgelehnt: "von Claude abgelehnt", fehler: "Fehler beim Aufruf", keine: "keine Kandidaten",
};
const WT_KURZ = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
const pct = (x) => (x == null || !isFinite(x) ? "–" : `${Math.round(x * 100)} %`);
const uhr = (h) => `${String(h).padStart(2, "0")} Uhr`;
const musterState = { lauf: 0, rauschen: false };

// Die Regel als Satz (wie regelText in scripts/muster-analyse.mjs).
function regelText(m) {
  const d = m.daten, r = d.regel || {}, haus = HOUSE_NAME[d.haus] || d.haus;
  switch (m.art) {
    case "wochentag": return `${haus}: ${r.kauf} kaufen, ${r.verkauf} verkaufen`;
    case "uhrzeit": return `${haus}: um ${uhr(r.kaufStunde)} kaufen, um ${uhr(r.verkaufStunde)} verkaufen`;
    case "haeuser": return `${HOUSE_NAME[r.kaufHaus]} kaufen, ${HOUSE_NAME[r.verkaufHaus]} verkaufen (Spanne an ${pct(d.traegt)} der Tage)`;
    case "einbruch": return `${haus}: unter ${pct(r.unter)} des Üblichen kaufen, nach 24–48 Stunden verkaufen (${d.einbrueche} Einbrüche)`;
    case "nachfrage": return `${haus}: ${pct(r.anteil)} der Käufe zwischen ${uhr(r.vonStunde)} und ${uhr(r.bisStunde)}`;
    default: return m.art;
  }
}

// Ein kleines Balkenprofil (Wochentage oder Stunden); kauf grün, verkauf bernstein.
function profil(m) {
  const d = m.daten, r = d.regel || {}, werte = d.profil;
  if (!Array.isArray(werte) || !werte.some((v) => v != null)) return "";
  const stunden = werte.length === 24;
  const ok = werte.filter((v) => v != null), min = Math.min(...ok), max = Math.max(...ok);
  const markiert = (i) => {
    if (m.art === "wochentag") return i === r.kaufTag ? "buy" : i === r.verkaufTag ? "sell" : "";
    if (m.art === "uhrzeit") return i === r.kaufStunde ? "buy" : i === r.verkaufStunde ? "sell" : "";
    if (m.art === "nachfrage") return (i - r.vonStunde + 24) % 24 < 4 ? "sell" : "";
    return "";
  };
  const name = (i) => (stunden ? uhr(i) : WT_KURZ[i]);
  const wert = (v) => (m.art === "nachfrage" ? `${NUM.format(v)} Stück je Stunde` : `${v >= 1 ? "+" : ""}${PCT.format((v - 1) * 100)} % zum Umfeld`);
  const bars = werte.map((v, i) => {
    const h = v == null ? 0 : max > min ? 12 + (88 * (v - min)) / (max - min) : 50;
    return `<span class="${markiert(i)}" style="height:${h.toFixed(1)}%" title="${esc(name(i))}: ${v == null ? "keine Daten" : esc(wert(v))}"></span>`;
  }).join("");
  const achse = stunden ? [0, 6, 12, 18].map((h) => `<span style="left:${(h / 24) * 100}%">${h}</span>`).join("")
    : WT_KURZ.map((t, i) => `<span style="left:${((i + 0.5) / 7) * 100}%;transform:translateX(-50%)">${t}</span>`).join("");
  return `<div class="profil">${bars}</div><div class="profil-x">${achse}</div>`;
}

function musterKarte(m) {
  const d = m.daten, bt = d.backtest, l = d.liquiditaet || {}, lv = m.art === "haeuser" ? d.liquiditaetVerkauf : null;
  const titel = m.titel || `${m.name || `Gegenstand ${m.item}`}: ${ART[m.art] || m.art}`;
  const urteil = m.urteil ? `<span class="badge u-${esc(m.urteil)}">${esc(URTEIL[m.urteil] || m.urteil)}</span>` : "";
  const backtest = bt
    ? `<dt>Backtest</dt><dd>${NUM.format(bt.handel)} Käufe, ${NUM.format(bt.gewonnen)} mit Gewinn</dd>
       <dt>Gewinn je Stück</dt><dd>${money(bt.schnittGewinn)}</dd><dt>davon Median</dt><dd>${money(bt.medianGewinn)}</dd>`
    : "";
  return `<div class="card muster house-${esc(d.haus)}${m.urteil === "rauschen" ? " rauschen" : ""}">
    <div class="kopf"><h2>${esc(titel)}</h2>${urteil}</div>
    <div class="small">${itemLink(m.item, m.name, m.quality)} · <span class="dim">${esc(ART[m.art] || m.art)}</span></div>
    <p class="regel">${esc(regelText(m))}</p>
    ${profil(m)}
    <dl class="kv small">
      <dt>Preis (Median)</dt><dd>${money(d.preis)}</dd>
      ${m.art === "nachfrage" ? "" : `<dt>Vorteil nach Gebühr</dt><dd>${pct(d.effekt)}</dd>`}
      ${backtest}
      <dt>Menge${lv ? " (Kaufhaus)" : ""}</dt><dd>${NUM.format(l.stueck ?? 0)} Stück, ${NUM.format(l.angebote ?? 0)} Angebote</dd>
      ${l.wegProTag != null ? `<dt>Weg je Tag</dt><dd>etwa ${NUM.format(l.wegProTag)} Stück</dd>` : ""}
      ${lv ? `<dt>Menge (Verkaufshaus)</dt><dd>${NUM.format(lv.stueck ?? 0)} Stück, ${NUM.format(lv.angebote ?? 0)} Angebote${lv.wegProTag != null ? `, etwa ${NUM.format(lv.wegProTag)} weg je Tag` : ""}</dd>` : ""}
      <dt>Tage</dt><dd>${NUM.format(d.tage ?? 0)}</dd>
    </dl>
    ${m.erklaerung ? `<p>${esc(m.erklaerung)}</p>` : ""}
    ${m.handlung ? `<p><b>Handlung:</b> ${esc(m.handlung)}</p>` : ""}
    ${m.risiko ? `<p class="dim"><b>Risiko:</b> ${esc(m.risiko)}</p>` : ""}
  </div>`;
}

async function pageMuster() {
  setNav("muster");
  const data = await api(`/api/muster${musterState.lauf ? `?lauf=${musterState.lauf}` : ""}`);
  if (!data.lauf) {
    message(`<h1>Muster</h1><p>Noch keine Auswertung. Sie läuft alle 2 Tage auf dem Server (<code>wow-auktionen-muster.timer</code>,
      siehe docs/eigener-server.md) und braucht dafür ein paar Tage stündliche Scans.</p>`);
    return;
  }
  const lauf = data.lauf, i = lauf.info || {};
  const zeigen = data.muster.filter((m) => musterState.rauschen || m.urteil !== "rauschen");
  const versteckt = data.muster.length - zeigen.length;
  const kosten = lauf.modell
    ? `${esc(lauf.modell)}: ${lauf.kosten.toFixed(3).replace(".", ",")} $ für diesen Lauf, ${data.monat.toFixed(2).replace(".", ",")} $ in 30 Tagen${i.monatMax ? ` (Grenze ${i.monatMax} $)` : ""}`
    : "ohne Claude";
  view.innerHTML = `<div class="row"><h1>Muster</h1><span class="spacer"></span>
      <label class="small dim">Lauf <select id="lauf">${data.laeufe.map((l) => `<option value="${l.id}" ${l.id === lauf.id ? "selected" : ""}>${stamp(l.at)} · ${esc(STATUS[l.status] || l.status)} · ${l.muster}</option>`).join("")}</select></label>
      <label class="small check"><input type="checkbox" id="rauschen" ${musterState.rauschen ? "checked" : ""}> Rauschen zeigen</label></div>
    <div class="card">
      ${lauf.zusammenfassung ? `<p style="margin-top:0">${esc(lauf.zusammenfassung)}</p>` : ""}
      <p class="small dim" style="margin:0">${stamp(lauf.at)} · ${esc(STATUS[lauf.status] || lauf.status)}${i.grund ? ` (${esc(i.grund)})` : ""} ·
        Scans ${stamp(lauf.von)} bis ${stamp(lauf.bis)} (${NUM.format(i.tage ?? 0)} Tage, ${NUM.format(lauf.scans)} Scans, ${NUM.format(i.gegenstaende ?? 0)} Gegenstände) ·
        ${NUM.format(i.gefunden ?? 0)} Kandidaten, ${NUM.format(i.nachFilter ?? 0)} nach Filtern · ${kosten}</p>
      <p class="small dim" style="margin-bottom:0">Nur Hinweise, gekauft wird nichts. Backtest: die Regel jeweils nur aus früheren Tagen, Gebühr abgezogen
        (5 % Fraktion, 15 % neutral), ohne Einstellgebühr; ob zum damaligen Tiefstpreis wirklich verkauft worden wäre, ist offen.</p>
    </div>
    <div class="grid section">${zeigen.map(musterKarte).join("") || '<p class="dim">Keine Muster in diesem Lauf.</p>'}</div>
    ${versteckt ? `<p class="dim small">${versteckt} als Rauschen beurteilt, ausgeblendet.</p>` : ""}
    ${lauf.pruefen?.length ? `<div class="section card"><h2>Weitere Prüfungen</h2><ul>${lauf.pruefen.map((p) => `<li>${esc(p)}</li>`).join("")}</ul></div>` : ""}
    ${i.marktTage?.length ? `<div class="section card"><h2>Marktweite Tage</h2><ul>${i.marktTage.map((t) =>
      `<li>${esc(t.datum)} (${esc(t.wochentag)}), ${esc(HOUSE_NAME[t.haus] || t.haus)}: ${change(1 + t.abweichung, 1)} bei ${NUM.format(t.gegenstaende)} Gegenständen</li>`).join("")}</ul></div>` : ""}`;
  $("#lauf").addEventListener("change", (ev) => { musterState.lauf = Number(ev.target.value); pageMuster().catch(() => {}); });
  $("#rauschen").addEventListener("change", (ev) => { musterState.rauschen = ev.target.checked; pageMuster().catch(() => {}); });
}

// Auf der Seite eines Gegenstands: seine Muster aus dem neuesten Lauf, der welche hat (still, wenn es keine gibt).
async function itemMuster(id, box) {
  try {
    const { muster } = await api(`/api/muster?item=${id}`);
    if (!muster.length) return;
    box.innerHTML = `<h2>Muster <span class="dim small">(${stamp(muster[0].at)}, <a href="#/muster">alle</a>)</span></h2>
      <ul>${muster.map((m) => `<li>${esc(regelText(m))}${m.urteil ? ` · <span class="badge u-${esc(m.urteil)}">${esc(URTEIL[m.urteil] || m.urteil)}</span>` : ""}
        ${m.handlung ? `<div class="small dim">${esc(m.handlung)}</div>` : ""}</li>`).join("")}</ul>`;
    box.hidden = false;
  } catch {
    /* ohne Muster bleibt die Seite, wie sie ist */
  }
}

// ---------------------------------------------------------------------------
// Wege
// ---------------------------------------------------------------------------
// Auf /planer/ kommt diese Seite nur, solange der Server keine Anmeldung sieht. Ist sie da (eben angemeldet, oder das
// Cookie fehlte nur, weil der Link von einer anderen Seite kam), einmal dieselbe Adresse mit ?neu=… aufrufen: Diese
// Navigation geht von der eigenen Seite aus, der Browser schickt das Cookie (SameSite=Strict) also mit, und der Server
// liefert den Planer. Der #-Teil bleibt; ?neu nimmt die Leiste des Planers wieder aus der Adresse (server/server.mjs).
// Kommt trotzdem wieder diese Seite, ruft sie sich innerhalb von 10 Sekunden nicht noch einmal auf, statt endlos zu
// laden, und bietet einen Link an. Jede Seite des Planers löscht diese Sperre wieder.
const PLANER_NEU = "ah-planer-neu";
function planerNeu() {
  const u = new URL(location.href);
  u.searchParams.set("neu", String(Date.now()));
  return u.pathname + u.search + u.hash;
}
async function planerNachAnmeldung() {
  setNav("planer");
  document.title = "Planer · Auktionshaus";
  await status(true);
  let last = 0;
  try { last = Number(sessionStorage.getItem(PLANER_NEU)) || 0; } catch { /* kein Speicher */ }
  if (Date.now() - last < 10_000) {
    message(`Der Planer lädt gerade nicht. <a href="${esc(planerNeu())}">Noch einmal versuchen</a>`, true);
    return;
  }
  try { sessionStorage.setItem(PLANER_NEU, String(Date.now())); } catch { /* kein Speicher */ }
  location.replace(planerNeu());
}

async function route() {
  const hash = location.hash.replace(/^#/, "") || "/";
  document.title = "Auktionshaus";
  if (onPlaner()) {
    try {
      await planerNachAnmeldung();
    } catch (e) {
      if (!(e instanceof Stop)) message(`<b>Fehler:</b> ${esc(e.message)}`, true);
    }
    return;
  }
  try {
    const m = hash.match(/^\/item\/(\d+)/);
    // Die Gegenstandsseite fragt den Status sonst nicht; einmal je Laden, damit der Zugangshinweis stimmt.
    if (m) {
      await status();
      await pageItem(Number(m[1]));
    }
    else if (hash.startsWith("/vergleich")) await pageCompare();
    else if (hash.startsWith("/aenderungen")) await pageChanges();
    else if (hash.startsWith("/muster")) await pageMuster();
    else await pageStart();
  } catch (e) {
    if (e instanceof Stop) return;
    message(`<b>Fehler:</b> ${esc(e.message)}`, true);
  }
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);
route();

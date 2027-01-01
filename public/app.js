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
      <a class="card" href="#/muster"><b>Muster</b><div class="dim small">Was sich gerade zu kaufen lohnt und wo es sich wieder verkauft, von Claude beurteilt.</div></a>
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
// Aufbau der Seite: oben, was mit den Preisen von jetzt geht; darunter der Rest, geordnet danach, wie sehr ein Muster an
// Zeiten bindet. Jedes Muster steht genau einmal da, als Zeile mit Kaufpreis, Verkaufspreis und Gewinn; aufgeklappt
// kommen der Ablauf, Claudes Einschätzung und die Zahlen dahinter. Läufe bis 12/2026 (ohne preise) zeigt altKarte.
// Die zweite Ansicht, #/muster/farmen, zeigt aus demselben Lauf, was sich in der offenen Welt zu farmen lohnt (art farm).
const URTEIL = { stark: "stark", mittel: "mittel", schwach: "schwach", rauschen: "Rauschen" };
const ART = { wochentag: "Wochentag", uhrzeit: "Uhrzeit", haeuser: "Zwischen Häusern", grenze: "Preisgrenze", einbruch: "Einbruch", nachfrage: "Nachfrage", farm: "Farmen" };
const GRUPPEN = [
  ["haeuser", "Zwischen den Häusern", "Geht zu jeder Zeit: in einem Haus kaufen, im anderen verkaufen."],
  ["grenze", "Preisgrenzen", "Beim Reinschauen: kaufen, wenn der Preis unter der Grenze liegt, und ein paar Tage später verkaufen, sobald er wieder gestiegen ist."],
  ["wochentag", "Feste Wochentage", "An einem Tag kaufen, an einem anderen verkaufen."],
  ["uhrzeit", "Feste Uhrzeiten", "Braucht zwei Besuche zu bestimmten Zeiten."],
];
const STATUS = {
  ok: "von Claude beurteilt", "ohne-claude": "ohne Claude gerechnet", budget: "ohne Urteil (Budget)",
  abgelehnt: "ohne Urteil (abgelehnt)", fehler: "ohne Urteil (Fehler)", keine: "keine Kandidaten",
};
const WT_KURZ = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
const WT_LANG = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"];
const pct = (x) => (x == null || !isFinite(x) ? "–" : `${Math.round(x * 100)} %`);
const uhr = (h) => `${String(h).padStart(2, "0")} Uhr`;
const musterState = { lauf: 0 };
const IM_HAUS = { Horde: "im Horde-Haus", Alliance: "im Allianz-Haus", Neutral: "im neutralen Haus" };

const MUSTER_GEBUEHR = (haus) => (haus === "Neutral" ? 0.15 : 0.05);
const verkaufHaus = (m) => m.daten.regel?.verkaufHaus || m.daten.haus;
const nachGebuehr = (preis, haus) => (preis - 1) * (1 - MUSTER_GEBUEHR(haus));

// Die Regel als Satz (wie regelText in scripts/muster-analyse.mjs).
function regelText(m) {
  const d = m.daten, r = d.regel || {}, haus = HOUSE_NAME[d.haus] || d.haus;
  switch (m.art) {
    case "haeuser": return `${HOUSE_NAME[r.kaufHaus]} kaufen, ${HOUSE_NAME[r.verkaufHaus]} verkaufen (Spanne an ${pct(d.traegt)} der Tage)`;
    case "grenze": return `${haus}: unter der Preisgrenze kaufen, verkaufen, sobald der Preis wieder gestiegen ist`;
    case "wochentag": return `${haus}: ${r.kauf} kaufen, ${r.verkauf} verkaufen`;
    case "uhrzeit": return r.kaufBis == null ? `${haus}: um ${uhr(r.kaufStunde)} kaufen, um ${uhr(r.verkaufStunde)} verkaufen`
      : `${haus}: ${r.kaufStunde}–${r.kaufBis} Uhr kaufen, ${r.verkaufStunde}–${r.verkaufBis} Uhr verkaufen`;
    case "einbruch": return `${haus}: unter ${pct(r.unter)} des Üblichen kaufen, nach 24–48 Stunden verkaufen (${d.einbrueche} Einbrüche)`;
    case "nachfrage": return `${haus}: ${pct(r.anteil)} der Käufe zwischen ${uhr(r.vonStunde)} und ${uhr(r.bisStunde)}`;
    default: return m.art;
  }
}

// Wochentag (0 = Montag) und Stunde in Berlin, jetzt.
const BERLIN_JETZT = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", weekday: "short", hour: "2-digit", hourCycle: "h23" });
function berlinJetzt() {
  const p = Object.fromEntries(BERLIN_JETZT.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { tag: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday), stunde: Number(p.hour) };
}

// Ein Muster mit den Preisen von jetzt (jetzt: { Haus: { at, preise: { id: [Preis, Stück, Angebote] } } }):
//   da             es gibt überhaupt aktuelle Preise dieses Hauses (sonst sagt die Zeile nichts über jetzt)
//   kauf, verkauf  die heutigen Tiefstpreise am Kauf- und Verkaufsort (null: nicht im Angebot)
//   zeit           bei Uhrzeit und Wochentag: gerade ist die Zeit zum Kaufen
//   geht           jetzt kaufen lohnt: unter der Kaufgrenze; zwischen Häusern muss auch der Verkaufspreis von jetzt tragen,
//                  bei Uhrzeit und Wochentag die Zeit stimmen oder der Preis so tief sein wie sonst zu dieser Zeit
//                  (die Kaufgrenze allein liegt dort über dem üblichen Preis und wäre fast immer erfüllt)
//   gewinn         was je Stück nach Gebühr etwa bleibt, wenn man für einkauf kauft; außer zwischen Häusern (dort zählen
//                  die Preise von jetzt) nie mehr als im Test
function mitPreisen(m, jetzt) {
  const d = m.daten, p = d.preise, r = d.regel, vh = verkaufHaus(m), preis = (haus) => jetzt?.[haus]?.preise?.[m.item]?.[0] ?? null;
  const kauf = preis(d.haus), verkauf = preis(vh), nun = berlinJetzt();
  const zeit = m.art === "uhrzeit" ? (nun.stunde - r.kaufStunde + 24) % 24 < 4 : m.art === "wochentag" ? nun.tag === r.kaufTag : null;
  let geht = kauf != null && kauf <= p.kaufenBis;
  if (m.art === "haeuser") geht = geht && verkauf != null && (verkauf >= p.verkaufen || nachGebuehr(verkauf, vh) >= kauf * 1.1);
  else if (zeit === false) geht = geht && kauf <= p.kaufen;
  const bleibt = nachGebuehr(m.art === "haeuser" && verkauf != null ? Math.min(verkauf, p.verkaufen) : p.verkaufen, vh) - kauf;
  return { m, da: !!jetzt?.[d.haus], kauf, verkauf, zeit, geht, einkauf: geht ? kauf : p.kaufen,
    gewinn: Math.round(!geht ? d.gewinn : m.art === "haeuser" ? bleibt : Math.min(bleibt, d.gewinn)) };
}

// Ein kleines Balkenprofil (Wochentage oder Stunden); Kauf grün, Verkauf bernstein.
function profil(m) {
  const d = m.daten, r = d.regel || {}, werte = d.profil;
  if (!Array.isArray(werte) || !werte.some((v) => v != null)) return "";
  const stunden = werte.length === 24;
  const ok = werte.filter((v) => v != null), min = Math.min(...ok), max = Math.max(...ok);
  const in4 = (i, von) => (i - von + 24) % 24 < 4;
  const markiert = (i) => {
    if (m.art === "wochentag") return i === r.kaufTag ? "buy" : i === r.verkaufTag ? "sell" : "";
    if (m.art === "uhrzeit" && r.kaufBis != null) return in4(i, r.kaufStunde) ? "buy" : in4(i, r.verkaufStunde) ? "sell" : "";
    if (m.art === "uhrzeit") return i === r.kaufStunde ? "buy" : i === r.verkaufStunde ? "sell" : "";
    if (m.art === "nachfrage") return in4(i, r.vonStunde) ? "sell" : "";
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

// Der Ablauf in Schritten, mit den Preisen des Musters.
function ablauf(m) {
  const d = m.daten, r = d.regel, p = d.preise, hier = IM_HAUS[d.haus], dort = IM_HAUS[verkaufHaus(m)];
  const gebuehr = `${Math.round(MUSTER_GEBUEHR(verkaufHaus(m)) * 100)}\u00a0% Gebühr`;
  const stunden = (von, bis) => `zwischen ${von} und ${bis} Uhr`;
  switch (m.art) {
    case "haeuser": return [
      `Kaufe ${hier}, höchstens ${money(p.kaufenBis)} je Stück. Üblich sind dort zurzeit ${money(p.ueblich)}.`,
      `Stelle es ${dort} für etwa ${money(p.verkaufen)} je Stück ein. Davon gehen ${gebuehr} ab.`];
    case "grenze": return [
      `Wenn du ohnehin ins Auktionshaus schaust: Kostet es ${hier} höchstens ${money(p.kaufenBis)}, kaufe. Üblich sind ${money(p.ueblich)}.`,
      `Sieh bei einem späteren Besuch wieder nach dem Preis. Liegt er bei mindestens ${money(r.verkaufAb)}, verkaufe: Dann bleiben nach ${gebuehr} mindestens 10\u00a0%.`,
      `Ist er nach ${r.maxTage} Tagen noch darunter, verkaufe zum Preis des Tages. Genau so wurde getestet.`];
    case "wochentag": return [
      `Kaufe am ${WT_LANG[r.kaufTag]} ${hier}, höchstens ${money(p.kaufenBis)} je Stück.`,
      `Stelle es am ${WT_LANG[r.verkaufTag]} für etwa ${money(p.verkaufen)} ein. Davon gehen ${gebuehr} ab.`];
    default: return [
      `Kaufe ${stunden(r.kaufStunde, r.kaufBis)} ${hier}, höchstens ${money(p.kaufenBis)} je Stück.`,
      `Stelle es ${stunden(r.verkaufStunde, r.verkaufBis)} für etwa ${money(p.verkaufen)} ein. Davon gehen ${gebuehr} ab.`];
  }
}

// Die Antwort auf „Muss ich ständig nachsehen?“, für jede Art.
function nachsehen({ m, geht, zeit }) {
  const d = m.daten, e = d.erreicht;
  const jetzt = !geht ? "" : zeit ? " Gerade ist die richtige Zeit zum Kaufen."
    : " Gerade kostet es so wenig wie sonst zu dieser Zeit, du kannst also auch jetzt kaufen. Getestet ist nur der Kauf zur genannten Zeit.";
  switch (m.art) {
    case "haeuser": return `Nein, die Uhrzeit ist egal. Der Preisunterschied war an ${pct(d.traegt)} der Tage größer als die Gebühr.`;
    case "wochentag": return `Nein. Es reicht ein Besuch an jedem der beiden Tage.${jetzt}`;
    case "uhrzeit": return `Nein, aber es braucht zwei Besuche zu diesen Zeiten. In den vier Stunden ist es egal, wann genau.${jetzt}`;
    case "grenze": return `Nein. In den letzten ${e.von} Tagen war es an ${e.tage} ${e.tage === 1 ? "Tag" : "Tagen"} so billig${e.stunden ? `, meist etwa ${NUM.format(e.stunden)} Stunden am Stück` : ""}.
      ${d.haltenTage ? `Verkauft war es im Test nach etwa ${Math.round(d.haltenTage) <= 1 ? "einem Tag" : `${Math.round(d.haltenTage)} Tagen`}.` : ""}`;
    default: return "";
  }
}
const kaeufe = (n) => (Math.round(n) <= 1 ? "1 Kauf" : `${NUM.format(Math.round(n))} Käufe`);

function musterDetails(x, mitLink) {
  const { m, kauf } = x;
  const d = m.daten, bt = d.backtest, l = d.liquiditaet || {}, lv = d.liquiditaetVerkauf, e = d.erreicht, z = bt.zuletzt || {};
  const umsatz = (u) => `${u.angebote === 1 ? "1 Angebot" : `${NUM.format(u.angebote ?? 0)} Angebote`}${u.wegProTag != null ? `, etwa ${NUM.format(u.wegProTag)} Stück am Tag verkauft oder zurückgezogen` : ""}`;
  // Wann es zuletzt so billig war, das Neueste zuerst.
  const wann = e?.zuletzt?.length ? `<p class="m-wann"><b>Zuletzt so billig:</b></p><ul class="m-wann">${e.zuletzt.slice().reverse()
    .map(([von, bis, tief]) => `<li>${stamp(von)} bis ${stamp(bis)}, ab ${money(tief)}</li>`).join("")}</ul>` : "";
  return `<div class="m-mehr">
    <ol>${ablauf(m).map((t) => `<li>${t}</li>`).join("")}</ol>
    <p><b>Muss ich ständig nachsehen?</b> ${nachsehen(x)}</p>
    ${wann}
    ${m.erklaerung ? `<p><b>Claude meint:</b> ${esc(m.erklaerung)}</p>` : ""}
    ${m.risiko ? `<p><b>Risiko:</b> ${esc(m.risiko)}</p>` : ""}
    ${profil(m)}
    <dl class="kv small">
      <dt>An alten Tagen getestet</dt><dd>${kaeufe(bt.handel)}, ${pct(bt.quote)} mit Gewinn, im Schnitt ${pct(bt.schnittRendite)}</dd>
      ${z.handel >= 0.5 ? `<dt>Letzte 7 Tage</dt><dd>${kaeufe(z.handel)}, im Schnitt ${pct(z.schnittRendite)}</dd>` : ""}
      <dt>Realistische Menge</dt><dd>bis ${NUM.format(d.menge)} Stück am Tag, Einsatz etwa ${money(d.menge * Math.min(kauf ?? d.preise.kaufen, d.preise.kaufenBis))}</dd>
      <dt>${lv ? "Umsatz am Kaufort" : "Umsatz"}</dt><dd>${umsatz(l)}</dd>
      ${lv ? `<dt>Umsatz am Verkaufsort</dt><dd>${umsatz(lv)}</dd>` : ""}
      ${d.kaeufer ? `<dt>Meiste Käufer</dt><dd>${d.kaeufer.vonStunde}–${d.kaeufer.bisStunde} Uhr</dd>` : ""}
      ${d.frueher?.length ? `<dt>Frühere Urteile</dt><dd>${esc(d.frueher.join(", "))}</dd>` : ""}
    </dl>
    ${mitLink ? `<p class="small"><a href="#/item/${m.item}">Preisverlauf ansehen</a></p>` : ""}
  </div>`;
}

// titel: auf der Seite des Gegenstands steht dort die Art des Musters statt seines Namens.
function musterZeile(x, titel = null) {
  const { m, da, kauf, verkauf, geht, gewinn, einkauf } = x, d = m.daten, p = d.preise, r = d.regel, vh = verkaufHaus(m);
  const wann = { wochentag: [WT_KURZ[r.kaufTag], WT_KURZ[r.verkaufTag]], uhrzeit: [`${r.kaufStunde}–${r.kaufBis} Uhr`, `${r.verkaufStunde}–${r.verkaufBis} Uhr`] }[m.art] || ["", ""];
  const ort = (haus, zeit) => `<span class="ort ${esc(haus)}">${esc(HOUSE_NAME[haus] || haus)}</span>${zeit ? ` · ${esc(zeit)}` : ""}`;
  const heute = (preis, gut) => (!da ? "" : `<small>${preis == null ? "gerade keins da" : `jetzt ${money(preis)}${gut ? ' <span class="down">✓</span>' : ""}`}</small>`);
  const badge = m.urteil ? `<span class="badge u-${esc(m.urteil)}">${esc(URTEIL[m.urteil] || m.urteil)}</span>` : '<span class="badge u-schwach">nicht beurteilt</span>';
  return `<details class="m-zeile${geht ? " geht" : ""}${m.urteil === "schwach" ? " schwach" : ""}">
    <summary>
      <span class="m-name"><b class="q${m.quality ?? 1}">${esc(titel ?? (m.name || `Gegenstand ${m.item}`))}</b> ${badge}</span>
      <span class="m-kauf"><small>Kaufen ${ort(d.haus, wann[0])}</small>bis ${money(p.kaufenBis)}${heute(kauf, geht)}</span>
      <span class="m-verkauf"><small>Verkaufen ${ort(vh, wann[1])}</small>${m.art === "grenze" ? `ab ${money(r.verkaufAb)}` : `um ${money(p.verkaufen)}`}${m.art === "haeuser" ? heute(verkauf) : `<small>üblich ${money(p.ueblich)}</small>`}</span>
      <span class="m-gewinn"><small>Bleibt je Stück etwa</small><b>${money(gewinn)}</b><small>${m.art === "grenze" ? "im Schnitt des Tests" : `beim Kauf für ${money(einkauf)}`}</small></span>
    </summary>
    ${musterDetails(x, titel === null)}
  </details>`;
}

// Muster aus Läufen bis 12/2026 (andere Regeln, ohne Kaufgrenze und Verkaufspreis).
function altKarte(m) {
  const d = m.daten, bt = d.backtest;
  return `<div class="card muster house-${esc(d.haus)}">
    <div class="kopf"><h2>${esc(m.titel || `${m.name || `Gegenstand ${m.item}`}: ${ART[m.art] || m.art}`)}</h2>${m.urteil ? `<span class="badge u-${esc(m.urteil)}">${esc(URTEIL[m.urteil] || m.urteil)}</span>` : ""}</div>
    <div class="small">${itemLink(m.item, m.name, m.quality)} · <span class="dim">${esc(ART[m.art] || m.art)}</span></div>
    <p class="regel">${esc(regelText(m))}</p>
    ${profil(m)}
    <dl class="kv small"><dt>Preis (Median)</dt><dd>${money(d.preis)}</dd>
      ${bt ? `<dt>Backtest</dt><dd>${NUM.format(bt.handel)} Käufe, ${NUM.format(bt.gewonnen)} mit Gewinn</dd><dt>Gewinn je Stück</dt><dd>${money(bt.schnittGewinn)}</dd>` : ""}</dl>
    ${m.erklaerung ? `<p>${esc(m.erklaerung)}</p>` : ""}
    ${m.handlung ? `<p><b>Handlung:</b> ${esc(m.handlung)}</p>` : ""}
    ${m.risiko ? `<p class="dim"><b>Risiko:</b> ${esc(m.risiko)}</p>` : ""}
  </div>`;
}

// Nur mit frischen Daten wird „jetzt“ gesagt: Auswertung höchstens 8 Tage alt (auch wöchentliche Läufe), Scan höchstens einen Tag.
const MUSTER_ALT = 8 * 86400, SCAN_ALT = 86400;
const tageAlt = (at) => { const n = Math.floor((Date.now() / 1000 - at) / 86400); return n === 1 ? "einen Tag" : `${NUM.format(n)} Tage`; };
function jetztFrisch(jetzt, laufAt) {
  const von = Math.min(...Object.values(jetzt || {}).map((h) => h.at)), nun = Date.now() / 1000;
  const grund = nun - laufAt > MUSTER_ALT ? `Diese Auswertung ist ${tageAlt(laufAt)} alt.` : isFinite(von) && nun - von > SCAN_ALT ? `Der letzte Scan ist ${tageAlt(von)} alt.` : "";
  return { von, grund, jetzt: grund || !isFinite(von) ? null : jetzt };
}

// ---- Farmen ----
const imTeil = (lage) => (lage === "Mitte" ? "in der Mitte" : `im ${lage}`);
const stufen = (k) => (k.min === k.max ? `Stufe ${k.min}` : `Stufe ${k.min}–${k.max}`);
const farmZone = (p) => esc(p.zone) + (p.grenzt ? ` (an der Grenze zu: ${esc(p.grenzt)})` : "");
const jeStd = (n) => NUM.format(n >= 10 ? Math.round(n) : n);
// Geschätztes Gold ohne Kupfer: ab 10 Gold auf ganze Gold, ab 1 Gold auf 10 Silber.
const grob = (c) => money(c >= 100000 ? Math.round(c / 10000) * 10000 : c >= 10000 ? Math.round(c / 1000) * 1000 : c);

const karte = (x, y) => `${NUM.format(x)},\u00a0${NUM.format(y)}`; // bricht am Zeilenende nicht um
// Eine Dauer in Worten: unter einer Stunde in Minuten.
const dauer = (h) => (h < 0.95 ? `${Math.max(5, Math.round(h * 12) * 5)} Minuten` : Math.round(h * 10) === 10 ? "einer Stunde" : `${NUM.format(Math.round(h * 10) / 10)} Stunden`);
// Wie oft ein seltener Fund kommt, und ob ihn jemand kauft.
const selten = (x) => {
  const stunden = Math.round(1 / x.jeStunde);
  return `(${stunden > 1 ? `etwa einmal in ${NUM.format(stunden)} Stunden` : "etwa jede Stunde einer"}${x.wegProTag != null && x.wegProTag < 10 ? ", wird selten gekauft" : ""})`;
};
// Wie sicher die Droprate an einem Platz ist (platz.geprueft aus src/farm.js). Ältere Läufe und Bergbau haben das Feld nicht.
const DROPRATE = {
  gezaehlt: ["gezählt", "im Spiel selbst gezählt."],
  quelle: ["geprüft", "geprüft. Zwei Zählungen von Spielern stimmen überein."],
  strittig: ["strittig", "strittig. Zwei Zählungen von Spielern widersprechen sich; gerechnet ist die kleinere, es kann also mehr sein."],
  null: ["ungeprüft", "ungeprüft, nur der Wert aus WoW Classic. Auf WoW: Forever kann es deutlich weniger sein: vor dem Farmen an ein paar Gegnern nachzählen."],
};
const droprate = (p) => (p.geprueft === undefined ? null : DROPRATE[p.geprueft] ?? DROPRATE.null);
// Ein Platz: wer oder was dort steht, was in der Stunde zusammenkommt und was nebenbei abfällt.
function farmPlatz(p, name) {
  const was = p.art === "bergbau"
    ? `Bergbau, eine Runde dauert etwa ${NUM.format(p.minuten)} Minuten. In der Stunde etwa ${p.vorkommen.map((v) => `${NUM.format(v.jeStunde)} × ${esc(v.name)}`).join(", ")}. Stationen auf der Karte: ${p.punkte.map(([x, y]) => karte(x, y)).join(" → ")}.`
    : `${p.kreaturen.map((k) => `<a href="https://www.wowhead.com/classic/de/npc=${Number(k.npc)}" target="_blank" rel="noopener">${esc(k.name)}</a> (${stufen(k)}${k.neutral ? ", neutral" : ""})`).join(", ")}.
      Dort stehen etwa ${NUM.format(p.anzahl)}, gerechnet ist mit ${NUM.format(p.kills)} in der Stunde${p.knapp ? " (mehr kommen nicht nach)" : ""}.`;
  return `<b>${farmZone(p)}, ${p.art === "bergbau" ? "vor allem " : ""}${imTeil(p.lage)}${p.x != null ? ` (Karte ${karte(p.x, p.y)})` : ""}:</b> ${was}
    <div class="small dim">${jeStd(p.jeStunde)} ${esc(name)} je Stunde bringen etwa ${grob(p.gold)}${p.dazu.length ? ` und dazu ${p.dazu.map((x) => `${jeStd(x.jeStunde)} ${itemLink(x.item, x.name)}`).join(", ")}` : ""}. Mit Münzen und Händlerware zusammen etwa ${grob(p.gesamt)} je Stunde.${p.stunden < 8 ? ` Nach etwa ${dauer(p.stunden)} ist beisammen, was davon am Tag wohl Käufer findet.` : ""}</div>
    ${droprate(p) ? `<div class="small dim">Droprate von ${esc(name)} hier: ${droprate(p)[1]}</div>` : ""}
    ${p.bedingt?.length ? `<div class="small dim">Nicht mitgerechnet: ${p.bedingt.map((x) => `${jeStd(x.jeStunde)} ${itemLink(x.item, x.name)} je Stunde für etwa ${grob(x.gold)}`).join(", ")}. ${[...new Set(p.bedingt.map((x) => esc(x.hinweis)))].join(" ")}</div>` : ""}
    ${p.glueck?.length ? `<div class="small dim">Mit Glück, nicht mitgerechnet: ${p.glueck.map((x) => `${itemLink(x.item, x.name)} ${selten(x)} für ${money(x.preis)}`).join(" · ")}</div>` : ""}`;
}

// Eine Zeile wie bei den Mustern: Gegenstand, Ort, Verkauf, Gold je Stunde. titel: wie bei musterZeile.
function farmZeile(m, jetzt, titel = null) {
  const d = m.daten, l = d.liquiditaet || {}, haus = jetzt?.[d.haus], heute = haus?.preise?.[m.item]?.[0] ?? null;
  const name = m.name || d.name || `Gegenstand ${m.item}`, best = d.plaetze[d.ort] || d.plaetze[0], andere = d.plaetze.filter((p) => p !== best);
  const badge = m.urteil ? `<span class="badge u-${esc(m.urteil)}">${m.urteil === "rauschen" ? "lohnt nicht" : esc(URTEIL[m.urteil] || m.urteil)}</span>` : '<span class="badge u-schwach">nicht beurteilt</span>';
  const wer = best.art === "bergbau" ? "Bergbau" : best.kreaturen.slice(0, 2).map((k) => esc(k.name)).join(", ") + (best.kreaturen.length > 2 ? " …" : "");
  return `<details class="m-zeile${m.urteil === "schwach" ? " schwach" : ""}">
    <summary>
      <span class="m-name"><b class="q${m.quality ?? 1}">${esc(titel ?? name)}</b> ${badge}</span>
      <span class="m-kauf"><small>Farmen</small>${esc(best.zone)}<small>${wer}</small></span>
      <span class="m-verkauf"><small>Verkaufen <span class="ort ${esc(d.haus)}">${esc(HOUSE_NAME[d.haus] || d.haus)}</span></small>um ${money(d.preis)}${!haus ? "" : `<small>${heute == null ? "gerade keins da" : `jetzt ${money(heute)}`}</small>`}</span>
      <span class="m-gewinn"><small>Je Stunde, alles zusammen</small><b>etwa ${grob(best.gesamt)}</b><small>davon ${jeStd(best.jeStunde)} Stück für ${grob(best.gold)}</small>${droprate(best) && !["gezaehlt", "quelle"].includes(best.geprueft) ? `<small>Droprate ${droprate(best)[0]}</small>` : ""}${l.wegProTag != null ? `<small>${NUM.format(l.wegProTag)} gehen am Tag weg</small>` : ""}</span>
    </summary>
    <div class="m-mehr">
      <div class="m-platz">${farmPlatz(best, name)}</div>
      ${d.hinweis ? `<p><b>Hinweis:</b> ${esc(d.hinweis)}</p>` : ""}
      ${m.erklaerung ? `<p><b>Claude meint:</b> ${esc(m.erklaerung)}</p>` : ""}
      ${m.handlung ? `<p><b>Tipp:</b> ${esc(m.handlung)}</p>` : ""}
      ${m.risiko ? `<p><b>Risiko:</b> ${esc(m.risiko)}</p>` : ""}
      ${andere.length ? `<p class="m-wann"><b>Geht auch hier:</b></p><ul>${andere.map((p) => `<li>${farmPlatz(p, name)}</li>`).join("")}</ul>` : ""}
      <dl class="kv small">
        <dt>Wird es gekauft?</dt><dd>${NUM.format(l.angebote ?? 0)} Angebote${l.wegProTag != null ? `, etwa ${NUM.format(l.wegProTag)} Stück am Tag verkauft oder zurückgezogen` : ", Verkäufe noch unbekannt"}</dd>
        <dt>Davon rechnet die Seite dir zu</dt><dd>bis ${NUM.format(d.absatz)} Stück am Tag${d.haendler ? `, den Rest zum Händlerpreis von ${money(d.haendler)}` : "; ein Händler nimmt es nicht"}</dd>
        <dt>Üblicher Preis in 7 Tagen</dt><dd>${money(d.woche)}</dd>
        ${d.frueher?.length ? `<dt>Frühere Urteile</dt><dd>${esc(d.frueher.join(", "))}</dd>` : ""}
      </dl>
      ${titel === null ? `<p class="small"><a href="#/item/${m.item}">Preisverlauf ansehen</a></p>` : ""}
    </div>
  </details>`;
}

// Die Ansicht „Farmen“ eines Laufs.
function farmAnsicht(info, farmen, jetzt) {
  const f = info.farm, g = f?.stand?.geprueft;
  if (!f) return '<p class="section">Dieser Lauf hat noch nichts zum Farmen gerechnet. Das kommt mit der nächsten Auswertung.</p>';
  const offen = farmen.filter((m) => !m.urteil).length;
  const gut = farmen.filter((m) => m.urteil !== "rauschen"), rauschen = farmen.filter((m) => m.urteil === "rauschen");
  const zeilen = (liste) => `<div class="m-liste">${liste.map((m) => farmZeile(m, jetzt)).join("")}</div>`;
  return `${f.zusammenfassung ? `<div class="card">${esc(f.zusammenfassung)}</div>` : ""}
    ${offen ? `<div class="msg err section"><b>${offen < farmen.length ? `Claude hat ${farmen.length - offen} von ${farmen.length} Vorschlägen beurteilt.` : "Diese Vorschläge hat Claude nicht beurteilt."}</b>
      ${f.grund ? `(${esc(f.grund)}) ` : ""}Ob ein Ort bequem ist, sagt die Rechnung allein nicht.</div>` : ""}
    <div class="section"><h2>Farmen in der offenen Welt</h2>
      <p class="dim small m-text">Was sich leicht sammeln lässt und auch gekauft wird, gerechnet für: ${esc(f.charakter)}, ${f.bergbau ? `Bergbau ${NUM.format(f.bergbau)}` : "ohne Bergbau"}. Zeile antippen für Ort, Gegner und Beute.</p>
      ${gut.length ? zeilen(gut) : f.status === "fehler" ? `<p>Die Rechnung ist diesmal gescheitert (${esc(f.grund)}). Der nächste Lauf versucht es neu.</p>` : "<p>Gerade lohnt sich nichts, das sich auch gut verkauft.</p>"}</div>
    ${rauschen.length ? `<details class="section"><summary class="dim">${rauschen.length} ${rauschen.length === 1 ? "lohnt" : "lohnen"} sich nicht</summary>${zeilen(rauschen)}</details>` : ""}
    <details class="section card"><summary>Wie das gerechnet ist</summary>
      <p class="small"><b>Orte und Beute</b> sind Werte aus WoW Classic. WoW: Forever kann davon abweichen, und die neuen Gebiete fehlen. Geprüft sind nur Orte außerhalb von Instanzen, ohne Elitegegner und mit mindestens vier Gegnern; Kräuter und Leder sind nicht dabei.</p>
      <p class="small"><b>Dropraten</b> sind die unsicherste Zahl der Rechnung: Ein Wert aus Classic war auf WoW: Forever nachgezählt sechzehnmal zu hoch. ${g ? `Nachgeprüft sind ${NUM.format(g.paare)} Paare aus Gegner und Gegenstand (Stand ${esc(String(g.am).split("-").reverse().join("."))}): ${NUM.format(g.gezaehlt ?? 0)} im Spiel selbst gezählt, ${NUM.format(g.paare - (g.gezaehlt ?? 0) - (g.strittig ?? 0))} von zwei Zählungen bei Wowhead gedeckt (WoW: Forever und Classic seit 2023), ${NUM.format(g.strittig ?? 0)} strittig, weil die beiden sich widersprechen. Gerechnet ist immer die kleinere der beiden, auf je besiegtem Gegner umgerechnet. Bei jedem Platz mit Gegnern steht, wie sicher die Droprate seines Gegenstands ist; für die Beute nebenher gilt das nicht. ` : ""}Eine eigene Zählung geht vor allem anderen (<code>farmdaten/korrekturen.json</code>).</p>
      <p class="small"><b>Bergbau</b> ${f.bergbau ? `ist mit Fertigkeit ${NUM.format(f.bergbau)} gerechnet und damit, dass die Vorkommen nach fünf Minuten wieder da sind. Das ist unsicher und eher zu günstig: Andere bauen mit ab.` : "ist ausgeschaltet."} In den Daten fehlen Vorkommen: ganz im Ödland, in den Östlichen Pestländern und in Silithus, fast ganz in Un'Goro, der Brennenden Steppe, den Westlichen Pestländern, den Verwüsteten Landen und den Sümpfen des Elends. Fertigkeit, Stufe und Beschreibung lassen sich auf dem Server ändern (<code>MUSTER_FARM_BERGBAU</code>, 0 = kein Bergbau).</p>
      <p class="small"><b>Gold je Stunde</b> ist eine Schätzung für jemanden, der einen Gegner nach dem anderen besiegt. Mit Flächenschaden geht es schneller, solange genug nachkommen; mit anderen Spielern am selben Ort langsamer. Zum Auktionspreis zählt nur, was im Schnitt auch gekauft wird, alles andere zum Händlerpreis. Die Gebühr ist abgezogen.</p>
      <p class="small dim">${NUM.format(f.gegenstaende ?? 0)} verkäufliche Gegenstände an ${NUM.format(f.plaetze ?? 0)} Orten verglichen. Fundorte: CMaNGOS classic-db (GPL-3.0) über conUI${f.stand?.conui ? `, Stand ${esc(f.stand.conui)}` : ""}.</p>
    </details>`;
}

async function pageMuster() {
  setNav("muster");
  const data = await api(`/api/muster${musterState.lauf ? `?lauf=${musterState.lauf}` : ""}`);
  if (!data.lauf) {
    message(`<h1>Muster</h1><p>Noch keine Auswertung. Sie läuft alle 2 Tage auf dem Server (<code>wow-auktionen-muster.timer</code>,
      siehe docs/eigener-server.md) und braucht dafür ein paar Tage stündliche Scans.</p>`);
    return;
  }
  const lauf = data.lauf, i = lauf.info || {}, farmen = data.muster.filter((m) => m.art === "farm"), farmSicht = /^#\/muster\/farmen/.test(location.hash);
  data.muster = data.muster.filter((m) => m.art !== "farm");
  const alt = data.muster.some((m) => !m.daten.preise);
  const beurteilt = data.laeufe.find((l) => l.status === "ok" && l.id < lauf.id);
  const zumLauf = (l, text) => `<button type="button" class="link" data-lauf="${l.id}">${text}</button>`;
  // Ohne Urteil: sagen, was das heißt, statt nur einen Fehler zu nennen. Auch wenn nur ein Teil fehlt (ein zweiter Versuch
  // schickt die bessere Hälfte).
  const offen = data.muster.filter((m) => !m.urteil).length, warnung = "Bei Mustern ohne Urteil können Zufallstreffer dabei sein.";
  const hinweis = !offen || farmSicht ? "" : offen < data.muster.length
    ? `<div class="msg err section"><b>Claude hat ${data.muster.length - offen} von ${data.muster.length} Mustern beurteilt.</b> Die übrigen stehen mit „nicht beurteilt“ da. ${warnung}</div>`
    : `<div class="msg err section"><b>Diesen Lauf hat Claude nicht beurteilt</b>${i.grund ? ` (${esc(i.grund)})` : lauf.status === "ohne-claude" ? " (ohne Claude gestartet)" : ""}. ${warnung}
        ${beurteilt ? zumLauf(beurteilt, `Letzter beurteilter Lauf: ${stamp(beurteilt.at)}`) : ""}</div>`;
  const neuester = data.laeufe[0] && data.laeufe[0].id !== lauf.id ? `<p class="small">Du siehst einen früheren Lauf. ${zumLauf(data.laeufe[0], "Zum neuesten")}</p>` : "";
  const trend = (i.trend || []).map((t) => `${esc(HOUSE_NAME[t.haus] || t.haus)} ${change(1 + t.woche, 1)}`).join(", ");
  const f = jetztFrisch(data.jetzt, lauf.at), scanStunden = Math.round((Date.now() / 1000 - f.von) / 3600);

  let liste;
  if (farmSicht) {
    liste = farmAnsicht(i, farmen, f.jetzt);
  } else if (!data.muster.length) {
    liste = '<p class="section">In diesem Lauf fand sich kein Muster, das sich lohnt.</p>';
  } else if (alt) {
    const zufall = data.muster.filter((m) => m.urteil === "rauschen").length;
    liste = `<p class="dim">Dieser Lauf ist noch nach den alten Regeln gerechnet (bis Dezember 2026), ohne Kaufgrenze und Verkaufspreis.</p>
      <div class="grid section">${data.muster.filter((m) => m.urteil !== "rauschen").map(altKarte).join("")}</div>
      ${zufall ? `<p class="dim small">${zufall} als Zufall aussortiert.</p>` : ""}
      ${lauf.pruefen.length ? `<div class="section"><h3>Weitere Prüfungen</h3><ul>${lauf.pruefen.map((t) => `<li>${esc(t)}</li>`).join("")}</ul></div>` : ""}`;
  } else {
    const alle = data.muster.map((m) => mitPreisen(m, f.jetzt));
    const gut = alle.filter((x) => x.m.urteil !== "rauschen"), rauschen = alle.filter((x) => x.m.urteil === "rauschen");
    const jetzt = gut.filter((x) => x.geht);
    const gruppen = GRUPPEN.map(([art, titel, text]) => {
      const zeilen = gut.filter((x) => !x.geht && x.m.art === art);
      const spaeter = art === "wochentag" && i.wochentagAb
        ? `<p class="dim small">Wochentage lassen sich erst ab ${i.wochentagAb} Tagen Daten beurteilen, bisher sind es ${NUM.format(i.tage)}.</p>` : "";
      if (!zeilen.length && !spaeter) return "";
      return `<div class="section"><h2>${titel}</h2><p class="dim small m-text">${text}</p>${spaeter}${zeilen.length ? `<div class="m-liste">${zeilen.map((x) => musterZeile(x)).join("")}</div>` : ""}</div>`;
    }).join("");
    const jetztTeil = f.jetzt ? `<div class="section" id="jetzt"><h2>Jetzt möglich <span class="dim">(${jetzt.length})</span></h2>
        <p class="dim small m-text">${jetzt.length ? "Diese Preise sind gerade niedrig genug." : "Gerade ist nichts billig genug."}
          Preise von ${stamp(f.von)}, stündlich neu.${scanStunden > 3 ? ` <b>Dieser Scan ist ${scanStunden} Stunden alt, die Preise können sich geändert haben.</b>` : ""} Zeile antippen für den Ablauf.</p>
        ${jetzt.length ? `<div class="m-liste">${jetzt.map((x) => musterZeile(x)).join("")}</div>` : ""}</div>`
      : `<p class="section">${f.grund} Ob sich etwas gerade lohnt, lässt sich damit nicht sagen.</p>`;
    liste = `${jetztTeil}
      ${gruppen ? `<h2 class="section m-trenner">${f.jetzt ? "Merkliste für später" : "Merkliste"}</h2>${gruppen}` : ""}
      ${rauschen.length ? `<details class="section"><summary class="dim">${rauschen.length} als Zufall aussortiert</summary><div class="m-liste">${rauschen.map((x) => musterZeile(x)).join("")}</div></details>` : ""}`;
  }
  const kosten = lauf.modell
    ? `${esc(lauf.modell)}: ${i.kostenGeschaetzt ? "höchstens " : ""}${lauf.kosten.toFixed(3).replace(".", ",")} $ für diesen Lauf, ${data.monat.toFixed(2).replace(".", ",")} $ in 30 Tagen${i.monatMax ? ` (Grenze ${i.monatMax} $)` : ""}`
    : "ohne Claude";
  view.innerHTML = `<div class="row"><h1>Muster</h1><span class="spacer"></span><span class="dim small">Auswertung vom ${stamp(lauf.at)}</span></div>
    <nav class="seg m-sicht" aria-label="Ansicht"><a href="#/muster"${farmSicht ? "" : ' class="on" aria-current="page"'}>Handeln</a><a href="#/muster/farmen"${farmSicht ? ' class="on" aria-current="page"' : ""}>Farmen</a></nav>
    ${farmSicht ? "" : lauf.zusammenfassung ? `<div class="card">${esc(lauf.zusammenfassung)}${trend ? `<div class="small dim" style="margin-top:.5rem">Markt in einer Woche: ${trend}</div>` : ""}</div>`
      : trend ? `<p class="small dim">Markt in einer Woche: ${trend}</p>` : ""}
    ${neuester}
    ${hinweis}
    ${liste}
    <details class="section card"><summary>Über diese Auswertung</summary>
      ${farmSicht ? "" : `<p class="small">Alle Angaben sind Hinweise aus der Vergangenheit, gekauft wird nichts. Getestet wird jede Regel nur mit Daten, die am jeweiligen Tag schon bekannt waren,
        und nach Abzug der Gebühr (5 % im Fraktionshaus, 15 % im neutralen). Nicht enthalten sind die Einstellgebühr und die Frage, ob sich das Stück zum genannten Preis wirklich verkauft.
        Wie viele Stück es zum gezeigten Preis gibt, wissen die Scans nicht: Sieh vor dem Kauf nach, wie viele unter der Kaufgrenze liegen.</p>`}
      <p class="small dim">Scans ${stamp(lauf.von)} bis ${stamp(lauf.bis)} (${NUM.format(i.tage ?? 0)} Tage, ${NUM.format(lauf.scans)} Scans, ${NUM.format(i.gegenstaende ?? 0)} Gegenstände) ·
        ${NUM.format(i.gefunden ?? 0)} Kandidaten, ${NUM.format(i.nachFilter ?? 0)} nach Filtern · ${kosten}</p>
      ${i.marktTage?.length ? `<p class="small dim">Tage, an denen fast alles anders kostete: ${i.marktTage.map((t) => `${esc(t.datum)} ${esc(HOUSE_NAME[t.haus] || t.haus)} ${change(1 + t.abweichung, 1)}`).join(", ")}</p>` : ""}
      <label class="small dim">Früherer Lauf <select id="lauf">${data.laeufe.map((l) => `<option value="${l.id}" ${l.id === lauf.id ? "selected" : ""}>${stamp(l.at)} · ${esc(STATUS[l.status] || l.status)} · ${l.muster}</option>`).join("")}</select></label>
    </details>`;
  const zeige = (id) => { musterState.lauf = Number(id); pageMuster().catch(() => {}); };
  $("#lauf").addEventListener("change", (ev) => zeige(ev.target.value));
  for (const b of view.querySelectorAll("[data-lauf]")) b.addEventListener("click", () => zeige(b.dataset.lauf));
}

// Auf der Seite eines Gegenstands: seine Muster aus dem neuesten Lauf (still, wenn es keine gibt).
async function itemMuster(id, box) {
  try {
    const { muster: alle, jetzt } = await api(`/api/muster?item=${id}`);
    if (!alle.length) return;
    const farmen = alle.filter((m) => m.art === "farm"), muster = alle.filter((m) => m.art !== "farm");
    const neu = muster.filter((m) => m.daten.preise), alt = muster.filter((m) => !m.daten.preise);
    box.innerHTML = `<h2>Muster <span class="dim small">(${stamp(alle[0].at)}, <a href="#/muster${muster.length ? "" : "/farmen"}">alle</a>)</span></h2>
      ${farmen.length ? `<div class="m-liste">${farmen.map((m) => farmZeile(m, jetztFrisch(jetzt, m.at).jetzt, ART.farm)).join("")}</div>` : ""}
      ${neu.length ? `<div class="m-liste">${neu.map((m) => musterZeile(mitPreisen(m, jetztFrisch(jetzt, m.at).jetzt), ART[m.art] || m.art)).join("")}</div>` : ""}
      ${alt.length ? `<ul>${alt.map((m) => `<li>${esc(regelText(m))}${m.urteil ? ` · <span class="badge u-${esc(m.urteil)}">${esc(URTEIL[m.urteil] || m.urteil)}</span>` : ""}
        ${m.handlung ? `<div class="small dim">${esc(m.handlung)}</div>` : ""}</li>`).join("")}</ul>` : ""}`;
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

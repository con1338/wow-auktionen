#!/usr/bin/env node
// Der Server der Auktionshaus-Seite (z. B. in einem LXC auf Proxmox, davor ein Cloudflare Tunnel): node:http liefert
// public/ mit den Headern aus public/_headers aus, /api/* beantwortet src/worker.js mit SQLite (node:sqlite,
// server/d1.mjs). Keine Abhängigkeiten, Node 22.13+.
//
// Umgebung (siehe docs/eigener-server.md):
//   AH_TOKEN, LESE_TOKENS          voller Zugang und Lesezugänge (siehe src/worker.js)
//   HOST, PORT                     Standard 127.0.0.1 und 8787 (davor z. B. ein Cloudflare Tunnel)
//   DB_PATH                        Standard /var/lib/wow-auktionen/auktionen.db
//   KEEP_SCAN_DAYS, KEEP_DAILY_DAYS  Standard 183 und 183
//   TRUST_PROXY=1                  X-Forwarded-Proto: https gilt (Secure-Cookie); nur hinter einem Proxy setzen
//   MAX_BODY_MB                    größte Anfrage, Standard 8 (src/worker.js selbst nimmt Scans bis 5 MB)
//   PLANER_DIR                     der gebaute Leistenplaner für /planer/, Standard /var/lib/wow-planer/aktuell
//                                  (scripts/planer-update.mjs baut ihn); nur mit Anmeldung, wie die Daten unter /api/

import { createServer } from "node:http";
import { Readable } from "node:stream";
import { readFileSync, statSync, realpathSync, createReadStream, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve, extname, dirname, basename, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import worker, { access } from "../src/worker.js";
import { D1 } from "./d1.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOGIN_MAX_BODY = 16 * 1024;

// Der Leistenplaner (Repo con1338/World-of-Warcraft) unter /planer/. Jede seiner Seiten bekommt oben diese Leiste zurück
// zum Auktionshaus. Beim Drucken (Spickzettel) fehlt sie. Eigene id und Stile, damit sie sich nicht mit dem Planer mischt.
export const PLANER = "/planer";
export const PLANER_LEISTE = '<style>#wowah-leiste{display:flex;gap:1.25rem;align-items:center;margin:0;padding:.4rem 1rem;' +
  'background:#121417;border-bottom:1px solid #2f343b;font:600 14px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}' +
  '#wowah-leiste a{color:#e8b64c;text-decoration:none}#wowah-leiste a:hover{text-decoration:underline}' +
  '@media print{#wowah-leiste{display:none}}</style>' +
  '<nav id="wowah-leiste" aria-label="wowah"><a href="/">← Auktionshaus</a><a href="/planer/">Planer</a></nav>' +
  // Der Planer ist da: Die Sperre gegen endloses Neuladen nach der Anmeldung (public/app.js) gilt nicht mehr, und ?neu=…
  // vom Aufruf nach der Anmeldung verschwindet aus der Adresse (der Planer selbst nutzt nur den #-Teil).
  '<script>try{sessionStorage.removeItem("ah-planer-neu")}catch(e){}' +
  'if(/[?&]neu=/.test(location.search))history.replaceState(null,"",location.pathname+location.hash)</script>';
// Die Leiste direkt nach dem öffnenden <body>; eine Seite ohne <body> bleibt, wie sie ist.
export const mitLeiste = (html) => html.replace(/<body\b[^>]*>/i, (tag) => tag + PLANER_LEISTE);
// Teil des ETags jeder Planer-Seite: Ändert sich die Leiste, laden Browser die Seiten neu.
const LEISTE_TAG = createHash("sha1").update(PLANER_LEISTE).digest("hex").slice(0, 8);

const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json",
};

// public/_headers: eine Zeile mit dem Pfad (/* oder genau), darunter eingerückt "Name: Wert".
export function parseHeaders(text) {
  const rules = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      current = { pattern: line.trim(), headers: [] };
      rules.push(current);
    } else if (current) {
      const colon = line.indexOf(":");
      if (colon > 0) current.headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    }
  }
  return rules;
}

function headersFor(rules, path) {
  const out = {};
  for (const { pattern, headers } of rules) {
    const hit = pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern;
    if (hit) for (const [k, v] of headers) out[k] = v;
  }
  return out;
}

export function settings(env = process.env) {
  const num = (v, fallback) => (/^\d+$/.test(v ?? "") ? Number(v) : fallback);
  return {
    host: env.HOST || "127.0.0.1",
    port: num(env.PORT, 8787),
    dbPath: env.DB_PATH || "/var/lib/wow-auktionen/auktionen.db",
    trustProxy: env.TRUST_PROXY === "1",
    maxBody: num(env.MAX_BODY_MB, 8) * 1024 * 1024,
    planerDir: env.PLANER_DIR || "/var/lib/wow-planer/aktuell",
    // Was src/worker.js aus env liest (Standards dort: 183 und 183 Tage).
    workerEnv: {
      AH_TOKEN: env.AH_TOKEN,
      LESE_TOKENS: env.LESE_TOKENS,
      KEEP_SCAN_DAYS: env.KEEP_SCAN_DAYS,
      KEEP_DAILY_DAYS: env.KEEP_DAILY_DAYS,
    },
  };
}

// Baut den Server. db ist die Datenbank-Schicht (server/d1.mjs) oder ihr Pfad; publicDir der Ordner der Seiten;
// planerDir der gebaute Planer für /planer/ (ohne: /planer/ antwortet mit 503).
export function buildServer({ db, publicDir = join(ROOT, "public"), planerDir = null, workerEnv = {}, trustProxy = false, maxBody = 8 * 1024 * 1024 }) {
  const d1 = typeof db === "string" ? new D1(db) : db;
  const env = { ...workerEnv, DB: d1 };
  const pub = resolve(publicDir);
  const planer = planerDir ? resolve(planerDir) : null;
  let rules = [];
  try { rules = parseHeaders(readFileSync(join(pub, "_headers"), "utf8")); } catch { /* ohne _headers */ }

  function send(res, status, headers, body) {
    res.writeHead(status, headers);
    res.end(body);
  }

  // Eine Datei aus public/, sonst (wie not_found_handling: single-page-application) index.html.
  function serveStatic(req, res, path) {
    const base = headersFor(rules, path);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { ...base, Allow: "GET, HEAD" }, "");
    let file = null;
    try {
      const wanted = resolve(pub, "." + decodeURIComponent(path));
      if ((wanted === pub || wanted.startsWith(pub + sep)) && !wanted.endsWith(sep + "_headers")) {
        const target = statSync(wanted).isDirectory() ? join(wanted, "index.html") : wanted;
        if (statSync(target).isFile()) file = target;
      }
    } catch { /* gibt es nicht oder kaputter Pfad */ }
    if (!file) file = join(pub, "index.html");
    let st;
    try { st = statSync(file); } catch { return send(res, 404, base, "Nicht gefunden"); }
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = { ...base, "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Cache-Control": "no-cache", ETag: etag };
    if (req.headers["if-none-match"] === etag) return send(res, 304, headers, "");
    if (req.method === "HEAD") return send(res, 200, { ...headers, "Content-Length": st.size }, undefined);
    // Status und Kopf erst, wenn die Datei wirklich Daten liefert: Scheitert schon das Öffnen oder das erste Lesen
    // (keine Rechte, Datei mitten im git pull verschwunden), gibt es 500; scheitert es später, bricht die Antwort ab.
    // In keinem Fall endet der Server.
    const stream = createReadStream(file);
    const begin = () => { if (!res.headersSent) res.writeHead(200, { ...headers, "Content-Length": st.size }); };
    stream.on("data", (chunk) => {
      begin();
      if (!res.write(chunk)) {
        stream.pause();
        res.once("drain", () => stream.resume());
      }
    });
    stream.on("end", () => { begin(); res.end(); });
    stream.on("error", (err) => {
      console.error(`Datei ${file}: ${err.message}`);
      if (!res.headersSent) send(res, 500, base, "Fehler beim Lesen");
      else res.destroy();
    });
    res.on("close", () => stream.destroy());
  }

  // Die Kopfzeilen der Anfrage als Headers, für src/worker.js (die API und die Zugangsprüfung des Planers).
  function headersOf(req) {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    return headers;
  }

  // Die Datei des Planers zu einem Pfad unter /planer/, oder null. /planer/ ist index.html, eine Seite geht auch ohne
  // .html (/planer/Paladin/leistenplaner, wie früher bei Cloudflare). root ist die Version, auf die „aktuell“ zu Beginn
  // der Anfrage zeigt. Nichts außerhalb davon (auch nicht über einen Verweis im Build), keine versteckten Dateien, kein
  // _headers.
  function planerFile(path, root) {
    let rel;
    try { rel = decodeURIComponent(path.slice(PLANER.length)); } catch { return null; }
    if (rel.includes("\0")) return null;
    const wanted = resolve(root, "." + rel);
    const inside = (p) => p === root || p.startsWith(root + sep);
    if (!inside(wanted)) return null;
    if (wanted.slice(root.length).split(sep).some((part) => part.startsWith("."))) return null;
    for (const file of [wanted, join(wanted, "index.html"), wanted + ".html"]) {
      if (basename(file) === "_headers") continue;
      try {
        const real = realpathSync(file);
        if (inside(real) && statSync(real).isFile()) return real;
      } catch { /* gibt es nicht */ }
    }
    return null;
  }

  // /planer/: nur mit Anmeldung (voll oder Lesezugang), sonst die Seite des Auktionshauses mit 401. Sie zeigt das
  // Anmeldefeld und lädt danach neu (public/app.js); der #-Teil der Adresse (#heal/spick) bleibt dabei erhalten.
  // Antworten mit privaten Daten: private, kein gemeinsamer Cache (auch nicht bei Cloudflare vor dem Tunnel).
  async function servePlaner(req, res, path) {
    const base = headersFor(rules, path);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { ...base, Allow: "GET, HEAD" }, "");
    const body = (data) => (req.method === "HEAD" ? undefined : data);
    const html = { ...base, "Content-Type": TYPES[".html"], "Cache-Control": "no-store" };
    if (!(await access(new Request("http://localhost/planer/", { headers: headersOf(req) }), env))) {
      const login = await readFile(join(pub, "index.html"));
      return send(res, 401, { ...html, "Content-Length": login.length }, body(login));
    }
    // Einmal je Anfrage dem Verweis „aktuell“ folgen: Schaltet das Update währenddessen um, bleibt diese Anfrage bei
    // ihrer Version (die vorige löscht es erst beim übernächsten Umschalten).
    let root = null;
    try { if (planer !== null) { root = realpathSync(planer); if (!statSync(root).isDirectory()) root = null; } } catch { /* noch nicht gebaut */ }
    if (!root) {
      const text = "Der Planer ist auf diesem Server noch nicht gebaut (siehe docs/eigener-server.md, B8).";
      return send(res, 503, { ...base, "Content-Type": TYPES[".txt"], "Cache-Control": "no-store" }, body(text));
    }
    const notFound = () => {
      const page = Buffer.from(mitLeiste('<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Nicht gefunden</title>' +
        '<meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#121417;color:#e6e3dc">' +
        '<p style="padding:1rem;font:15px system-ui,sans-serif">Diese Seite gibt es im Planer nicht. <a style="color:#e8b64c" href="/planer/">Zum Planer</a></p></body></html>'));
      send(res, 404, { ...html, "Content-Length": page.length }, body(page));
    };
    const file = planerFile(path, root);
    if (!file) return notFound();
    let st, data;
    try {
      st = statSync(file);
      data = await readFile(file);
    } catch {
      return notFound();
    }
    const isHtml = extname(file) === ".html";
    const etag = `"p${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}${isHtml ? "-" + LEISTE_TAG : ""}"`;
    const headers = { ...base, "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Cache-Control": "private, no-cache", ETag: etag };
    if (req.headers["if-none-match"] === etag) return send(res, 304, headers, "");
    if (isHtml) data = Buffer.from(mitLeiste(data.toString("utf8")));
    send(res, 200, { ...headers, "Content-Length": data.length }, body(data));
  }

  // Kleine Grenze für die Anmeldung (ein Token), die große nur für Uploads.
  const limitFor = (path) => (path === "/api/login" ? Math.min(LOGIN_MAX_BODY, maxBody) : maxBody);
  // 413 ohne Stacktrace: eine Zeile im Journal genügt.
  const tooBig = (req, res, base, path, limit) => {
    console.warn(`413: ${req.method} ${path} größer als ${limit} Bytes`);
    send(res, 413, { ...base, "Content-Type": "application/json; charset=utf-8", Connection: "close" }, JSON.stringify({ error: "Anfrage zu groß" }));
  };

  async function serveApi(req, res, path) {
    const base = headersFor(rules, path);
    const limit = limitFor(path);
    let body, size = 0, over = false, ended = false;
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (Number(req.headers["content-length"] || 0) > limit) {
        tooBig(req, res, base, path, limit);
        req.destroy();
        return;
      }
      // Den Körper als Strom an den Worker geben, nicht vorab sammeln: Der Worker prüft erst den Token und liest
      // ihn nur, wenn er ihn braucht. Ohne Token bleibt so nichts im Speicher; zu groß bricht der Strom ab.
      body = Readable.toWeb(req).pipeThrough(new TransformStream({
        transform(chunk, ctl) {
          size += chunk.byteLength;
          if (size > limit) {
            // Mit Fehler abbrechen, nicht einfach beenden: Sonst hielte der Worker einen abgeschnittenen Körper,
            // der zufällig gültiges JSON ist, für vollständig und schriebe ihn. So wirft request.text()/json()
            // im Worker, und nichts wird geschrieben. Die Antwort ersetzt der Server unten durch 413; der Fehler
            // trägt keinen Stacktrace, damit das Journal nur eine Zeile bekommt.
            over = true;
            const err = new Error(`Anfrage größer als ${limit} Bytes`);
            err.stack = err.message;
            ctl.error(err);
            return;
          }
          ctl.enqueue(chunk);
        },
        flush() { ended = true; },
      }));
    }
    // https nur, wenn der Proxy davor es sagt und wir ihm trauen. Daran hängt das Secure-Cookie.
    const proto = trustProxy && String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https" ? "https" : "http";
    const host = /^[A-Za-z0-9.\-:[\]]{1,255}$/.test(req.headers.host || "") ? req.headers.host : "localhost";
    const request = new Request(`${proto}://${host}${req.url}`, { method: req.method, headers: headersOf(req), body, duplex: body ? "half" : undefined });
    const response = await worker.fetch(request, env);
    if (over) {
      tooBig(req, res, base, path, limit);
      req.destroy();
      return;
    }
    const out = { ...base };
    for (const [k, v] of response.headers) if (k !== "set-cookie") out[k] = v;
    const cookies = response.headers.getSetCookie();
    if (cookies.length) out["Set-Cookie"] = cookies;
    const data = Buffer.from(await response.arrayBuffer());
    // Hat der Worker den Körper nicht gelesen (z. B. 401 ohne Token), die Verbindung schließen statt den Rest zu lesen.
    const unread = body && !ended;
    if (unread) out.Connection = "close";
    res.writeHead(response.status, { ...out, "Content-Length": data.length });
    res.end(req.method === "HEAD" ? undefined : data);
    if (unread) res.on("finish", () => req.destroy());
  }

  const server = createServer(async (req, res) => {
    let path;
    try {
      path = new URL(req.url, "http://x").pathname;
    } catch {
      return send(res, 400, {}, "Kaputte Adresse");
    }
    try {
      if (path.startsWith("/api/")) await serveApi(req, res, path);
      else if (path === PLANER) send(res, 301, { Location: PLANER + "/" + new URL(req.url, "http://x").search }, "");
      else if (path.startsWith(PLANER + "/")) await servePlaner(req, res, path);
      else serveStatic(req, res, path);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) send(res, 500, { "Content-Type": "text/plain; charset=utf-8" }, "Fehler im Server");
      else res.destroy();
    }
  });
  // Zeitlimits: wer Kopf oder Körper nicht zügig schickt, fliegt raus.
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;
  server.on("close", () => { if (typeof db === "string") d1.close(); });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const s = settings();
  if (!s.workerEnv.AH_TOKEN || s.workerEnv.AH_TOKEN.length < 20) console.warn("AH_TOKEN fehlt oder ist kürzer als 20 Zeichen: die API antwortet mit 503.");
  mkdirSync(dirname(s.dbPath), { recursive: true });
  const server = buildServer({ db: s.dbPath, planerDir: s.planerDir, workerEnv: s.workerEnv, trustProxy: s.trustProxy, maxBody: s.maxBody });
  server.listen(s.port, s.host, () => console.log(`wow-auktionen: http://${s.host}:${s.port} (Datenbank ${s.dbPath})`));
  const stop = () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

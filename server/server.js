const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const admin = require("firebase-admin");
const cfg = require("./lib-config");
const { cleanText } = require("./llm");
const createStore = require("./store");

const MAX_TEXT_CHARS = 500_000;          // keeps us under Firestore's 1 MiB doc limit
const MAX_WS_PAYLOAD = 2 * 1024 * 1024;
const VIEWER_DIR = path.resolve(__dirname, "../viewer");

// ── Firebase init ─────────────────────────────────────────────────
admin.initializeApp({
  credential: cfg.serviceAccount
    ? admin.credential.cert(cfg.serviceAccount)
    : admin.credential.applicationDefault(),
});
const store = createStore({ db: admin.firestore(), supabaseUrl: cfg.SUPABASE_URL, supabaseKey: cfg.SUPABASE_SECRET_KEY });

// ── Helpers ───────────────────────────────────────────────────────
function getDomain(url) {
  try {
    const h = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
    return /^[a-z0-9.\-]+$/.test(h) ? h : "unknown"; // strict charset: safe to embed in the viewer
  } catch { return "unknown"; }
}

function isHttpUrl(url) {
  try { const p = new URL(url).protocol; return p === "http:" || p === "https:"; }
  catch { return false; }
}

async function addSnapshot(text, url) {
  const snap = {
    url,
    domain: getDomain(url),
    text,
    preview: text.slice(0, 150),
    timestamp: Date.now(),
  };
  const { id, failed } = await store.add(snap);
  return { id, failed, ...snap };
}

async function getHistory() {
  const grouped = {};
  for (const { id, url, domain, timestamp, preview } of await store.list()) {
    (grouped[domain || getDomain(url)] ||= []).push({ id, url, timestamp, preview: preview || "" });
  }
  return grouped;
}

// ── Text processing ─────────────────────────────────────────────────
// Light formatting only: never drops a non-empty line.
function processText(raw) {
  const out = [];
  const lines = raw.split("\n").map(l => l.trim()).filter(Boolean);

  for (const line of lines) {
    if (/^(q(uestion)?\s*\d+|\d+[.)]\s)/i.test(line)) out.push("", line);
    else if (/^[a-e][.)](\s|$)/i.test(line)) out.push("  " + line);
    else out.push(line);
  }
  return out.join("\n").trim();
}

// ── Admin auth + brute-force limiter ──────────────────────────────
const failedAttempts = new Map(); // ip -> { count, resetAt }
const MAX_FAILS = 10, FAIL_WINDOW_MS = 15 * 60 * 1000;

function clientIp(req) {
  if (cfg.TRUST_PROXY) {
    const xf = req.headers["x-forwarded-for"];
    if (xf) return String(xf).split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}

function isLocked(ip) {
  const e = failedAttempts.get(ip);
  if (!e) return false;
  if (Date.now() > e.resetAt) { failedAttempts.delete(ip); return false; }
  return e.count >= MAX_FAILS;
}
function recordFail(ip) {
  const e = failedAttempts.get(ip);
  if (!e || Date.now() > e.resetAt) failedAttempts.set(ip, { count: 1, resetAt: Date.now() + FAIL_WINDOW_MS });
  else e.count++;
}

// Returns true if admin; otherwise writes the error response and returns false.
function requireAdmin(req, res) {
  const ip = clientIp(req);
  if (isLocked(ip)) { res.writeHead(429); res.end("Too many attempts"); return false; }
  if (!cfg.safeEqual(req.headers["x-codename"], cfg.ADMIN_CODENAME)) {
    recordFail(ip);
    res.writeHead(403); res.end("Forbidden");
    return false;
  }
  return true;
}

function readBody(req, limit = 100_000) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", d => { body += d; if (body.length > limit) { reject(new Error("too large")); req.destroy(); } });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

const json = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// ── HTTP server ──────────────────────────────────────────────────────
let viewerCount = 0;
const viewers = new Set();
let senderCount = 0;
let lastSnap = null;

const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "application/javascript" };

const server = http.createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  // No CORS headers: the viewer is served from this same origin.

  const u = new URL(req.url, "http://localhost");

  try {
    if (req.method === "GET" && u.pathname === "/healthz") { res.writeHead(200); res.end("ok"); return; }

    if (req.method === "GET" && u.pathname === "/status") return json(res, 200, { source: store.source });

    if (req.method === "GET" && u.pathname === "/history") {
      try { return json(res, 200, await getHistory()); }
      catch (e) {
        console.error("History error:", e.message);
        res.writeHead(502); res.end(`${store.sourceName} read failed: ${e.message}`); return;
      }
    }

    if (req.method === "GET" && u.pathname === "/admin/usage") {
      if (!requireAdmin(req, res)) return;
      return json(res, 200, await store.usage());
    }

    if (req.method === "POST" && u.pathname === "/admin/source") {
      if (!requireAdmin(req, res)) return;
      if (!store.setSource(u.searchParams.get("db"))) { res.writeHead(400); res.end("Unknown database"); return; }
      sendViewers({ type: "source", source: store.source });
      return json(res, 200, { source: store.source });
    }

    if (req.method === "GET" && u.pathname === "/admin/verify") {
      if (!requireAdmin(req, res)) return;
      res.writeHead(204); res.end(); return;
    }

    const parts = u.pathname.split("/");

    if (req.method === "GET" && parts[1] === "snapshot" && parts[2]) {
      if (!ID_RE.test(parts[2])) { res.writeHead(400); res.end("Bad id"); return; }
      const snap = await store.get(parts[2]);
      if (!snap) { res.writeHead(404); res.end("Not found"); return; }
      return json(res, 200, snap);
    }

    // Admin-only: protects the LLM quota. The result is saved, so each snapshot is cleaned once.
    if (req.method === "POST" && parts[1] === "snapshot" && parts[2] && parts[3] === "clean") {
      if (!requireAdmin(req, res)) return;
      if (!ID_RE.test(parts[2])) { res.writeHead(400); res.end("Bad id"); return; }
      const snap = await store.get(parts[2]);
      if (!snap) { res.writeHead(404); res.end("Not found"); return; }
      if (snap.cleaned) return json(res, 200, { cleaned: snap.cleaned });
      try {
        const cleaned = await cleanText(snap.text);
        const failed = await store.update(snap.id, { cleaned });
        if (failed.length) console.error("Save of cleaned text failed:", failed.join("; "));
        return json(res, 200, { cleaned });
      } catch (e) {
        console.error("Clean error:", e.message);
        res.writeHead(502); res.end(e.message); return;
      }
    }

    if (req.method === "DELETE" && parts[1] === "snapshot" && parts[2]) {
      if (!requireAdmin(req, res)) return;
      if (!ID_RE.test(parts[2])) { res.writeHead(400); res.end("Bad id"); return; }
      await store.removeMany([parts[2]]);
      res.writeHead(200); res.end("Deleted"); return;
    }

    if (req.method === "DELETE" && parts[1] === "domain" && parts[2]) {
      if (!requireAdmin(req, res)) return;
      await store.removeDomain(decodeURIComponent(parts[2]));
      res.writeHead(200); res.end("Deleted"); return;
    }

    if (req.method === "DELETE" && u.pathname === "/snapshots") {
      if (!requireAdmin(req, res)) return;
      try {
        const { ids } = JSON.parse(await readBody(req));
        if (!Array.isArray(ids) || !ids.every(i => typeof i === "string" && ID_RE.test(i))) throw new Error("bad ids");
        await store.removeMany(ids);
        res.writeHead(200); res.end("Deleted");
      } catch (e) { res.writeHead(400); res.end(e.message); }
      return;
    }

    if (req.method !== "GET") { res.writeHead(405); res.end("Method not allowed"); return; }

    // Static viewer files — resolved path must stay inside VIEWER_DIR
    const rel = u.pathname === "/" ? "index.html" : decodeURIComponent(u.pathname);
    const filePath = path.resolve(VIEWER_DIR, "." + path.sep + rel);
    if (!filePath.startsWith(VIEWER_DIR + path.sep)) { res.writeHead(403); res.end("Forbidden"); return; }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end("Not found"); return; }
      res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "text/plain" });
      res.end(data);
    });
  } catch (e) {
    console.error("Server error:", e);
    if (!res.headersSent) { res.writeHead(500); res.end(`Server error: ${e.message}`); }
  }
});

// ── WebSocket ────────────────────────────────────────────────────────
const wss = new WebSocketServer({ server, maxPayload: MAX_WS_PAYLOAD });

function sendViewers(obj) {
  const msg = JSON.stringify(obj);
  viewers.forEach(v => { if (v.readyState === 1) v.send(msg); });
}

function broadcastViewerCount() {
  const msg = JSON.stringify({ type: "viewer_count", count: viewerCount });
  viewers.forEach(v => { if (v.readyState === 1) v.send(msg); });
}

wss.on("connection", (ws, req) => {
  const u = new URL(req.url, "http://localhost");
  const role = u.searchParams.get("role");

  if (role === "viewer") {
    viewers.add(ws);
    viewerCount++;
    broadcastViewerCount();
    if (lastSnap) ws.send(JSON.stringify({ type: "text", ...lastSnap }));
    ws.on("close", () => { viewers.delete(ws); viewerCount--; broadcastViewerCount(); });
    return;
  }

  if (role === "sender") {
    // Senders must authenticate with their first message: { type: "auth", token }
    let authed = false;
    let lastHash = null;
    const authTimer = setTimeout(() => { if (!authed) ws.close(4401, "auth timeout"); }, 5000);

    ws.on("message", async (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }

      if (!authed) {
        if (msg.type === "auth" && cfg.safeEqual(msg.token, cfg.SENDER_TOKEN)) {
          authed = true; senderCount++; clearTimeout(authTimer);
          ws.send(JSON.stringify({ type: "auth_ok" }));
          console.log("Sender authenticated");
        } else {
          ws.close(4403, "unauthorized");
        }
        return;
      }

      if (msg.type !== "text" || typeof msg.text !== "string" || typeof msg.url !== "string") return;
      if (!isHttpUrl(msg.url)) return;
      const text = msg.text.slice(0, MAX_TEXT_CHARS);

      const hash = crypto.createHash("sha1").update(msg.url + "\0" + text).digest("hex");
      if (hash === lastHash) return; // don't store identical snapshots
      lastHash = hash;

      try {
        const processed = processText(text);
        const snap = await addSnapshot(processed, msg.url);
        if (snap.failed.length) {
          console.error("Save failed:", snap.failed.join("; "));
          sendViewers({ type: "warning", message: `Save failed. ${snap.failed.join("; ")}` });
          if (snap.failed.length === 2) { lastHash = null; return; } // nothing was saved
        }
        lastSnap = { text: processed, url: msg.url, id: snap.id, timestamp: snap.timestamp };
        const payload = JSON.stringify({ type: "text", ...lastSnap });
        viewers.forEach(v => { if (v.readyState === 1) v.send(payload); });
      } catch (e) { console.error("Message error:", e.message); }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      if (!authed) return;
      senderCount--;
      if (senderCount === 0) viewers.forEach(v => { if (v.readyState === 1) v.send(JSON.stringify({ type: "offline" })); });
    });
    return;
  }

  ws.close(4400, "role required");
});

// Save pending usage counts before the host stops the process
process.once("SIGTERM", () => store.flushUsage().finally(() => process.exit(0)));

server.listen(cfg.PORT, () => console.log(`\n✅ TextCast server running on port ${cfg.PORT}\n`));
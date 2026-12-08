// Saves every snapshot to Supabase AND Firestore. Reads come from whichever the admin picked.
const crypto = require("crypto");

const HISTORY_LIMIT = 500;
const TIMEOUT_MS = 10_000;
const LIMITS = { dbBytes: 500 * 1024 * 1024, reads: 50_000, writes: 20_000, deletes: 20_000 };
const NAMES = { supabase: "Supabase", firestore: "Firestore" };

module.exports = function createStore({ db, supabaseUrl, supabaseKey }) {
  const col = db.collection("snapshots");
  let source = "supabase"; // resets to Supabase when the server restarts

  // ── Supabase REST ──
  const base = `${supabaseUrl.replace(/\/+$/, "")}/rest/v1`;
  const headers = { apikey: supabaseKey, "Content-Type": "application/json", Prefer: "return=minimal" };
  if (supabaseKey.startsWith("eyJ")) headers.Authorization = `Bearer ${supabaseKey}`; // legacy service_role key

  async function sb(path, method = "GET", body) {
    const res = await fetch(`${base}/${path}`, {
      method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const out = await res.text();
    if (!res.ok) throw new Error(`${res.status} ${out.slice(0, 200)}`);
    return out ? JSON.parse(out) : null;
  }
  const eq = v => `eq.${encodeURIComponent(v)}`;

  // A Firestore call over quota can retry for a long time; don't let it stall the live feed
  function timed(promise) {
    let t;
    const limit = new Promise((_, reject) => { t = setTimeout(() => reject(new Error("timed out")), TIMEOUT_MS); });
    return Promise.race([promise, limit]).finally(() => clearTimeout(t));
  }

  // ── Firestore usage counter ──
  const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
  const pending = new Map(); // day -> counts not yet saved to Supabase
  function count(kind, n = 1) {
    const day = today();
    if (!pending.has(day)) pending.set(day, { reads: 0, writes: 0, deletes: 0 });
    pending.get(day)[kind] += n;
  }
  let flushing = Promise.resolve();
  function flushUsage() {
    return (flushing = flushing.then(async () => {
      for (const [day, c] of [...pending]) {
        pending.delete(day);
        try {
          await sb("rpc/textcast_bump_usage", "POST", { p_day: day, p_reads: c.reads, p_writes: c.writes, p_deletes: c.deletes });
        } catch {
          for (const k of Object.keys(c)) if (c[k]) { // keep for the next try
            if (!pending.has(day)) pending.set(day, { reads: 0, writes: 0, deletes: 0 });
            pending.get(day)[k] += c[k];
          }
        }
      }
    }));
  }
  setInterval(flushUsage, 10_000).unref();

  // Run the same change on both. Returns a list of "<db>: <error>" for whichever failed.
  async function both(supabaseOp, firestoreOp) {
    const results = await Promise.allSettled([supabaseOp(), timed(firestoreOp())]);
    return results
      .map((r, i) => r.status === "rejected" ? `${["Supabase", "Firestore"][i]}: ${r.reason.message}` : null)
      .filter(Boolean);
  }

  async function add(snap) {
    const id = crypto.randomUUID();
    const failed = await both(
      () => sb("snapshots", "POST", { id, ...snap }),
      async () => { await col.doc(id).set(snap); count("writes"); },
    );
    return { id, failed };
  }

  async function list() {
    if (source === "supabase") {
      return sb(`snapshots?select=id,url,domain,timestamp,preview&order=timestamp.desc&limit=${HISTORY_LIMIT}`);
    }
    const qs = await timed(col.orderBy("timestamp", "desc").limit(HISTORY_LIMIT).select("url", "domain", "timestamp", "preview").get());
    count("reads", Math.max(qs.docs.length, 1));
    return qs.docs.map(d => ({ id: d.id, ...d.data() }));
  }

  async function get(id) {
    if (source === "supabase") return (await sb(`snapshots?id=${eq(id)}`))[0] || null;
    const doc = await timed(col.doc(id).get());
    count("reads");
    return doc.exists ? { id: doc.id, ...doc.data() } : null;
  }

  const update = (id, fields) => both(
    () => sb(`snapshots?id=${eq(id)}`, "PATCH", fields),
    async () => { await col.doc(id).update(fields); count("writes"); },
  );

  async function fsDelete(refs) {
    for (let i = 0; i < refs.length; i += 400) { // Firestore batch cap is 500
      const chunk = refs.slice(i, i + 400);
      const batch = db.batch();
      chunk.forEach(r => batch.delete(r));
      await batch.commit();
      count("deletes", chunk.length);
    }
  }

  // Deletes throw if either database failed, so you know the two differ
  async function mustBoth(a, b) {
    const failed = await both(a, b);
    if (failed.length) throw new Error(failed.join("; "));
  }

  const removeMany = ids => mustBoth(
    async () => {
      for (let i = 0; i < ids.length; i += 100) {
        await sb(`snapshots?id=in.(${ids.slice(i, i + 100).map(encodeURIComponent).join(",")})`, "DELETE");
      }
    },
    () => fsDelete(ids.map(id => col.doc(id))),
  );

  const removeDomain = domain => mustBoth(
    () => sb(`snapshots?domain=${eq(domain)}`, "DELETE"),
    async () => {
      const qs = await col.where("domain", "==", domain).get();
      count("reads", Math.max(qs.docs.length, 1));
      await fsDelete(qs.docs.map(d => d.ref));
    },
  );

  async function usage() {
    await flushUsage();
    const day = today();
    const [size, rows] = await Promise.allSettled([
      sb("rpc/textcast_db_size", "POST", {}),
      sb(`textcast_usage?day=${eq(day)}`),
    ]);
    // null means "couldn't measure", never zero
    let firestore = null;
    if (rows.status === "fulfilled") {
      const saved = rows.value[0] || {};
      const extra = pending.get(day) || {};
      firestore = {};
      for (const k of ["reads", "writes", "deletes"]) firestore[k] = Number(saved[k] || 0) + (extra[k] || 0);
    }
    return { dbBytes: size.status === "fulfilled" ? Number(size.value) : null, firestore, limits: LIMITS };
  }

  return {
    add, list, get, update, removeMany, removeDomain, usage, flushUsage,
    get source() { return source; },
    get sourceName() { return NAMES[source]; },
    setSource(s) { if (!NAMES[s]) return false; source = s; return true; },
  };
};

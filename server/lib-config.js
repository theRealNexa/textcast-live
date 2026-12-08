// Central config + secret loading. Fails fast with a clear message instead of running insecurely.
const crypto = require("crypto");

function required(name) {
  const v = process.env[name];
  if (!v || !v.trim()) {
    console.error(`\n❌ Missing required environment variable: ${name}\n   See server/.env.example\n`);
    process.exit(1);
  }
  return v.trim();
}

function loadServiceAccount() {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_B64) {
      return JSON.parse(Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_B64, "base64").toString("utf8"));
    }
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    }
  } catch (e) {
    console.error("❌ Firebase credentials env var is set but is not valid JSON/base64:", e.message);
    process.exit(1);
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return null; // SDK reads the file path itself
  console.error("\n❌ No Firebase credentials. Set FIREBASE_SERVICE_ACCOUNT_B64, FIREBASE_SERVICE_ACCOUNT, or GOOGLE_APPLICATION_CREDENTIALS.\n");
  process.exit(1);
}

// Constant-time string compare (hash first so lengths don't leak).
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a ?? "")).digest();
  const hb = crypto.createHash("sha256").update(String(b ?? "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

module.exports = {
  PORT: process.env.PORT || 3000,
  ADMIN_CODENAME: required("ADMIN_CODENAME"),
  SENDER_TOKEN: required("SENDER_TOKEN"),
  SUPABASE_URL: required("SUPABASE_URL"),
  SUPABASE_SECRET_KEY: required("SUPABASE_SECRET_KEY"),
  TRUST_PROXY: process.env.TRUST_PROXY === "1",
  serviceAccount: loadServiceAccount(),
  safeEqual,
};
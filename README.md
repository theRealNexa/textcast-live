# TextCast

Share a tab's text live to a viewer page — bypasses CSS/JS text-selection locks.

```
server/      Node WebSocket + HTTP server (also serves viewer/)
viewer/      Viewer UI (live feed, history, admin delete)
extension/   Chrome/Edge MV3 extension (sender)
scripts/     Secret-leak guard (pre-commit)
```

## Secrets — how they work now

Nothing secret lives in the repo. All of it is environment variables (see `server/.env.example`):

| Variable | What it is |
|---|---|
| `ADMIN_CODENAME` | Admin password for the viewer's delete controls. **Required, no default.** |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | Main database. **Required.** Run `server/supabase.sql` in the Supabase SQL editor first. |
| `SENDER_TOKEN` | Token the extension must present to broadcast. **Required.** |
| `FIREBASE_SERVICE_ACCOUNT_B64` | Base64 of the Firebase service-account JSON (or use `FIREBASE_SERVICE_ACCOUNT` raw JSON, or `GOOGLE_APPLICATION_CREDENTIALS` file path). |

The server refuses to start if any are missing.

**Optional:** set `GEMINI_API_KEY` to enable **Clean with AI** on saved snapshots (admin only). `GEMINI_MODEL` overrides the default, `gemini-3.5-flash-lite`. The snapshot text is sent to Google, and free-tier content may be used to improve Google's products.

Generate strong values:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # run twice
base64 -w0 your-new-service-account.json                                   # macOS: base64 -i
```

## Databases

Every snapshot is saved to both Supabase and Firestore. Reads come from Supabase until an admin switches to Firestore; there is no automatic switch, and a restart goes back to Supabase.

The admin usage bars show Supabase's database size (500 MB) and TextCast's own Firestore reads, writes and deletes for the current Pacific-time day. They do not include console activity or other apps. Check the provider dashboards for outbound data.

## Rotation checklist

1. Firebase console → Project settings → Service accounts → **Generate new private key**.
2. Then **delete the old key** (Google Cloud console → IAM → Service Accounts → Keys). Generating a new one does not revoke the old one.
3. Set `FIREBASE_SERVICE_ACCOUNT_B64`, a new `ADMIN_CODENAME`, and a new `SENDER_TOKEN` in your host's env settings.
4. Redeploy. Paste the new sender token into the extension popup.
5. Check Firestore usage logs for unfamiliar activity since the old key was exposed.

## Local dev

```bash
cd server && npm install
cp .env.example .env     # fill it in
npm run dev              # http://localhost:3000
./scripts/install-hooks.sh   # from repo root: blocks committing keys
```

## Extension

1. `chrome://extensions` → Developer mode → **Load unpacked** → pick `extension/`.
2. Open the popup, set **Server URL** (`ws://localhost:3000` or `wss://your-domain`) and the **Sender token**, click Save.
3. Go to the tab you want to share, open the popup, click **Share this tab**.

Only the tab you explicitly share is read. HTTPS pages can only reach `wss://` servers (browser mixed-content rule); use `ws://` only against localhost on HTTP pages.

## Deploy

Any Node host (Render, Railway, Fly). Start command `node server.js`, set the env vars above, and set `TRUST_PROXY=1`. Use `wss://`.

## Known limitations

- `/history` and `/snapshot/:id` are public: anyone with the URL can read everything ever shared. Don't share private pages until viewer auth is added.
- Some sites' CSP can block WebSocket connections from content scripts.
- No CSP header on the viewer (it uses inline handlers).
# Temp Screenshot URL

Capture a screenshot in Chrome, upload it to temporary Cloudflare R2 hosting, and copy the public image URL. Objects expire after 30 minutes.

The repo has two parts:

- `worker/` — Cloudflare Worker + R2 (plain JS)
- `extension/` — Manifest V3 Chrome extension (vanilla JS, no build step)

No API keys belong in this repo. The Worker reads `API_KEY` from a Wrangler secret. The extension stores the key in `chrome.storage.local`.

## Prerequisites

- Node.js 18+ and npm
- A Cloudflare account
- Wrangler CLI (`npm install` in `worker/` installs it locally)
- Google Chrome 116+

## 1. Create the R2 bucket

1. Log in to the [Cloudflare dashboard](https://dash.cloudflare.com/).
2. Open **R2** → **Create bucket**.
3. Name the bucket `screenshot-host` (this must match `bucket_name` in `worker/wrangler.toml`).
4. Leave the bucket private. The Worker is the only public reader; it serves files at `/i/:key`.

From the CLI, after `npx wrangler login`:

```bash
cd worker
npx wrangler r2 bucket create screenshot-host
```

## 2. Configure and deploy the Worker

```bash
cd worker
npm install
npx wrangler login
```

Set the upload secret (Wrangler prompts for the value; it is never written to `wrangler.toml`):

```bash
npx wrangler secret put API_KEY
```

Optional: if you attach a custom domain, set `PUBLIC_BASE_URL` in `wrangler.toml` (no trailing slash), for example `https://img.example.com`. When it is unset, public URLs use the Worker request origin.

Deploy:

```bash
npx wrangler deploy
```

Wrangler prints a URL such as `https://screenshot-host.<your-subdomain>.workers.dev`. Confirm the health check:

```bash
curl https://screenshot-host.<your-subdomain>.workers.dev/
```

The response body should be `ok`.

Bindings used by the Worker:

| Name | Kind | Purpose |
| --- | --- | --- |
| `BUCKET` | R2 | Temporary image storage |
| `API_KEY` | Secret | Required `X-API-Key` on `POST /upload` |
| `TTL_MINUTES` | Var (`30`) | Object lifetime |
| `MAX_UPLOAD_MB` | Var (`10`) | Upload size cap |
| `PUBLIC_BASE_URL` | Optional var | Public URL prefix |

A cron trigger (`*/5 * * * *`) deletes expired objects, and any object missing `expiresAt`.

### Local Worker development

```bash
cd worker
```

Create `worker/.dev.vars` (gitignored) with a local-only key:

```
API_KEY=local-dev-test-key
```

Then:

```bash
npx wrangler dev
```

Local R2 is simulated on disk. Scheduled events are not fired automatically; trigger one with:

```bash
curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled"
```

## 3. Load the unpacked extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select the `extension/` folder (the directory that contains `manifest.json`).
5. Open the extension’s **Options** page.
6. Enter the Worker URL (`https://…`, no trailing slash required) and the same `API_KEY` you set with Wrangler.
7. Click **Save**, then **Test connection**.

The options page requires an `https` Worker URL.

### Keyboard shortcuts

Suggested defaults:

- Region capture: `Ctrl+Shift+Q` (macOS suggested: `Control+Shift+Q` via `MacCtrl+Shift+Q` in the manifest)
- Full visible tab: `Alt+Shift+F`

To view or change them:

1. Open `chrome://extensions/shortcuts`.
2. Find **Temp Screenshot URL**.
3. Set **Capture a region…** and **Capture the visible tab…**.

Clicking the toolbar icon runs region capture. Region mode captures the visible tab first, then shows a drag overlay (Esc cancels). The public URL is copied to the clipboard. A badge (`…` / `OK` / `ERR`) and a short toast confirm the result. On restricted pages (`chrome://`, the Chrome Web Store), only the badge is shown.

## 4. Package and publish on the Chrome Web Store

1. Zip the **contents** of `extension/`, not the parent folder. `manifest.json` must sit at the root of the zip.

   Windows PowerShell:

   ```powershell
   Compress-Archive -Path .\extension\* -DestinationPath .\temp-screenshot-url.zip
   ```

   macOS / Linux:

   ```bash
   cd extension
   zip -r ../temp-screenshot-url.zip .
   ```

2. Open the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole).
3. Pay the one-time developer registration fee if you have not already.
4. Click **New item** and upload `temp-screenshot-url.zip`.
5. Fill in the store listing: description, screenshots, category, and a privacy disclosure. The extension stores the Worker URL and API key locally, captures the visible tab after a user gesture, and uploads that image to *your* Worker.
6. In **Privacy**, declare:
   - `activeTab` / `scripting`: capture and crop the current page after the user invokes the extension
   - `storage`: save Worker URL, API key, quality, and max dimension
   - `clipboardWrite` / `offscreen`: copy the resulting image URL
   - Host permission: none; uploads go to the Worker URL the user configures
7. Submit for review.

Do not put the API key in the zip. Each user enters it on the options page.

## Testing

Replace the host and key with your values. On Windows, use `curl.exe` if `curl` is aliased to `Invoke-WebRequest`.

Health check:

```bash
curl -i https://screenshot-host.<your-subdomain>.workers.dev/
```

Wrong API key (expect `401`):

```bash
curl -i -X POST https://screenshot-host.<your-subdomain>.workers.dev/upload \
  -H "Content-Type: image/png" \
  -H "X-API-Key: wrong-key" \
  --data-binary "@screenshot.png"
```

Upload (expect JSON with `url`, `key`, `expiresAt`, `ttlMinutes`):

```bash
curl -i -X POST https://screenshot-host.<your-subdomain>.workers.dev/upload \
  -H "Content-Type: image/png" \
  -H "X-API-Key: YOUR_API_KEY" \
  --data-binary "@screenshot.png"
```

Fetch the image (expect `200` and the image bytes):

```bash
curl -i "https://screenshot-host.<your-subdomain>.workers.dev/i/PASTE_KEY_HERE.png" \
  --output fetched.png
```

Fetch after expiry:

1. Temporarily set `TTL_MINUTES = "1"` in `worker/wrangler.toml`.
2. Redeploy (`npx wrangler deploy`) or restart `npx wrangler dev --var TTL_MINUTES:1`.
3. Upload a new image, wait a little over one minute, then GET the same `/i/:key` URL.
4. The first fetch after expiry should return `410 Gone`. A later fetch should return `404` after the object is deleted.
5. Set `TTL_MINUTES` back to `"30"` and redeploy.

Local equivalents while `npx wrangler dev` is running:

```bash
curl -i http://127.0.0.1:8787/

curl -i -X POST http://127.0.0.1:8787/upload \
  -H "Content-Type: image/png" \
  -H "X-API-Key: wrong-key" \
  --data-binary "@screenshot.png"

curl -i -X POST http://127.0.0.1:8787/upload \
  -H "Content-Type: image/png" \
  -H "X-API-Key: local-dev-test-key" \
  --data-binary "@screenshot.png"

curl -i "http://127.0.0.1:8787/i/PASTE_KEY_HERE.png" --output fetched.png
```

## API summary

| Method | Path | Auth | Result |
| --- | --- | --- | --- |
| `GET` | `/` | none | `ok` |
| `POST` | `/upload` | `X-API-Key` | JSON `{ url, key, expiresAt, ttlMinutes }` |
| `GET` / `HEAD` | `/i/:key` | none | Image bytes, or `404` / `410` |
| `OPTIONS` | `*` | none | CORS preflight |

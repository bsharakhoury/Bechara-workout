# Garmin setup (V15) — what you do, in order

No secret is ever written in this repo or typed into chat. The Garmin key lives only in Netlify.

## 1. Put the site on Netlify (once)
Netlify → Add new site → Import from Git → `bsharakhoury/Bechara-workout`. Build command: none. Publish directory: `.`
(Functions are picked up from `netlify/functions` automatically via `netlify.toml`.)
Git-linked means every push redeploys the site and the function. If you prefer not to link Git, the function can only be updated by CLI deploys.

## 2. Create the Garmin key
connect.garmin.com/app/settings/personalApiToken → create a key (choose an expiry; it is shown once).
Write the expiry date down — the app warns 14 days before.

## 3. Set three environment variables in Netlify (Site configuration → Environment variables)
| Name | Value |
|---|---|
| `GARMIN_API_KEY` | the key from step 2 |
| `GARMIN_APP_PASSPHRASE` | any long phrase you invent; the app sends it so strangers can't call your function |
| `GARMIN_ALLOWED_ORIGINS` | only if you open the app from GitHub Pages: `https://bsharakhoury.github.io` (not needed if you open the app from the Netlify URL) |

Redeploy after saving the variables.

## 4. Connect the app (Profile → Garmin)
Passphrase = the same phrase. Netlify site URL = only needed when the app is opened from GitHub Pages
(`https://<your-site>.netlify.app`). Key expires = the date from step 2. Status = Connected → Save + Sync now.

## 5. Phase 0 check (proves the real API matches what the app expects)
After the watch has synced to the Garmin Connect phone app, open in the browser, replacing the host/passphrase
(the browser can't send a header, so use Terminal):
```bash
curl -s -H "x-app-passphrase: YOUR_PASSPHRASE" "https://YOUR-SITE.netlify.app/api/garmin?resource=day&probe=1&date=$(date +%F)"
```
`probe=1` returns field names and types only — never your values — so it is safe to paste back for review.

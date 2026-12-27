# wamined.com

Static site for WA Mine&D (Cloudflare Pages).

- `index.html`, `icon.png`: the page
- `_worker.js`: registration service (needs D1 binding `DB` and secret `ADMIN_KEY` in the Pages project)
- `version.json`: latest app version, read by the in-app update check

Build settings: no build command, output directory `/`.

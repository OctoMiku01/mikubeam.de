# mikubeam.de

Persönliche Link-, Status-, Musik- und Fortnite-Statistik-Website als serverseitig gerenderter Cloudflare Worker (Eigenprojekt, Repo `OctoMiku01/mikubeam.de`). Rendert öffentliche Seiten aus `config.json` und Cloudflare D1, bietet eine ListenBrainz-kompatible Scrobble-API, Presence-/Watching-Endpunkte, Discord-Failover-Koordination sowie einen Passkey-geschützten Admin-Bereich.

## Tech-Stack & Architektur

- **Runtime & Build**: Cloudflare Workers (ESM, `compatibility_date: 2026-10-01`, Wrangler 4.x), Node.js (Build-/Admin-Skripte, `node:test`), `satori`, `sharp`, `@resvg/resvg-js`.
- **Bindings (`wrangler.jsonc`)**: D1 (`DB` / `mikubeam-de`), Durable Object (`LOBBYBOT` / `LobbyBot`, Experiment), Static Assets (`ASSETS` → `./public`), `CF_VERSION_METADATA`, Cron `*/5 * * * *`, Observability aktiv.
- **Kernmodule (`src/`)**:
  - `src/worker.js` – Haupt-Router, HTML/CSS-Rendering, Nonce-CSP & Security-Header, `CARD_LOOK`, `MUSIC_CARD_LOOK`, `PRIVACY_UPDATED`, Export von `LobbyBot`.
  - `src/now.js`, `src/music.js`, `src/covers.js`, `src/normalize.js`, `src/suspicious.js`, `src/yearago.js` – ListenBrainz-API (`/1/validate-token`, `/1/submit-listens`, `/1/user/*/listens`, `/1/admin/*`), `/cover`-Proxy + D1-Cover-Cache, Musik-Statistiken (`/music`, Jahres-, Künstler-, Song- und Stimmenseiten).
  - `src/presence.js`, `src/watching.js`, `src/discord-leader.js` – Spiele-Presence (`/api/presence`), Watching-API (`/api/watching`, `/api/watching-now`), Failover-Lease (`/api/discord-leader`) für `discord-presence` → `pc-presence` → `phone-presence`.
  - `src/fortnite.js`, `src/fortnite-card.js`, `src/fortnite-years.js`, `src/fortnite-seasons.json` – Fortnite-Stats (`/fortnite`), Season-Archivierung und PNG-/JPEG-Vorschaubilder.
  - `src/transit.js`, `src/transit-data.json` – Interaktive GTA-6-Leonida-Transitkarte & gerichteter GTFS-Routenplaner (`/transit`, Geografisch ↔ Schematisch, Complete 132 Haltebereiche ↔ Max Detail 350 Straßenschilder, 0 D1-Reads; Update per `node scripts/import-gtfs.mjs`).
  - `src/auth.js`, `src/admin.js`, `src/admin-tools.js`, `src/status.js`, `src/lobbybot.js`, `src/qr.js` – WebAuthn-Passkey-Login (`/login`) und Admin-Bereich (`/admin`, `/admin/music`, `/admin/covers`, `/admin/recaps`, `/admin/status`, `/admin/lobbybot`).
  - `src/watchdog.js`, `src/weekly.js`, `src/monthly.js`, `src/github.js`, `src/counter.js`, `src/markdown.js`, `src/privacy.js` – Cron-Jobs, GitHub-Release-Stats (`/mods`, `/feed.xml`), Besucherzähler, Datenschutzerklärung (`/datenschutz`).
- **Skripte, Tools & Tests**:
  - `scripts/` – Wrangler-Build-Kette (`assets.mjs`, `banner.mjs`, `fortnite-card.mjs`, `music-card.mjs`, `fortnite-years.mjs`, `admin-assets.mjs`), Wartungsskripte (`listens.mjs`, `fix-ui.mjs`, `vocadb-sync.mjs`, `backup-listens.mjs`, `import-lastfm.mjs`) und geteilte Browser-/Node-Module in `scripts/lib/`.
  - `tools/` – Windows-Helfer (`.bat`/`.ps1`) inkl. DPAPI-Token-Verwaltung (`set-admin-token.ps1`) und Aufgabenplanung (`install-tasks.ps1`).
  - `tests/security.test.mjs` (+ `tests/cf-mock.mjs`) – lokale Sicherheits-Testsuite; `BEFEHLE.md` – Befehlsübersicht.

## Build, Test & Ausführung

- **PowerShell-Hinweis**: PowerShell 5.1 blockiert `*.ps1`-Shims (`npx.ps1`). Lokale Node-CLIs direkt über `.\node_modules\.bin\wrangler.cmd` oder `npx.cmd` aufrufen.
- **Tests & Syntax**:
  ```powershell
  npm test
  node --check src/worker.js
  ```
- **Lokal starten (ohne Build-Schleife)**: `wrangler dev` direkt gegen `wrangler.jsonc` gerät in eine Neustart-Schleife, weil `build.command` Dateien unter `public/generated/` und `src/generated/` neu schreibt. Stattdessen:
  1. Benötigte Assets einmal manuell bauen (z. B. `npm run assets`, `node scripts/admin-assets.mjs` für `/admin/music`, `npm run banner`).
  2. Eine ungetrackte `wrangler.local.jsonc` mit `name`, `main`, `compatibility_date`, `d1_databases`, `durable_objects`, `migrations`, `version_metadata` und `assets` anlegen – **ohne** `build`, `routes` und `triggers`.
  3. Starten mit `.\node_modules\.bin\wrangler.cmd dev -c wrangler.local.jsonc --port 8787` (für Cron-Tests `--test-scheduled` + Aufruf von `/__scheduled`).
  4. Beim Beenden ggf. verwaiste Wrangler-Prozesse mit `taskkill /T` stoppen und `wrangler.local.jsonc` vor Commits löschen.
- **Bundle-Prüfung**: Vor jedem Push/PR `.\node_modules\.bin\wrangler.cmd deploy --dry-run` ausführen.
- **Secrets & Tokens**: Produktions-Secrets nur über Cloudflare/Wrangler (`wrangler secret put <NAME>`, interaktiv vom Nutzer, nie im Repo/Chat); lokal `.dev.vars` (gitignored). Admin-/Backup-Skripte nutzen `MUSIC_ADMIN_TOKEN` (DPAPI über `tools\set-admin-token.ps1`), Scrobbler/`import-lastfm.mjs` nutzen `SCROBBLE_TOKEN`.

## Branches, Versionierung & Deployment

- **Hauptbranch**: `main`.
- **Auto-Deploy**: Jeder Push auf `main` deployt automatisch über Cloudflare Workers Builds auf `mikubeam.de`. **Immer erst lokal testen und nur nach ausdrücklicher Freigabe pushen** (bei UI- oder Embed-Änderungen vorher Vorschau/Screenshot zeigen).
- Cloudflare-PR-Preview-Builds schlagen wegen des Durable Objects (`LOBBYBOT`) fehl; isolierte Vorschauen lokal testen. Falls Workers Builds bei einer Cloudflare-Störung nicht auslöst, hilft ein leerer Commit + Push (`BEFEHLE.md`).
- Sollte `LOBBYBOT` später entfernt werden, muss eine Durable-Object-Migration mit `deleted_classes: ["LobbyBot"]` ergänzt werden (nicht `v1` löschen).

## Wichtige Konventionen & Besonderheiten

- **Free-Plan-Budgets strikt einhalten**:
  - **CPU ≤ 10 ms/Aufruf**: Keine teuren Regex-/Vollverlaufs-Berechnungen im Request-Pfad; Cover-Nachsuche im Cron pausiert bei Recap-Läufen (`recapRun`).
  - **D1 ≤ 5 Mio. Rows read/Tag**: Song-/Künstler-Abfragen mit `= ?1 COLLATE NOCASE` (Index `listens_song`) und Aggregattabellen (`song_totals`, `play_hours` per Trigger) schreiben. **Keinen** Index auf `lower(artist)` anlegen (führt sonst zu Vollscans bei `GROUP BY`); neue Abfragen mit `EXPLAIN QUERY PLAN` prüfen. Bei Änderungen an Aggregattabellen/Triggern die Backfill-Flag-Version in `ensureSchema()` erhöhen.
- **Sicherheit & CSP**: Strikte Nonce-CSP ohne `script-src 'unsafe-inline'` (keine Inline-`onload`/`onsubmit`-Handler), `X-Frame-Options: DENY`, `public/_headers` und `/cover`-Allowlist (`redirect: "error"`, nur Raster-Bilder) beibehalten; `/1/admin/*` nur per `MUSIC_ADMIN_TOKEN` oder Login-Cookie mit `Sec-Fetch-Site: same-origin`.
- **Design & Embeds ganzheitlich denken**: Änderungen immer über (1) öffentliche Seiten (`src/worker.js`), (2) Admin-Seiten (`src/admin*.js`, `src/lobbybot.js`, `scripts/lib/fix-page.mjs`) und (3) OG-/Discord-Embeds (`scripts/banner.mjs`, `scripts/fortnite-card.mjs`, `scripts/music-card.mjs`, `scripts/fortnite-years.mjs`) abstimmen. Bei Embed-Designänderungen `CARD_LOOK` / `MUSIC_CARD_LOOK` (`src/worker.js`) bzw. `IMAGE_VERSION` (`src/fortnite-years.js`) hochzählen.
- **Temporäre Demo-Daten**: Nur lokal hinter `env.PREVIEW_DEMO === "1"` halten und vor Commits/PRs vollständig entfernen.
- **Datenschutz & Doku**: Bei neuen Features mit Besucherdaten `src/privacy.js` und `PRIVACY_UPDATED` (`src/worker.js`) mitpflegen; neue CLI-Befehle in `BEFEHLE.md` dokumentieren.
- **Bewusste Produktentscheidungen**: Doppelte Links (Icon-Reihe + „Misc“) bleiben so; keine Modrinth-/CurseForge-Profil-Links hinzufügen; ein möglicher Discord-Ausstieg (z. B. Fluxer/E-Mail) ist nur auf Abruf geplant und wird nicht eigenmächtig umgesetzt.

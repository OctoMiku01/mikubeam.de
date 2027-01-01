# mikubeam.de

Persönliche Link-, Status-, Musik- und Fortnite-Statistik-Website als serverseitig gerenderter Cloudflare Worker (Eigenprojekt, Repo `OctoMiku01/mikubeam.de`). Rendert öffentliche Seiten aus `config.json` und Cloudflare D1, bietet eine ListenBrainz-kompatible Scrobble-API, Presence-/Watching-Endpunkte, Discord-Failover-Koordination sowie einen Passkey-geschützten Admin-Bereich.

## Tech-Stack & Architektur

- **Runtime & Build**: Cloudflare Workers (ESM, `compatibility_date: 2026-10-01`, Wrangler 4.x), Node.js (Build-/Admin-Skripte, `node:test`), `satori`, `sharp`, `@resvg/resvg-js`.
- **Bindings (`wrangler.jsonc`)**: D1 (`DB` / `mikubeam-de`), Durable Object (`LOBBYBOT` / `LobbyBot`, Experiment), Static Assets (`ASSETS` → `./public`), `CF_VERSION_METADATA`, Cron `*/5 * * * *`, Observability aktiv.
- **Kernmodule (`src/`)**:
  - `src/worker.js` – Haupt-Router, HTML/CSS-Rendering, Nonce-CSP & Security-Header, `CARD_LOOK`, `MUSIC_CARD_LOOK`, `PRIVACY_UPDATED`, Export von `LobbyBot`.
  - `src/now.js`, `src/music.js`, `src/covers.js`, `src/normalize.js`, `src/suspicious.js`, `src/yearago.js` – ListenBrainz-API (`/1/validate-token`, `/1/submit-listens`, `/1/user/*/listens`, `/1/admin/*`), `/cover`-Proxy + D1-Cover-Cache, Musik-Statistiken (`/music` inkl. „Newly discovered“/„Haven't heard in a while“ aus `song_totals`, Jahresrückblicke mit 365-Tage-Heatmap aus `play_hours` in `year_reviews` v2, Künstler-, Song- und Stimmenseiten).
  - `src/presence.js`, `src/watching.js`, `src/discord-leader.js` – Spiele-Presence (`/api/presence`), Watching-API (`/api/watching`, `/api/watching-now`), Failover-Lease (`/api/discord-leader`) für `discord-presence` → `pc-presence` → `phone-presence`.
  - `src/fortnite.js`, `src/fortnite-card.js`, `src/fortnite-years.js`, `src/fortnite-seasons.json` – Fortnite-Stats (`/fortnite`), Season-Archivierung und PNG-/JPEG-Vorschaubilder.
  - `src/transit.js`, `src/transit-prepare.js`, `src/transit-router.js`, `src/transit-simulation.js`, `src/transit-basemap.js`, `src/transit-styles.js`, `src/transit-client.js`, `src/transit-data.json`, `src/transit-paths.json` – Vollbild-GTA-6-Leonida-Transitkarte (`/gta6-transit`, die alte Adresse `/transit` leitet per 301 samt Query weiter: 4K-Topo-Karte `Topo Day`/`Topo Night` via `public/leonida-day.webp`, auf Handys `public/leonida-day-mobile.webp` + exakte oktilineare `gta6transit.com`-Schematiken, 134 Haltebereiche / 350 Straßenschilder inkl. `◆`/`◇`-Pins, gerichteter GTFS-Routenplaner, dynamische OG-Tags für `?from=&to=`/`?stop=`-Deep-Links & deterministische Fahrplan-Simulation mit Abfahrtstafeln, Fahrzeug-Follow und `▶ Ride`-Vorschau; 0 D1-Reads; statisches Browser-Bundle via `scripts/transit-assets.mjs` → `public/generated/transit/` & `src/generated/transit.json`; Feed-Update per `node scripts/import-gtfs.mjs` + `node scripts/build-transit-paths.mjs`).
  - `src/vpm.js` – Live-VRChat-/VCC-Paketliste (`/vpm`, 1×/h aus `vpm.mikubeam.de/index.json` gecacht, 0 D1-Reads) mit One-Click-`vcc://vpm/addRepo`-Button und Kopier-URL.
  - `src/auth.js`, `src/admin.js`, `src/admin-tools.js`, `src/status.js`, `src/lobbybot.js`, `src/qr.js` – WebAuthn-Passkey-Login (`/login`) und Admin-Bereich (`/admin`, `/admin/music`, `/admin/covers`, `/admin/recaps`, `/admin/status`, `/admin/lobbybot`).
  - `src/watchdog.js`, `src/weekly.js`, `src/monthly.js`, `src/github.js`, `src/counter.js`, `src/markdown.js`, `src/privacy.js` – Cron-Jobs, GitHub-Release-Stats (`/mods`, `/feed.xml`), Besucherzähler, Datenschutzerklärung (`/datenschutz`).
- **Skripte, Tools & Tests**:
  - `scripts/` – Wrangler-Build-Kette (`assets.mjs`, `banner.mjs`, `fortnite-card.mjs`, `music-card.mjs`, `fortnite-years.mjs`, `admin-assets.mjs`, `transit-assets.mjs`), Transit-Daten-Skripte (`import-gtfs.mjs`, `build-transit-paths.mjs`), Wartungsskripte (`listens.mjs`, `fix-ui.mjs`, `vocadb-sync.mjs`, `backup-listens.mjs`, `import-lastfm.mjs`) und geteilte Browser-/Node-Module in `scripts/lib/`.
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
  1. Benötigte Assets einmal manuell bauen (z. B. `node scripts/assets.mjs`, `node scripts/admin-assets.mjs` für `/admin/music`, `node scripts/transit-assets.mjs` für `/gta6-transit`, `node scripts/banner.mjs`).
  2. Eine ungetrackte `wrangler.local.jsonc` mit `name`, `main`, `compatibility_date`, `d1_databases`, `durable_objects`, `migrations`, `version_metadata` und `assets` anlegen – **ohne** `build`, `routes` und `triggers`.
  3. Starten mit `.\node_modules\.bin\wrangler.cmd dev -c wrangler.local.jsonc --port 8787` (für Cron-Tests `--test-scheduled` + Aufruf von `/__scheduled`).
  4. Beim Beenden ggf. verwaiste Wrangler-Prozesse mit `taskkill /T` stoppen und `wrangler.local.jsonc` vor Commits löschen.
- **Bundle-Prüfung & Wrangler-Nutzung**: Vor jedem Push/PR `.\node_modules\.bin\wrangler.cmd deploy --dry-run` ausführen. Lokaler Wrangler-OAuth-Login ist für Secrets, D1-Abfragen und `--dry-run` nutzbar (Prod-Deploys aber weiter nur per Git-Push); Workers-Logs über Cloudflare MCP nach `request.url` filtern (nicht `request.path`).
- **Secrets & Tokens**: Produktions-Secrets nur über Cloudflare/Wrangler (`wrangler secret put <NAME>`, interaktiv vom Nutzer, nie im Repo/Chat); lokal `.dev.vars` (gitignored). Admin-/Backup-Skripte und `/1/user/*/listens` nutzen `MUSIC_ADMIN_TOKEN` (DPAPI über `tools\set-admin-token.ps1`; `SCROBBLE_TOKEN` wird dort abgelehnt), Scrobbler/`import-lastfm.mjs` nutzen `SCROBBLE_TOKEN`.

## Branches, Versionierung & Deployment

- **Hauptbranch**: `main`.
- **Auto-Deploy**: Jeder Push auf `main` deployt automatisch über Cloudflare Workers Builds auf `mikubeam.de`. **Immer erst lokal testen und nur nach ausdrücklicher Freigabe pushen** (bei UI- oder Embed-Änderungen vorher Vorschau/Screenshot zeigen).
- Cloudflare-PR-Preview-Builds schlagen wegen des Durable Objects (`LOBBYBOT`) fehl; isolierte Vorschauen lokal testen. Falls Workers Builds bei einer Cloudflare-Störung nicht auslöst, hilft ein leerer Commit + Push (`BEFEHLE.md`).
- Sollte `LOBBYBOT` später entfernt werden, muss eine Durable-Object-Migration mit `deleted_classes: ["LobbyBot"]` ergänzt werden (nicht `v1` löschen).

## Wichtige Konventionen & Besonderheiten

- **`AGENTS.md` immer mitpflegen:** Sie ist die geräteübergreifende Erinnerung für dieses Projekt. Bei jeder Änderung an Architektur, Befehlen, Versionen, Branches, Entscheidungen oder Stolperfallen im selben Commit aktualisieren und Veraltetes ersetzen statt nur anzuhängen; keine Secrets oder privaten Daten eintragen. Gepusht wird nur nach Freigabe des Nutzers.
- **Free-Plan-Budgets strikt einhalten**:
  - **CPU ≤ 10 ms/Aufruf**: Keine teuren Regex-/Vollverlaufs-Berechnungen im Request-Pfad; Cover-Nachsuche im Cron pausiert bei Recap-Läufen (`recapRun`).
  - **D1 ≤ 5 Mio. Rows read/Tag**: Song-/Künstler-Abfragen mit `= ?1 COLLATE NOCASE` (Index `listens_song`) und Aggregattabellen (`song_totals`, `play_hours` per Trigger) schreiben. **Keinen** Index auf `lower(artist)` anlegen (führt sonst zu Vollscans bei `GROUP BY`); neue Abfragen mit `EXPLAIN QUERY PLAN` prüfen. Bei Änderungen an Aggregattabellen/Triggern die Backfill-Flag-Version in `ensureSchema()` erhöhen.
- **Sicherheit, Auth & CSP**: Strikte Nonce-CSP ohne `script-src 'unsafe-inline'` (keine Inline-`onload`/`onsubmit`-Handler), `X-Frame-Options: DENY`, `public/_headers` und `/cover`-Allowlist (`redirect: "error"`, nur Raster-Bilder) beibehalten; `/1/admin/*` und `/1/user/*/listens` nur per `MUSIC_ADMIN_TOKEN` oder Login-Cookie mit `Sec-Fetch-Site: same-origin`. Admin-Login ist Owner-only (keine Invites, Passkey-Reset nur per Discord-Webhook + `AUTH_SETUP_TOKEN`-Notfall-Fallback, keine Recovery-Codes, fail-closed `503` bei unlesbaren Settings; optionale Login-Gates für `mods`, `vpm`, `music`, `music-details`, `fortnite`, `transit`).
- **Externe APIs & Cover-Flow**: Der Worker fragt VocaDB niemals direkt ab (nur lokale Skripte & `/admin/music` im Browser, ~1 Req/s). Da geteilte Cloudflare-IPs bei iTunes oft `403`/`429` erhalten, liefert `discord-presence` gefundene Cover per `POST /api/cover` (strikter `sameSong`-Abgleich) nach; YouTube-Suche ist nur Fallback (100/Tag, D1-`flags`-Sperre bis Mitternacht PT).
- **Design & Embeds ganzheitlich denken**: Änderungen immer über (1) öffentliche Seiten (`src/worker.js`), (2) Admin-Seiten (`src/admin*.js`, `src/lobbybot.js`, `scripts/lib/fix-page.mjs`) und (3) OG-/Discord-Embeds (`scripts/banner.mjs`, `scripts/fortnite-card.mjs`, `scripts/music-card.mjs`, `scripts/fortnite-years.mjs`) abstimmen. Bei Embed-Designänderungen `CARD_LOOK` / `MUSIC_CARD_LOOK` (`src/worker.js`) bzw. `IMAGE_VERSION` (`src/fortnite-years.js`) hochzählen. Stolperfallen: in `satori` keine `NaN`-Offsets aus fehlenden Feldern, Inhalt über absoluten Layern braucht `position: relative`; Links in dunklen Admin-Karten explizit mit `var(--accent)` stylen; oberer Ambient-Glow in Vignette wurde bewusst entfernt; Headless-Preview-Screenshots mit Edge `--force-prefers-reduced-motion` erstellen; `public/generated/fortnite-years/*` bleiben statische Assets ohne `run_worker_first` (Auto-Rebuild per `DEPLOY_HOOK_URL`, max. 1×/7 Tage).
- **Temporäre Demo-Daten**: Nur lokal hinter `env.PREVIEW_DEMO === "1"` halten und vor Commits/PRs vollständig entfernen.
- **Datenschutz & Doku**: Bei neuen Features mit Besucherdaten `src/privacy.js` und `PRIVACY_UPDATED` (`src/worker.js`) mitpflegen; neue CLI-Befehle in `BEFEHLE.md` dokumentieren.
- **Bewusste Produktentscheidungen & abgelehnte Ideen**: Doppelte Links (Icon-Reihe + „Misc“) bleiben so; keine Modrinth-/CurseForge-Profil-Links; kein Cloudflare „Search for Agents“ / AI Search; keine Upstream-ListenBrainz-Anbindung; `/music` bewusst ohne Album-Statistiken; `/fortnite/card.png` zeigt nur Season-Stats (kein Lifetime) und die Jahresübersicht summiert strikt archivierte Seasons (kein Fortnite Wrapped); ein möglicher Discord-Ausstieg (z. B. Fluxer/E-Mail) ist nur auf Abruf geplant und wird nicht eigenmächtig umgesetzt.
- **Geparkte Ideen (später)**:
  - **Fortnite-API Stats V3 Migration** (geparkt bis nach Ende der V3-Beta): Umstieg von `/v2/stats/br/v2` auf V3 (`&includeCalculated=false`) für Playlist-Aufschlüsselung (inkl. Trios, exakter Placements & Input-Devices auch für Ex-`ltm`), automatische Infinite-Run-Erkennung auf Playlist-Ebene, direktes `timeWindow.season`/`startTime` (ersetzt `/v2/aes` & präzisiert `seasonSince` für `fortnite-years.js`) sowie historische Battle-Pass-Level; beim Umstieg Lifetime-Baseline-Sprung in `fortnite_days` abfangen, keine Speicherung aller 260 rohen Lifetime-Entries in D1, keine eigenen Arena-/Tournament-/Crucible-/Mash-Tabs, und nach Beta-Fix ggf. einmaligen `timeWindow=custom`-Backfill für `ch7-ms1` (`minutes`/`modes`) prüfen.
  - Task-Heartbeats auf `/admin/status` – kurzer Ping von `vocadb-sync` und `backup-listens` nach erfolgreichem Lauf, damit Ausfälle der lokalen Windows-Tasks aus `tools/install-tasks.ps1` direkt sichtbar sind.
  - Offene Deploy-/Laufzeitpunkte (Stand 2026-12-30, unkritisch): `Twitch: Too many subrequests` auf `/` bei kaltem Cache (~3×/Tag), GitHub-API-`403` auf geteilten Cloudflare-IPs, CPU-Zeit beim Cron `*/5 * * * *` (Ø ~13 ms, max ~28 ms) und selten auf `/` (max ~64 ms) über dem 10-ms-Zielwert, `iTunes cover: HTTP 429`-Warnungen (~900×/Tag im Cron), `7` npm-Audit-Warnungen in den Build-Abhängigkeiten sowie `compatibility_date` (`2026-10-01`) bei Gelegenheit aktualisieren.

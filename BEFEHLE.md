# Befehle auf einen Blick

Alle Befehle für PowerShell. Die Admin-/Backup-Skripte nutzen das eigene `MUSIC_ADMIN_TOKEN` (getrennt vom `SCROBBLE_TOKEN` der Scrobbler-Apps). Einmalig per Windows-DPAPI speichern (ohne globales `setx`):

```powershell
powershell -ExecutionPolicy Bypass -File tools\set-admin-token.ps1
```

Für ein einzelnes Terminal-Fenster geht auch direkt:

```powershell
$env:MUSIC_ADMIN_TOKEN = "…"
```

*(Nur `scripts/import-lastfm.mjs` nutzt noch `SCROBBLE_TOKEN`, da es wie die Scrobbler über `/1/submit-listens` importiert.)*

Jedes Skript nimmt `--url <Server>`, um statt mikubeam.de einen anderen Server zu verwenden, z. B. `--url http://127.0.0.1:8787` für den lokalen Worker.

## Zum Doppelklicken (`tools\`)

Die häufigsten Werkzeuge als `.bat`-Dateien: im Explorer doppelklicken, das Fenster bleibt am Ende offen. Sie laden `MUSIC_ADMIN_TOKEN` automatisch aus der DPAPI-Datei (`tools\set-admin-token.ps1`, sonst sagen sie Bescheid). Aus dem Terminal gehen zusätzliche Optionen mit, z. B. `tools\vocadb-sync.bat --max 50`.

| Datei | Was sie tut |
|---|---|
| `tools\set-admin-token.ps1` | Speichert `MUSIC_ADMIN_TOKEN` einmalig per Windows-DPAPI unter `%LOCALAPPDATA%\mikubeam\music-admin-token.xml` |
| `tools\fix-ui.bat` | Öffnet die Korrekturseite im Browser (Fenster schließen = beenden) |
| `tools\suspicious.bat` | Verdächtige Songs mit Vorschlägen aus VocaDB / MusicBrainz (`suspicious --lookup`) |
| `tools\vocadb-sync.bat` | Gleicht neue Songs mit VocaDB ab (Stimmen, Künstler-Links) |
| `tools\backup-now.bat` | Startet das Backup sofort (wie die Aufgabe am Sonntag, Repo `listening-history` daneben) |
| `tools\listens.bat <Befehl>` | Jeder Befehl von `listens.mjs`, z. B. `tools\listens.bat find Miku`; ohne Befehl die Übersicht |
| `tools\install-tasks.bat` | Richtet alle periodischen Aufgaben in der Windows-Aufgabenplanung ein (siehe unten) |

### Periodische Aufgaben

`tools\install-tasks.bat` (oder `powershell -ExecutionPolicy Bypass -File tools\install-tasks.ps1`) richtet für deinen Benutzer ein bzw. aktualisiert:

| Aufgabe | Wann | Was |
|---|---|---|
| `listening-history backup` | sonntags 12:00 | Backup des Hörverlaufs, der Korrekturen und der „Looks right“-Markierungen (über `install-task.ps1` im Repo `listening-history` daneben) |
| `mikubeam vocadb-sync` | sonntags 13:00 | VocaDB-Abgleich der neuen Songs (`tools\vocadb-sync-task.ps1`, Log in `tools\vocadb-sync.log`, Windows-Meldung bei Fehlern) |

War der PC zu der Zeit aus, laufen sie, sobald er wieder an ist (nur angemeldet und mit Netz). `-List` zeigt Status, nächsten und letzten Lauf, `-Remove` entfernt beide. Sofort starten: `Start-ScheduledTask -TaskName "mikubeam vocadb-sync"`. Nach dem Verschieben der Repos einfach erneut ausführen.

## Hörverlauf korrigieren (Repo `mikubeam.de`)

### Im Browser

| Befehl | Was er tut |
|---|---|
| `node scripts/fix-ui.mjs` | Öffnet die lokale Korrekturseite (`http://127.0.0.1:5178`) mit den Reitern Suspicious songs, Not on VocaDB, Search, Corrections und Clean history |
| `https://mikubeam.de/admin/music` | Dieselbe Seite online, angemeldet per Passkey statt Token (auch vom Handy) |
| `node scripts/fix-ui.mjs --port 5200` | Startet die Seite auf einem anderen Port |
| `node scripts/fix-ui.mjs --no-open` | Startet sie, ohne den Browser zu öffnen |

Auf der Seite holt „Look up“ (pro Song) bzw. „Look up all“ Vorschläge aus VocaDB und MusicBrainz; „Use“ füllt die Felder, gespeichert wird erst mit „Save“. Der Reiter „Not on VocaDB“ (mit Anzahl) listet die Songs, die `vocadb-sync.mjs` nachgeschlagen, aber nicht gefunden hat, meistgehörte zuerst – oft falsch zerlegte Videotitel, die man dort wie unter Suspicious songs korrigiert; „Looks right“ blendet echte Nicht-VocaDB-Songs dauerhaft aus. Nach einer Korrektur schlägt der nächste `vocadb-sync`-Lauf den neuen Namen nach, oder sofort per „Look up on VocaDB again“. Beenden mit `Strg+C` im Terminal.

### Im Terminal (`scripts/listens.mjs`)

| Befehl | Was er tut |
|---|---|
| `node scripts/listens.mjs suspicious` | Zeigt Songs, die beim Zerlegen eines Videotitels wohl falsch aufgeteilt wurden (höchstens 40, die meistgehörten zuerst), jeweils mit fertigem Korrekturbefehl |
| `node scripts/listens.mjs suspicious --all` | Dasselbe für alle Songs |
| `node scripts/listens.mjs suspicious --lookup` | Dazu Vorschläge aus VocaDB und MusicBrainz, jeweils mit fertigem Befehl (auch mit `--all` kombinierbar) |
| `node scripts/listens.mjs lookup "<Künstler>" "<Titel>"` | Schlägt einen einzelnen Song in VocaDB und MusicBrainz nach |
| `node scripts/listens.mjs mark-ok "<Künstler>" "<Titel>"` | Markiert einen Song als richtig: `suspicious` und der Wochenrückblick lassen ihn weg |
| `node scripts/listens.mjs unmark-ok "<Künstler>" "<Titel>"` | Nimmt diese Markierung zurück |
| `node scripts/listens.mjs marked-ok` | Listet alle als richtig markierten Songs auf |
| `node scripts/listens.mjs find <Text>` | Sucht Plays, deren Künstler oder Titel `<Text>` enthält, mit ID |
| `node scripts/listens.mjs rename-song "<Künstler>" "<Titel>" "<neuer Titel>"` | Benennt einen Song um, auch für künftige Scrobbles |
| `node scripts/listens.mjs rename-song "<Künstler>" "<Titel>" "<neuer Titel>" --artist "<neuer Künstler>"` | Ändert Titel und Künstler zugleich |
| `node scripts/listens.mjs rename-artist "<Künstler>" "<neuer Name>"` | Benennt einen Künstler für alle seine Songs um |
| `node scripts/listens.mjs aliases` | Listet alle Korrekturen auf |
| `node scripts/listens.mjs unalias "<Künstler>" ["<Titel>"]` | Entfernt eine Korrektur. Danach `clean` laufen lassen, damit die alten Namen zurückkommen |
| `node scripts/listens.mjs delete <ID> [<ID> …]` | Zeigt die Plays, die gelöscht würden (ID aus `find`) |
| `node scripts/listens.mjs delete <ID> [<ID> …] --yes` | Löscht diese Plays wirklich |
| `node scripts/listens.mjs clean --dry-run` | Zeigt, was die Bereinigung ändern würde |
| `node scripts/listens.mjs clean` | Wendet Regeln (feat., Gastkünstler …) und Korrekturen auf den ganzen Verlauf an |

Die Website zeigt Änderungen, sobald ihr Cache abläuft. Das dauert bis zu einer Stunde, bei einem vergangenen Jahresrückblick bis zu einem Tag.

## Stimmen und Künstler-Links von VocaDB (Repo `mikubeam.de`)

| Befehl | Was er tut |
|---|---|
| `node scripts/vocadb-sync.mjs` | Schlägt bis zu 200 noch unbekannte Songs (meistgehörte zuerst) auf VocaDB nach und speichert Stimmen und Künstler-ID für die Seiten |
| `node scripts/vocadb-sync.mjs --max 50` | Dasselbe für höchstens 50 Songs |
| `node scripts/vocadb-sync.mjs --dry-run` | Zeigt nur, was gefunden würde, speichert nichts |
| `node scripts/vocadb-sync.mjs --refresh` | Schlägt alle Songs neu nach (z. B. nach vielen Korrekturen oder wenn neue Angaben wie Genres dazukommen); mit `--max 400` die 400 meistgehörten |

Neue Songs kommen beim nächsten Lauf dazu; einfach ab und zu (etwa wöchentlich) ausführen.

## Sichern und Wiederherstellen

### Repo `mikubeam.de`

| Befehl | Was er tut |
|---|---|
| `node scripts/backup-listens.mjs` | Speichert alle Plays in `listens-JJJJ-MM-TT.json` |
| `node scripts/backup-listens.mjs --out <Datei>.json` | Speichert sie in eine andere Datei |
| `https://mikubeam.de/admin/status` → Backup | Dasselbe im Browser (angemeldet): `listens-…`, `aliases-…` und `reviewed-…json` im Format der Backup-Skripte |
| `node scripts/import-lastfm.mjs <Datei>` | Spielt einen Last.fm-Export (XML) oder ein Backup (JSON) ein. Schon vorhandene Plays werden übersprungen |
| `node scripts/import-lastfm.mjs <Datei> --dry-run` | Zeigt nur, was eingespielt würde |

### Repo `listening-history` (automatisches Backup)

| Befehl | Was er tut |
|---|---|
| `powershell -ExecutionPolicy Bypass -File install-task.ps1` | Richtet die Aufgabe „listening-history backup“ ein (sonntags 12:00) oder aktualisiert sie |
| `powershell -ExecutionPolicy Bypass -File install-task.ps1 -Remove` | Entfernt die Aufgabe |
| `Start-ScheduledTask -TaskName "listening-history backup"` | Startet das Backup sofort über die Aufgabenplanung |
| `powershell -ExecutionPolicy Bypass -File backup.ps1` | Führt das Backup von Hand aus (Ergebnis in `backup.log`) |
| `powershell -ExecutionPolicy Bypass -File backup.ps1 -Force` | Speichert auch, wenn das Backup deutlich kleiner geworden ist (nach absichtlichem Löschen) |
| `powershell -ExecutionPolicy Bypass -File backup.ps1 -NoNotify` | Führt das Backup ohne Windows-Benachrichtigung bei Fehlern aus |
| `node scripts/restore-aliases.mjs aliases.json --dry-run` | Zeigt, welche Korrekturen zurückgespielt würden |
| `node scripts/restore-aliases.mjs aliases.json` | Spielt die Korrekturen zurück. Danach im Website-Repo `node scripts/listens.mjs clean` ausführen |
| `node scripts/backup-aliases.mjs --out aliases.json` | Sichert nur die Korrekturen |
| `node scripts/restore-reviewed.mjs reviewed.json --dry-run` | Zeigt, welche als richtig markierten Songs auf der Website fehlen und zurückgespielt würden |
| `node scripts/restore-reviewed.mjs reviewed.json` | Spielt fehlende „Looks right“-Markierungen zurück (entfernt keine) |
| `node scripts/backup-reviewed.mjs --out reviewed.json` | Sichert nur die als richtig markierten Songs |
| `node scripts/check-shrink.mjs <alt.json> <neu.json>` | Prüft, ob ein neues Backup zu viele Einträge verloren hat |
| `git log -- listens.json` | Listet ältere Backup-Versionen auf |
| `git show <Commit>:listens.json > alt.json` | Holt eine ältere Version als Datei |

Plays aus dem Backup wieder einspielen (im Website-Repo):

```powershell
node scripts/import-lastfm.mjs ..\listening-history\listens.json
```

## Website (Repo `mikubeam.de`)

| Befehl | Was er tut |
|---|---|
| `npm install` | Installiert die Abhängigkeiten (einmalig) |
| `npm test` | Führt die lokale Sicherheits-Testsuite (`tests/security.test.mjs`) aus |
| `npx wrangler dev` | Startet die Website lokal unter `http://127.0.0.1:8787` |
| `npx wrangler dev --test-scheduled` | Startet sie lokal, den Cron-Job dann mit `http://127.0.0.1:8787/__scheduled` auslösen |
| `npm run assets` | Lädt Schriften, Icons und Avatar neu herunter |
| `npm run banner` | Baut das Vorschaubild `public/banner.jpg` neu |
| `git push` | Deployt automatisch (Workers Builds) |
| `git commit --allow-empty -m "Trigger a new build"` und dann `git push` | Startet einen neuen Build, falls Cloudflare keinen gestartet hat |
| `npx wrangler deploy` | Deployt von Hand |
| `npx wrangler tail` | Zeigt die Live-Logs des Workers im Terminal (alternativ im Dashboard unter Workers & Pages → mikubeam-de → Logs) |
| `https://mikubeam.de/admin` | Verwaltung (Passkey): Zugriff, Statustext, Privatsphäre, Sofort aktualisieren, Passkeys, Sitzungen |
| `https://mikubeam.de/admin/covers` | Cover von Hand setzen, „kein Cover“ oder neu suchen lassen |
| `https://mikubeam.de/admin/recaps` | Wochen-/Monatsrückblick ansehen und von Hand an Discord senden |

### Secrets (Cloudflare)

Jeweils mit `npx wrangler secret put <NAME>` setzen. Der Befehl fragt den Wert ab. Alternativ im Dashboard unter Settings → Variables and Secrets.

| Secret | Wofür |
|---|---|
| `SCROBBLE_TOKEN` | Scrobbler-Apps (nur Scrobbling / `import-lastfm.mjs`) |
| `MUSIC_ADMIN_TOKEN` | Hörverlauf-Skripte (`tools\*`, `scripts\*`) und Backups (`listening-history`) |
| `PRESENCE_TOKEN` | discord-presence (Status, Cover-Rückmeldung) |
| `DISCORD_WEBHOOK_URL` | Scrobble-Wächter, Wochenrückblick und Passkey-Reset-Links |
| `AUTH_SETUP_TOKEN` | Login: ersten Passkey einrichten, Notfall-Zugang (mind. 16 Zeichen, z. B. aus `node -e "console.log(crypto.randomBytes(32).toString('base64url'))"`) |
| `YOUTUBE_API_KEY` | Cover-Suche über YouTube als letzte Möglichkeit |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | LIVE-Button |
| `GITHUB_TOKEN` | Projekt-Infos von GitHub (höheres Limit) |

`npx wrangler secret list` zeigt, welche Secrets gesetzt sind (ohne die Werte).

## Transit

Nach einem GTFS-Import (`node scripts/import-gtfs.mjs`) erzeugt `node scripts/build-transit-paths.mjs` die getracten Straßen-/Schienenpfade und Straßenschild-Pins in `src/transit-paths.json` (feste Version von [Open GTA 6 Map](https://github.com/fbritoferreira/gta6), CC BY 4.0; optionaler lokaler Ordner mit `locations.json`, `roads.json` und `rails.json` als Argument). `node scripts/transit-assets.mjs` baut daraus sowie aus `src/transit-*.js` das Browser-Bundle unter `public/generated/transit/` und `src/generated/transit.json` (läuft automatisch in `wrangler.jsonc` vor jedem Deploy).

Handys laden eine kleinere Karte. Nach einer Änderung an `public/leonida-day.webp` neu erzeugen:

```powershell
node -e "require('sharp')('public/leonida-day.webp').resize(3072).webp({quality:82,effort:6}).toFile('public/leonida-day-mobile.webp')"
```

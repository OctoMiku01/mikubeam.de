# mikubeam.de

Persönliche Link-Seite (à la Linktree) als Cloudflare Worker. Die Seite wird serverseitig aus [`config.json`](config.json) gerendert – kein Build-Schritt, kein JavaScript im Browser.

Alle Befehle (Korrekturen, Backups, Deploy, Secrets) stehen gesammelt in [BEFEHLE.md](BEFEHLE.md).

## Lokal starten

```sh
npm install
npm run dev      # http://localhost:8787
```

## Deployen

```sh
npx wrangler login   # einmalig
npm run deploy
```

Danach läuft die Seite unter `https://mikubeam.<dein-account>.workers.dev`. Für die eigene Domain die `routes`-Zeile in [`wrangler.jsonc`](wrangler.jsonc) einkommentieren (die Zone `mikubeam.de` muss dafür in Cloudflare liegen) – oder im Dashboard unter *Worker → Settings → Domains & Routes* hinzufügen.

Alternativ: Repo im Cloudflare-Dashboard unter *Workers & Pages → Create → Import a repository* verbinden, dann deployt jeder Push auf `main` automatisch.

## Konfiguration (`config.json`)

| Feld | Beschreibung |
|---|---|
| `name`, `handle` | Name und Untertitel unter dem Profilbild |
| `bio` | Bio-Text, `\n` für Zeilenumbruch |
| `avatar` | Bild-URL oder Pfad zu einer Datei in `public/` (z. B. `/avatar.png`) |
| `meta.title`, `meta.description`, `meta.lang` | Browser-Titel und Vorschau in Discord/Twitter etc. |
| `meta.siteName` | Kleine Zeile über dem Titel im Embed |
| `meta.image` | Großes Banner-Bild im Embed (ideal 1200×630). Leer = Avatar als kleines Vorschaubild |
| `meta.themeColor` | Farbe des Embed-Balkens. Leer = `theme.accent` |
| `theme.text` | Textfarbe |
| `theme.accent` | Akzentfarbe (Avatar-Rand, Hover, hervorgehobene Buttons) |
| `theme.buttonStyle` | `glass`, `solid` oder `outline` |
| `theme.radius` | Ecken-Rundung der Buttons, z. B. `14px` oder `999px` |
| `theme.font` | Google-Fonts-Name (z. B. `Inter`, `Poppins`) oder `system` |
| `animation.loader` | Lade-Overlay mit drehendem Ring um den Avatar (`true`/`false`) |
| `animation.entrance` | Elemente nacheinander einblenden (`true`/`false`, `false` schaltet auch den Loader ab) |
| `animation.minDuration` | Mindestanzeigedauer des Loaders in ms, damit er nicht nur kurz aufblitzt |
| `animation.maxDuration` | Spätestens nach so vielen ms verschwindet der Loader; ein noch ladender Hintergrund blendet danach ein |
| `background.color` | Grundfarbe |
| `background.gradient` | CSS-Verlauf, wird genutzt wenn kein Bild gesetzt ist |
| `background.image` | Hintergrundbild (URL oder `/bg.jpg` aus `public/`) |
| `background.blur` | Weichzeichner in px fürs Hintergrundbild |
| `background.dim` | Abdunkelung `0`–`1` für bessere Lesbarkeit |
| `socials` | Icon-Reihe unter der Bio: `{ "icon", "url", "label" }` |
| `links` | Buttons: `{ "label", "url", "icon", "description", "highlight" }` oder Zwischenüberschrift `{ "type": "header", "label" }` |
| `footer` | Text ganz unten (optional); daneben steht immer der Link zur Datenschutzerklärung |
| `privacy` | Verantwortlicher für die Datenschutzerklärung unter `/datenschutz`: `{ "name", "contact" }` (eine E-Mail-Adresse wird zum Link). Der Text steht in [`src/privacy.js`](src/privacy.js) und beschreibt, was die Seite technisch tut – bei neuen Funktionen, die Besucherdaten betreffen, mit anpassen (und `PRIVACY_UPDATED` in `src/worker.js`) |
| `themes` | Farbwähler oben rechts: `[{ "name", "accent" }]`, der erste ist der Standard. Die Wahl merkt sich der Browser des Besuchers. Die Textfarbe auf Akzent-Buttons wird automatisch passend gewählt (dunkel auf Gelb) |
| `easterEgg` | `true`: Konami-Code (↑ ↑ ↓ ↓ ← → ← → B A) oder dreimal schnell auf den Avatar klicken → Lauch-Regen mit kurzer Melodie (per Web Audio erzeugt, keine Sounddatei) |
| `counter` | `true`: Besucherzähler im Retro-Stil auf der Startseite (siehe unten) |

### „Jetzt gerade“-Box

`"now": { "twitch": "<login>", "music": true }` zeigt unter den Social-Icons:

- **Twitch:** roter LIVE-Button mit Titel, Spiel und Zuschauern, solange gestreamt wird. Braucht die Secrets `TWITCH_CLIENT_ID` und `TWITCH_CLIENT_SECRET` (App auf [dev.twitch.tv/console](https://dev.twitch.tv/console)).
- **Musik:** `"music": true` zeigt „Listening to“ mit Cover, sonst immer den zuletzt gehörten Song als „Last listened · … ago“. Last.fm wird dafür nicht mehr gebraucht (die API ist seit 01.12.2026 nur noch mit Pro-Abo nutzbar): Die Scrobbler-Apps schicken jeden Song direkt an die Website, über eine kleine ListenBrainz-kompatible Schnittstelle. Braucht das Secret `SCROBBLE_TOKEN` (lange Zufallszeichenfolge) und D1:
  - *Pano Scrobbler* (Android): zusätzliches Konto vom Typ ListenBrainz mit eigener API-URL `https://mikubeam.de/` (mit Schrägstrich am Ende), Token = `SCROBBLE_TOKEN`. Die App prüft das Token über `GET /1/validate-token`.
  - *Web Scrobbler* (Browser, z. B. YouTube Music): in den Optionen bei ListenBrainz die eigene URL `https://mikubeam.de/1/submit-listens`, Token = `SCROBBLE_TOKEN`.
  - Beide Apps können parallel weiter an Last.fm scrobbeln, dafür braucht man keinen API-Schlüssel.

  `POST /1/submit-listens` nimmt `playing_now` (Song beginnt) und `single`/`import` (Song zählt als gehört) an. Der aktuelle Song steht in der D1-Tabelle `nowplaying` und gilt bis zu seinem Ende plus 1 Minute als laufend (ohne bekannte Länge 8 Minuten); jeder gehörte Song landet in der Tabelle `listens`. Beide Tabellen legt der Worker selbst an. Die Songs verlinken auf YouTube: direkt aufs Video, wenn der Scrobbler mitschickt, wo der Song lief (Web Scrobbler auf YouTube oder YouTube Music sendet `origin_url`), sonst auf eine YouTube-Suche nach Künstler und Titel (Pano Scrobbler schickt keinen Link). Cover schicken die Apps nicht mit: Der Worker sucht über iTunes und Deezer. Kennen beide den Song nicht und kam er mit YouTube-Link (Web Scrobbler), nimmt er das Vorschaubild dieses Videos (`i.ytimg.com/vi/<ID>/mqdefault.jpg`) – ganz ohne YouTube-API. Nur sonst sucht er zuletzt – mit dem optionalen Secret `YOUTUBE_API_KEY` (YouTube Data API v3, ca. 100 Suchen/Tag frei) – auf YouTube, wo „Künstler – Topic“-Videos bevorzugt werden. YouTube-Vorschaubilder (16:9) werden auf das Quadrat in der Mitte zugeschnitten, wo bei Topic-Videos das Album-Cover sitzt. Die Suche startet schon, wenn ein neuer Song gemeldet wird. Jedes Ergebnis wird dauerhaft in der D1-Tabelle `covers` gespeichert, sodass jeder Song nur einmal gesucht wird (davor sitzt der Cloudflare-Cache, damit wiederholte Aufrufe nicht einmal die Datenbank fragen). „Kein Cover gefunden“ wird nach 30 Tagen neu gesucht, jeder Eintrag nach einem Jahr gelöscht. YouTube wird nur gefragt, wenn Deezer geantwortet hat und den Song nicht kennt und iTunes ihn ebenfalls nicht kennt oder gerade sperrt (iTunes antwortet dem Worker fast immer mit HTTP 429/403, weil sich Workers ausgehende IP-Adressen teilen – darauf zu warten, könnte ewig dauern); ist Deezer gestört, wird nach 10 Minuten erneut versucht. Weil auch das YouTube-Ergebnis gespeichert wird, kostet jeder Song höchstens eine Suche. Ist das YouTube-Kontingent aufgebraucht, merkt sich der Worker das in der Tabelle `flags` und fragt YouTube erst nach dem Reset um Mitternacht pazifischer Zeit wieder.
- **Discord:** `"discord": true` zeigt „Playing · 1 h 20 min“ mit Spiele-Icon für jedes Spiel im Discord-Status (höchstens 3; das gerade gestreamte Spiel steht schon in der LIVE-Zeile und wird ausgelassen). Die Daten schickt das Desktop-Programm [discord-presence](https://github.com/OctoMiku01/discord-presence) per `POST /api/presence` und legt sie in D1 ab (Tabelle `presence`, wird automatisch angelegt). Das Programm wiederholt den Stand jede Minute; ist der letzte älter als 3 Minuten (PC aus, Programm beendet), gilt das Spiel als beendet. Wie beim Song bleibt dann das zuletzt gespielte Spiel als „Last played · … ago“ stehen (nur Name, Details und Icon). Braucht das Secret `PRESENCE_TOKEN` – eine lange Zufallszeichenfolge, die auch in der `config.json` des Programms steht. Spiele-Icons laufen wie Cover über `/cover`. Für den Song im Discord-Status fragt das Programm `GET /api/now-playing` und für das Cover `GET /api/cover?artist=…&track=…` (beide nur mit demselben Token) – dieselbe Suche und derselbe Cache wie in der Box, damit niemand Fremdes das YouTube-Kontingent aufbraucht.
- **Cover vom Desktop-Programm:** iTunes drosselt die Anfragen des Workers gelegentlich (HTTP 403/429 in den Workers Logs, weil sich Workers ausgehende IP-Adressen teilen). Findet discord-presence dann selbst ein Cover, meldet es das per `POST /api/cover` (`{ artist, track, url }`, Token `PRESENCE_TOKEN`). Übernommen werden nur iTunes- und Deezer-Bilder und nur, wenn der Song noch kein Cover hat; gespeichert wird wie ein Suchergebnis (D1 und Cache), die Seite zeigt es also sofort. Die Logs sind über `observability` in `wrangler.jsonc` eingeschaltet (Dashboard → Workers & Pages → mikubeam-de → Observability).
- **Cover nachholen (Cron):** Alle 5 Minuten (`triggers.crons` in `wrangler.jsonc`) sucht der Worker Songs nach, für die noch kein Ergebnis gespeichert ist – meist, weil iTunes und Deezer den Worker gerade gedrosselt haben und kein Desktop-Programm lief: zuerst den gerade laufenden Song, dann die zuletzt gehörten der letzten 3 Tage, höchstens 3 pro Lauf mit 3 s Pause. Das Ergebnis steht in den Workers Logs („Cover catch-up: …“). Steht für einen Song noch ein Fehlschlag im Cache, schaut der Worker in D1 nach, ob das Cover inzwischen da ist (vom Cron-Job oder vom Desktop-Programm, auch über ein anderes Cloudflare-Rechenzentrum), sodass es sofort erscheint. Ältere Songs (etwa die importierte Historie) bleiben außen vor: Sie erscheinen nur in den Top-Listen, die selbst suchen, und würden sonst das YouTube-Kontingent aufbrauchen. Lokal testen: `wrangler dev --test-scheduled`, dann `/__scheduled` aufrufen.
- **Scrobble-Wächter (`src/watchdog.js`):** Der Cron-Job prüft alle 5 Minuten, ob noch Songs ankommen. Kommt 48 Stunden lang kein Scrobble (App abgemeldet, Token geändert …), schickt er einmal eine Warnung an einen Discord-Webhook und eine Entwarnung, sobald wieder Songs eintreffen. Dafür braucht es das Secret `DISCORD_WEBHOOK_URL` (Discord-Kanal → Einstellungen → Integrationen → Webhooks → Neuer Webhook → URL kopieren; dann `npx wrangler secret put DISCORD_WEBHOOK_URL` oder im Dashboard unter Settings → Variables and Secrets); ohne Secret ist der Wächter aus. Pro Lauf kostet er eine kleine D1-Abfrage, gesendet wird nur bei einer Lücke.
- **Wochenrückblick in Discord (`src/weekly.js`):** Sonntags ab 20 Uhr (Berliner Zeit) schickt der Cron-Job einmal eine Nachricht an denselben Webhook: Plays, Hörzeit, Songs und Künstler der Woche (Montag 0 Uhr bis jetzt), Vergleich zur Vorwoche, Serie, Top 3 Songs und Künstler, neu entdeckte Songs und Künstler, Link auf `/music`. In der Woche mit dem 1. Januar kommt der Link auf den Jahresrückblick des alten Jahres dazu. Gesendet wird einmal pro Woche (Flag `weekly-recap` in der Tabelle `flags`); scheitert der Webhook, versucht es der nächste Lauf erneut. An anderen Tagen fragt der Rückblick D1 gar nicht ab. Dazu kommt „🔍 To check“: wie viele der in dieser Woche **neu** gehörten Songs falsch zerlegt aussehen (dieselben Prüfungen wie `listens.mjs suspicious`, aus `src/suspicious.js`, ohne als richtig markierte Songs). Nur die Prüfungen pro Song laufen – die mit dem ganzen Verlauf vergleichenden kosten zu viel CPU –, die Zahl kann also etwas kleiner sein als im Skript. Weil schon das Übersetzen der Suchmuster etwa 5 ms der 10 ms CPU kostet, zählt ein eigener Cron-Lauf ab 19:50 und speichert die Zahl (Flag `weekly-check:<Montag>`); bricht er ab, geht der Rückblick ohne die Zeile raus.
- **Serie auf der Startseite:** Unter „Top songs this week“ steht ab 2 Tagen „🔥 13 days in a row“ – Tage in Folge mit Musik, gezählt ab heute (oder ab gestern, solange heute noch nichts lief), höchstens ein Jahr zurück, 10 Minuten gecacht.

- **Top-Songs:** `"topSongs": 5` (höchstens 10, `0` = aus) zeigt unten auf der Startseite „Top songs this week“ – die meistgehörten Songs der letzten 7 Tage aus der Tabelle `listens` mit Cover und Anzahl der Wiedergaben. Die Cover kommen aus derselben Suche wie in der Box.
- **Top-Spiele:** `"topGames": 5` (höchstens 10, `0` = aus; braucht `"discord": true`) zeigt darunter „Top games this week“ – die meistgespielten Spiele der letzten 7 Tage mit Icon und Spielzeit. Die Spielzeit zählt die Website selbst aus den minütlichen Meldungen des Programms (D1-Tabelle `playtime`, pro Tag und Spiel, wird nach 30 Tagen gelöscht). Lücken über 3 Minuten (PC aus) zählen nicht mit, Spiele unter einer Minute erscheinen nicht.
- **Musik-Statistik (`/music`):** eigene Seite mit Zeiträumen 7 Tage / 30 Tage / 12 Monate / Gesamt (`?range=week|month|year|all`): Wiedergaben, Hörzeit (bei Songs ohne bekannte Länge geschätzt), Anzahl Songs und Künstler, Balken „Plays per day/month“ und „Time of day“ sowie eine Heatmap Wochentag × Stunde „Day and hour“ (Ortszeit Berlin), Top 10 Songs und Künstler (Künstlerbild = Cover ihres meistgehörten Songs) mit Trends gegenüber dem vorherigen gleich langen Zeitraum (▲/▼ Plätze, „NEW“ = in diesem Zeitraum zum ersten Mal gehört, ▲ ohne Zahl = vorher nicht unter den Top 100; nur bei 7 Tagen, 30 Tagen und 12 Monaten und nur, wenn der Verlauf den vorherigen Zeitraum ganz abdeckt) sowie die letzten 30 Wiedergaben. Die Zahlen werden je nach Zeitraum 5–60 Minuten gecacht. Alle Cover der Seite kommen mit einer einzigen D1-Abfrage; höchstens 6 fehlende werden pro Aufruf gesucht (der Rest folgt bei späteren Aufrufen), damit die Seite unter dem Limit von 50 Unteranfragen bleibt. Die Startseite verlinkt sie unter „Top songs this week“.
- **Jahresrückblick (`/music/2026`):** pro Kalenderjahr (Ortszeit Berlin) Wiedergaben, Hörzeit, Songs, Künstler; Highlights (stärkster Monat und Tag, längste Serie an Tagen mit Musik, Tage mit Musik, Lieblingsstunde und -wochentag); „On repeat“ (Song mit den meisten Wiedergaben an einem Tag) und der erste Song des Jahres; Balken pro Monat und Wochentag, Heatmap Wochentag × Stunde; Top 10 Songs und Künstler; „Song of the month“. Beginnt der Verlauf erst im Lauf des Jahres, steht das als Hinweis da. `/music` verlinkt jedes Jahr ab dem ersten Scrobble („✦ 2026 in review“), auf der Jahresseite gibt es bei mehreren Jahren Tabs. Alles kommt mit einem einzigen D1-Batch; das laufende Jahr wird 1 Stunde gecacht, vergangene Jahre 1 Tag (nach einem Import älterer Daten also bis zu einen Tag Verzögerung).
- **Last.fm-Historie importieren:** `scripts/import-lastfm.mjs` liest einen Last.fm-Scrobble-Export (XML mit `<track>`-Einträgen) und schickt ihn in Paketen über `POST /1/submit-listens` (`listen_type: "import"`) an die Website: `$env:SCROBBLE_TOKEN = "…"; node scripts/import-lastfm.mjs export.xml` (`--url` für einen anderen Server, `--dry-run` zählt nur). Ein Song wird nicht gespeichert, wenn derselbe Song innerhalb von ±2 Minuten schon eingetragen ist – Überschneidungen mit bereits gemeldeten Songs und ein doppelter Import schaden also nicht. Das Skript liest auch Backups (siehe unten) und ListenBrainz-Exporte (JSON).
- **Hörverlauf sichern:** Seit Last.fm weg ist, ist die D1-Tabelle `listens` die einzige Kopie aller Wiedergaben. `$env:SCROBBLE_TOKEN = "…"; node scripts/backup-listens.mjs` lädt sie komplett herunter und speichert sie als `listens-JJJJ-MM-TT.json` (`--out` für einen anderen Pfad, z. B. auf Google Drive; `--url` für einen anderen Server). Die Datei enthält alles, auch Songlänge und YouTube-Link, im ListenBrainz-Format, und lässt sich mit `node scripts/import-lastfm.mjs listens-….json` wieder einspielen. Das Skript liest über `GET /1/user/mikubeam/listens?count=&max_ts=&min_ts=` (wie bei ListenBrainz, höchstens 1000 pro Abruf, neueste zuerst), anders als dort aber nur mit `SCROBBLE_TOKEN`. Backups im Repo-Ordner ignoriert git.
- **Schreibweisen und Korrekturen:** Gezählt wird jeder Song unter einem bereinigten Namen (`src/normalize.js`): Gastkünstler fallen aus dem Künstler (`d0tc0mmie & Kasane Teto`, `livetune feat. 初音ミク`, `kz,八王子P` → Hauptkünstler), `(feat. …)` / `(mit …)` / `(with …)` aus dem Titel, und „Japanisch - Englisch“-Titel (YouTube Music am Handy, z. B. `ロンリーバグ - Lonely Bug`) zählen unter dem englischen Teil, den der Browser schickt. Dazu kommen eigene Korrekturen (D1-Tabelle `aliases`). Der Name, wie er gesendet wurde, bleibt in `raw_artist`/`raw_track` erhalten (die Spalten legt der Worker bei Bedarf selbst an); Backups enthalten diese Originale. Verwaltung mit `$env:SCROBBLE_TOKEN = "…"; node scripts/listens.mjs …`:
  - `find <text>` – Scrobbles suchen (mit ID), `delete <id> … --yes` – löschen (ohne `--yes` nur anzeigen)
  - `rename-artist <Künstler> <neuer Name>`, `rename-song <Künstler> <Titel> <neuer Titel> [--artist <neuer Künstler>]` – gilt auch für künftige Scrobbles; z. B. vertauschte Felder aus YouTube-Videotiteln
  - `aliases` – Korrekturen anzeigen, `unalias <Künstler> [<Titel>]` – zurücknehmen
  - `suspicious [--all]` – listet Songs, die die Scrobbler aus einem YouTube-Videotitel wohl falsch zerlegt haben (Titel nur „Cover“/„オリジナル“, Kanalname als Künstler, „Titel / Künstler“ im Künstlerfeld, Tags wie [60fps], 【初音ミク】 oder MV), mit Grund und einem passenden `rename-song`-Befehl; `<real artist>` muss man selbst ausfüllen. Standardmäßig die 40 meistgespielten, mit `--all` alle. Mit `--lookup` kommen Vorschläge aus VocaDB und MusicBrainz dazu (siehe unten).
  - `lookup <Künstler> <Titel>` – schlägt einen Song in VocaDB und MusicBrainz nach und zeigt Vorschläge samt `rename-song`-Befehl.
  - `mark-ok <Künstler> <Titel>` – ein Song sieht falsch zerlegt aus, ist aber richtig (z. B. „ByTheWay Sato – Adachi Rei“): `suspicious` und der Wochenrückblick lassen ihn ab jetzt weg (D1-Tabelle `reviewed`, über `/1/admin/reviewed`). `unmark-ok <Künstler> <Titel>` nimmt die Markierung zurück, `marked-ok` listet alle.
  - `clean [--dry-run]` – Regeln und Korrekturen auf den ganzen Verlauf anwenden (einmal nach dem Update, danach automatisch nach jeder Korrektur); entfernt dabei auch Doppelte (gleicher Song innerhalb von ±2 Minuten, z. B. von Handy und PC).
  Die Rechenarbeit macht das Skript; der Worker liest und schreibt über `/1/admin/…` nur Zeilen (nur mit `SCROBBLE_TOKEN`). Beim Umbenennen wird ein gespeichertes Cover mitgenommen, es entsteht also keine neue Suche. Die Seiten zeigen Änderungen, sobald ihr Cache abläuft (bis zu 1 Stunde, vergangene Jahresrückblicke bis zu 1 Tag).
- **Korrekturen im Browser:** `$env:SCROBBLE_TOKEN = "…"; node scripts/fix-ui.mjs` startet eine lokale Seite (nur `127.0.0.1`, Standard-Port 5178, öffnet sich im Standardbrowser; `--port`, `--url` für einen anderen Server, `--no-open`) mit denselben Funktionen wie `listens.mjs`, aber mit Formularen statt kopierter Befehle:
  - **Suspicious songs** – die Liste von `suspicious` (Schalter für `--all`) mit Gründen und gesendeten Namen; die Felder für neuen Künstler und Titel sind mit dem Vorschlag vorausgefüllt, ein orangefarbenes Feld heißt „echter Künstler unbekannt“. „Save“ = `rename-song` (bzw. `rename-artist`, wenn „for every song“ angehakt ist) inklusive anschließendem `clean`; „Skip / hide“ blendet einen Song aus, bis der Server beendet wird.
  - **Looks right** – wie `mark-ok`: der Song bleibt dauerhaft weg (anders als „Skip / hide“, das nur bis zum Beenden des Servers gilt); zurücknehmen unter **Corrections → Marked as right**.
  - **Look up / Look up all** – Vorschläge aus VocaDB und MusicBrainz für einen bzw. alle angezeigten Songs; „Use“ (oder „Use original title“) füllt die Felder, gespeichert wird erst mit „Save“.
  - **Search** – wie `find`, pro Song umbenennen (auch mit „Look up“), einzelne Wiedergaben löschen (mit Rückfrage).
  - **Corrections** – die Korrekturen mit Filter; „Remove“ = `unalias` + `clean`.
  - **Clean history** – erst Vorschau (`clean --dry-run`), dann nach Bestätigung `clean`.
  Der Token bleibt im Node-Prozess: Die Seite spricht nur mit kleinen JSON-Endpunkten des lokalen Servers, die die Admin-API aufrufen. Gegen andere Websites (CSRF, DNS-Rebinding) antworten diese nur bei passendem `Host` (`127.0.0.1`/`localhost` mit Port), einem bei jedem Start neu erzeugten Geheimnis, das nur in der Seite steht, und `POST` mit `content-type: application/json`. Die Logik teilen sich beide Skripte in `scripts/lib/listens-core.mjs`; Änderungen laufen nacheinander, weil jede mit einem `clean` über den ganzen Verlauf endet.
- **Vorschläge aus VocaDB und MusicBrainz (`scripts/lib/song-lookup.mjs`):** Zuerst VocaDB (Datenbank für Vocaloid & Co.) über das YouTube-Video, von dem der Song gescrobbelt wurde – das ist ein exakter Treffer; ist das Video nur ein PV oder Cover, wird das Original vorgeschlagen. Ohne Video sucht es VocaDB nach dem Titel (auch Teile wie „Rolling Girl“ und „ローリンガール“ aus „Rolling Girl (ローリンガール)“) und bewertet Titel und bekannten Künstler; wird der bekannte Künstler im Song genannt (z. B. Ado als Sängerin), bleibt er der Künstler und der Produzent steht als Hinweis dabei. VocaDB liefert die englischen Namen (wie die Anzeigesprache „Englisch“ auf vocadb.net, z. B. „HSP – Returning“ statt „鼻そうめんP – 還ル“; ohne englischen Namen den romanisierten oder originalen), der Originaltitel steht als Alternative dabei. Findet VocaDB nichts, fragt es MusicBrainz. Beide brauchen kein Konto; das Skript stellt sich mit `mikubeam-listens/1.0 ( https://github.com/OctoMiku01/mikubeam.de )` vor und schickt höchstens etwa eine Anfrage pro Sekunde und Dienst. Antworten liegen 30 Tage (nichts gefunden: 7 Tage) in `scripts/.cache/song-lookup.json` (nicht in git). Die Video-Links liefert `GET /1/admin/listens` als sechstes Feld; Pano-Scrobbler-Songs vom Handy haben keinen, dort hilft nur die Titelsuche.

Fehlt ein Secret oder ist der Name leer, wird die Zeile einfach weggelassen. Twitch wird 60 s gecacht; die Seite lädt die Box alle 30 s über `/now` nach (pausiert, solange der Tab im Hintergrund ist). Cover laufen über `/cover/…` durch den Worker, damit Besucher nicht direkt Apple, Deezer oder YouTube kontaktieren. Lokal kommen die Secrets in eine `.dev.vars`-Datei.

### Besucherzähler

Gespeichert in Cloudflare D1 (Binding `DB` in [`wrangler.jsonc`](wrangler.jsonc)). Die Datenbank `mikubeam-de` wurde im Cloudflare-Dashboard angelegt (ID steht in `wrangler.jsonc`), die Tabelle erstellt der Worker beim ersten Aufruf. Gezählt werden nur Aufrufe der Startseite aus echten Browsern – Link-Vorschauen (Discord, X, …), Crawler und Skripte nicht. Gespeichert wird nur die Zahl, nichts über die Besucher. Antwortet die Datenbank nicht innerhalb von 1,5 s, erscheint die Seite ohne Zähler. Lokal (`npm run dev`) zählt eine eigene SQLite-Datei unter `.wrangler/`.

### Projekt-Infos von GitHub

Zeigt ein Link auf ein GitHub-Repo (`https://github.com/Owner/Repo`), holt der Worker automatisch die neueste Version pro Minecraft-Version, Sterne und Downloads (ohne `-sources.jar`) und zeigt sie unter der Beschreibung, z. B. `v0.5.7 · MC 26.3` `v0.4.17 · MC 26.2` `★ 1` `↓ 56`.

- Die MC-Version kommt aus dem Release-Tag (`v0.5.7-26.3`), sonst aus dem Release-Namen („… Minecraft 26.3“ / „… for 26.3“) oder dem Dateinamen (`mc26.3`). Pre-Releases zählen nur bei den Downloads.
- `"repo": "Owner/Repo"` am Link setzt das Repo von Hand, `"stats": false` schaltet die Zeile ab.
- Die Daten werden im Cloudflare-Cache gehalten und höchstens einmal pro Stunde im Hintergrund aktualisiert. Ist GitHub nicht erreichbar, bleiben die letzten Werte (bis zu 7 Tage) stehen, ganz ohne Daten wird die Zeile einfach weggelassen.
- **Unterseite `/mods`:** Alle Links mit GitHub-Repo als Karten, gruppiert nach den Zwischenüberschriften aus `links`. Pro Mod: Beschreibung (aus der Config, sonst die Repo-Beschreibung), Downloads, Sterne, letztes Update, Lizenz und pro Minecraft-Version ein Download-Button direkt zur `.jar` des neuesten Releases (ohne `-sources`/`-javadoc`/`-dev`).
- **„What's new“:** Jede Mod-Karte auf `/mods` hat aufklappbare Release-Notes des neuesten Releases (die neueste MC-Version, außer eine andere ist mehr als einen Tag jünger). Das Markdown von GitHub wird sicher umgewandelt ([`src/markdown.js`](src/markdown.js)): HTML wird maskiert, nur Überschriften, Listen, Fett/Kursiv, Code und http(s)-Links werden erzeugt.
- **Feed `/feed.xml`:** Atom-Feed mit den letzten 30 Releases aller Mods, neueste zuerst – für RSS-Reader. Auf `/mods` verlinkt und im Seitenkopf angemeldet, sodass Reader ihn automatisch finden.
- **Token (empfohlen):** Ohne Anmeldung erlaubt GitHub nur 60 Anfragen pro Stunde, und die teilen sich alle Worker auf derselben Cloudflare-IP. Einen [Fine-grained Token](https://github.com/settings/personal-access-tokens/new) mit „Public repositories (read-only)“ und ohne weitere Rechte anlegen und im Cloudflare-Dashboard unter *Worker → Settings → Variables and Secrets* als Secret `GITHUB_TOKEN` eintragen. Lokal geht das über eine `.dev.vars`-Datei mit `GITHUB_TOKEN=…`.

### Keine externen Dienste

Beim Build lädt [`scripts/assets.mjs`](scripts/assets.mjs) die Schrift (`theme.font` + Zähler-Schrift VT323) von Google Fonts, alle Marken-Icons von Simple Icons und einen Avatar mit `https://`-URL herunter und legt sie unter `public/generated/` ab (nicht im Repo). Die Seite verweist nur auf diese lokalen Kopien – Besucher kontaktieren also weder Google noch simpleicons.org oder GitHub. Album-Cover und alle API-Daten laufen ebenfalls über den Worker. Von Hand: `npm run assets`.

### Icons

- **Marken-Icons**: jeder Slug von [simpleicons.org](https://simpleicons.org), z. B. `github`, `discord`, `youtube`, `twitch`, `x`, `bluesky`, `instagram`, `tiktok`, `modrinth`, `curseforge`, `kofi`, `steam`
- **Eingebaut**: `mail`, `link`, `globe`, `heart`
- **Eigenes Bild**: URL oder Pfad wie `/icons/foo.png` oder `/icons/foo.svg`
  - SVGs werden automatisch in der Textfarbe eingefärbt (wie die Marken-Icons), andere Formate behalten ihre Farben.
  - Mit `"tint": false` behält ein SVG seine Originalfarben, mit `"tint": true` wird auch ein PNG eingefärbt (es zählt nur die Form, also die nicht-transparenten Pixel).
  - Einfärben klappt nur mit Dateien aus `public/` (oder Servern, die CORS erlauben) – fremde Bilder wie Favicons bleiben sonst leer.
- **Favicon einer Website**: `https://www.google.com/s2/favicons?domain=example.com&sz=64`

### Eigene Bilder

Favicon: `public/favicon.png` (192 px) und `public/apple-touch-icon.png` (180 px, für iOS), `/favicon.ico` leitet auf `favicon.png` um. Embed-Banner: `public/banner.jpg` (1200×630) wird von [`scripts/banner.mjs`](scripts/banner.mjs) automatisch aus `config.json` erzeugt (Titel, `meta.siteName`, Bio, Avatar, Hintergrundbild, Akzentfarbe, Schrift) – vor jedem `npm run dev` und `npm run deploy`, oder von Hand mit `npm run banner`. Braucht beim Erzeugen Internet (Schrift von Google Fonts, Avatar-URL). Die Bild-URL im Embed bekommt eine Prüfsumme der Config angehängt (`?v=…`), damit Discord nach Änderungen das neue Bild lädt.

Dateien einfach in `public/` legen (z. B. `public/avatar.png`, `public/bg.jpg`) und in der Config mit `/avatar.png` bzw. `/bg.jpg` referenzieren.

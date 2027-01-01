// Pages of the owner login: /login, /login/reset and /admin. The logic lives in auth.js; these
// builders return page objects for renderPage() in worker.js. Everything here is in German, as only
// the owner ever sees it. ui = { config, esc, renderIcon, renderFooter }.

// Shared browser code: base64url helpers, the JSON calls to /auth/* and both passkey ceremonies.
const CLIENT = `
const b64 = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, ""),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
};
async function api(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Fehler " + res.status);
  return data;
}
function say(text, bad) {
  const el = document.getElementById("msg");
  el.textContent = text;
  el.classList.toggle("bad", !!bad);
}
function why(err) {
  if (err?.name === "NotAllowedError") return "Abgebrochen oder Zeit abgelaufen.";
  if (err?.name === "InvalidStateError") return "Dieser Passkey ist schon eingetragen.";
  return err?.message || String(err);
}
async function busy(button, task) {
  button.disabled = true;
  try { await task(); } catch (err) { say(why(err), true); } finally { button.disabled = false; }
}
async function passkeyLogin(next) {
  const opts = await api("/auth/login/options");
  opts.challenge = b64.dec(opts.challenge);
  opts.allowCredentials = opts.allowCredentials.map((c) => ({ ...c, id: b64.dec(c.id) }));
  const cred = await navigator.credentials.get({ publicKey: opts });
  const r = cred.response;
  return api("/auth/login/verify", {
    id: cred.id, next,
    clientDataJSON: b64.enc(r.clientDataJSON),
    authenticatorData: b64.enc(r.authenticatorData),
    signature: b64.enc(r.signature),
  });
}
async function passkeyRegister(extra) {
  const opts = await api("/auth/register/options");
  opts.challenge = b64.dec(opts.challenge);
  opts.user.id = b64.dec(opts.user.id);
  opts.excludeCredentials = opts.excludeCredentials.map((c) => ({ ...c, id: b64.dec(c.id) }));
  const cred = await navigator.credentials.create({ publicKey: opts });
  const r = cred.response;
  return api("/auth/register/verify", {
    id: cred.id, ...extra,
    clientDataJSON: b64.enc(r.clientDataJSON),
    attestationObject: b64.enc(r.attestationObject),
    transports: r.getTransports ? r.getTransports() : [],
  });
}
const supported = !!window.PublicKeyCredential;
if (!supported) say("Dieser Browser unterstützt keine Passkeys.", true);
`;

const STYLE = `
  .auth { width: 100%; display: flex; flex-direction: column; gap: 16px; margin-top: 18px; text-align: left; }
  .auth-card {
    position: relative;
    padding: 20px 24px; border-radius: var(--radius-lg);
    background: var(--glass-sheen), var(--surface); border: 0;
    box-shadow: var(--shadow-card);
    -webkit-backdrop-filter: var(--blur); backdrop-filter: var(--blur);
  }
  .auth-card h2 { margin: 0 0 12px; font-size: 1.08rem; font-weight: 700; letter-spacing: -.01em; color: var(--accent); }
  .auth-card p { margin: 8px 0; line-height: 1.5; opacity: .92; }
  .auth-card a:not(.auth-btn) { color: var(--accent); text-underline-offset: 3px; }
  .auth-card a:not(.auth-btn):hover { filter: brightness(1.15); }
  .auth .hint { font-size: .85rem; opacity: .68; }
  .auth-btn {
    font: inherit; font-weight: 600; cursor: pointer; padding: 10px 18px; border-radius: 12px;
    background: linear-gradient(155deg var(--in-oklab), color-mix(in oklab, #ffffff 18%, var(--accent)), var(--accent)); color: var(--accent-ink); border: 0;
    box-shadow: 0 6px 18px color-mix(in oklab, var(--accent) 30%, transparent), inset 0 1px 0 rgba(255, 255, 255, .40);
    transition: transform .2s var(--ease), scale .14s var(--ease), filter .15s ease, background-color .18s ease, box-shadow .2s var(--ease);
  }
  .auth-btn.secondary { background: var(--glass-sheen), rgba(8, 15, 29, .42); color: var(--text); border: 1px solid rgba(255, 255, 255, .20); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .22), 0 4px 12px rgba(0, 0, 0, .18); }
  .auth-btn.danger { background: linear-gradient(160deg var(--in-oklab), rgba(255, 90, 90, .16), rgba(255, 70, 70, .08)); color: #ff9a9a; border: 1px solid rgba(255, 138, 138, .42); box-shadow: inset 0 1px 0 rgba(255, 200, 200, .18); }
  .auth-btn.small { padding: 6px 12px; font-size: .84rem; border-radius: 10px; font-weight: 500; }
  .auth-btn:disabled { opacity: .5; cursor: wait; }
  .auth-btn:hover:not(:disabled) { filter: brightness(1.08); transform: translateY(-1px); }
  .auth-btn:active:not(:disabled) { scale: .97; }
  .auth-btn.secondary:hover:not(:disabled) { background: var(--glass-sheen), var(--surface-hover); border-color: var(--border-accent); filter: none; box-shadow: var(--shadow-pill); }
  .auth-btn.danger:hover:not(:disabled) { background: linear-gradient(160deg var(--in-oklab), rgba(255, 90, 90, .24), rgba(255, 70, 70, .12)); border-color: #ff8a8a; filter: none; }
  .auth input[type=text], .auth input[type=password] {
    font: inherit; color: var(--text); padding: 8px 12px; border-radius: 10px;
    background: rgba(6, 10, 18, .48); border: 1px solid var(--border-strong); min-width: 0;
    transition: border-color .18s ease, background-color .18s ease, box-shadow .18s ease;
  }
  .auth input:focus-visible, .auth textarea:focus-visible, .auth .auth-select:focus-visible {
    outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent);
  }
  .auth input[type=checkbox] { accent-color: var(--accent); width: 18px; height: 18px; margin: 2px 0 0; flex: none; }
  .auth .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  .auth .check { display: flex; gap: 10px; align-items: flex-start; margin: 10px 0; cursor: pointer; }
  .auth .check small { display: block; opacity: .62; font-size: .8rem; }
  .auth fieldset { border: 0; padding: 0; margin: 14px 0 0; }
  .auth fieldset.muted { opacity: .45; }
  .auth legend { font-weight: 600; margin-bottom: 4px; padding: 0; }
  .auth details { margin-top: 12px; }
  .auth summary { cursor: pointer; opacity: .82; }
  .auth summary:hover { color: var(--accent); opacity: 1; }
  .auth-msg { min-height: 1.4em; font-size: .9rem; color: var(--accent); }
  .auth-msg.bad { color: #ff8a8a; }
  .auth-list { list-style: none; margin: 0; padding: 0; }
  .auth-list li { padding: 12px 0; border-top: 1px solid rgba(255, 255, 255, .1); display: flex; gap: 10px; flex-wrap: wrap; align-items: center; justify-content: space-between; }
  .auth-list li:first-child { border-top: 0; }
  .auth-list .meta { font-size: .8rem; opacity: .64; width: 100%; }
  .auth-list form { display: flex; gap: 8px; align-items: center; margin: 0; }
  .auth-list .grow { flex: 1 1 200px; }
  .auth-list .grow input { width: 100%; }
  .auth .tag { font-size: .74rem; font-weight: 600; padding: 2px 9px; border-radius: 999px; background: linear-gradient(160deg var(--in-oklab), color-mix(in oklab, var(--accent) 22%, rgba(255, 255, 255, .10)), color-mix(in oklab, var(--accent) 10%, rgba(0, 0, 0, .28))); border: 1px solid color-mix(in oklab, var(--accent) 46%, rgba(255, 255, 255, .14)); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .20); color: color-mix(in oklab, var(--accent) 42%, var(--text)); }
  .notice {
    position: relative; isolation: isolate; padding: 12px 16px; border-radius: var(--radius);
    background: var(--glass-sheen), color-mix(in oklab, var(--accent) 16%, var(--surface));
    border: 0; box-shadow: var(--shadow-pill);
    -webkit-backdrop-filter: var(--blur-soft); backdrop-filter: var(--blur-soft);
  }
  .notice::before {
    content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 1px;
    background: var(--glass-rim-accent);
    -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    -webkit-mask-composite: xor; mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    mask-composite: exclude; pointer-events: none;
  }
  .notice.bad { background: var(--glass-sheen), rgba(255, 70, 85, .16); }
  .notice.bad::before { background: linear-gradient(142deg var(--in-oklab), rgba(255, 255, 255, .52) 0%, rgba(255, 110, 110, .72) 32%, rgba(255, 90, 90, .20) 62%, rgba(255, 110, 110, .52) 100%); }
  .auth textarea {
    font: inherit; font-size: .9rem; color: var(--text); width: 100%; min-height: 96px; resize: vertical; padding: 8px 12px;
    border-radius: 10px; background: rgba(6, 10, 18, .48); border: 1px solid var(--border-strong);
    transition: border-color .18s ease, background-color .18s ease, box-shadow .18s ease;
  }
  .auth label.block { display: block; font-weight: 600; margin: 14px 0 6px; }
  .auth .auth-select {
    font: inherit; color: var(--text); padding: 7px 10px; border-radius: 10px;
    background: rgba(6, 10, 18, .48); border: 1px solid var(--border-strong); color-scheme: dark;
    transition: border-color .18s ease, background-color .18s ease, box-shadow .18s ease;
  }
  .auth select option { background: #141c2b; }
  .auth .state { font-weight: 600; }
  .auth .state.on { color: var(--accent); }
  .auth a.auth-btn { display: inline-block; text-decoration: none; }
  .auth > .row a.auth-btn { padding: 8px 13px; font-size: .88rem; }
  .auth .out { font-size: .82rem; opacity: .75; }
  .auth .out.bad { color: #ff8a8a; opacity: 1; }
`;

export const page = (ui, { path, title, content, script }) => ({
  path,
  title: `${title} · ${ui.config.meta?.title || ui.config.name}`,
  description: title,
  wide: true,
  lang: "de",
  noindex: true,
  style: STYLE,
  script: CLIENT + script,
  content,
});

export const back = (ui, anim, href = "/", label = null) =>
  `<a class="back" href="${href}"${anim()}>${ui.renderIcon("arrow-left")}${ui.esc(label ?? (ui.config.meta?.title || ui.config.name))}</a>`;

// The "new passkey" block, shown after a setup secret or a reset link was accepted.
const registerBlock = `
  <section class="auth-card" id="register" hidden>
    <h2>Neuen Passkey erstellen</h2>
    <p>Dein Browser oder Passwort-Manager fragt gleich, wo der Passkey gespeichert werden soll.</p>
    <label class="check"><input type="checkbox" id="replace" checked><span>Alle bisherigen Passkeys entfernen<small>Empfohlen, wenn ein Gerät verloren oder gestohlen ist. Alle anderen Sitzungen werden in jedem Fall abgemeldet.</small></span></label>
    <button class="auth-btn" type="button" id="create">Passkey erstellen</button>
  </section>`;

const registerScript = `
document.getElementById("create").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  say("Warte auf den Passkey …");
  const res = await passkeyRegister({ replace: document.getElementById("replace").checked });
  say("Passkey gespeichert – du bist angemeldet.");
  location.href = res.next || "/admin";
}));
`;

export function loginPage(ui, { next, hasPasskeys, discord }) {
  return page(ui, {
    path: "/login",
    title: "Anmelden",
    content: (anim) => {
      const top = `${back(ui, anim)}\n    <h1${anim()}>Anmelden</h1>`;
      const slot = anim();
      return `
    ${top}
    <div class="auth">
      <section class="auth-card"${slot}>
        ${hasPasskeys
          ? `<p>Melde dich mit deinem Passkey an.</p>
        <button class="auth-btn" type="button" id="login">Mit Passkey anmelden</button>`
          : `<p>Es ist noch kein Passkey eingerichtet. Gib unten das Setup-Secret ein, um den ersten zu erstellen.</p>`}
        <p class="auth-msg" id="msg" role="status" aria-live="polite"></p>
        ${hasPasskeys && discord ? `<details>
          <summary>Passkey verloren?</summary>
          <p>Schickt einen einmaligen Link in deinen privaten Discord-Kanal. Damit erstellst du einen neuen Passkey; alle Sitzungen werden abgemeldet.</p>
          <button class="auth-btn secondary" type="button" id="lost">Reset-Link anfordern</button>
        </details>` : ""}
        <details${hasPasskeys ? "" : " open"}>
          <summary>${hasPasskeys ? "Notfall: Setup-Secret" : "Ersteinrichtung"}</summary>
          <p class="hint">Das Secret <code>AUTH_SETUP_TOKEN</code> aus den Worker-Einstellungen.</p>
          <form class="row" id="setup">
            <input type="password" name="secret" autocomplete="off" placeholder="Setup-Secret" aria-label="Setup-Secret" required>
            <button class="auth-btn secondary" type="submit">Weiter</button>
          </form>
        </details>
      </section>
      ${registerBlock}
    </div>
    ${ui.renderFooter(ui.config, anim)}`;
    },
    script: `
const next = ${JSON.stringify(next).replace(/</g, "\\u003c")};
document.getElementById("login")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
  say("Warte auf den Passkey …");
  const res = await passkeyLogin(next);
  say("Angemeldet.");
  location.href = res.next || "/admin";
}));
document.getElementById("lost")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const res = await api("/auth/reset/request");
  say(res.message);
}));
document.getElementById("setup").addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  busy(form.querySelector("button"), async () => {
    await api("/auth/setup", { secret: form.secret.value });
    form.secret.value = "";
    say("Secret stimmt. Erstelle jetzt deinen Passkey (10 Minuten Zeit).");
    document.getElementById("register").hidden = false;
    document.getElementById("replace").checked = ${hasPasskeys ? "false" : "true"};
  });
});
${registerScript}`,
  });
}

export function resetPage(ui) {
  return page(ui, {
    path: "/login/reset",
    title: "Passkey zurücksetzen",
    content: (anim) => {
      const top = `${back(ui, anim, "/login", "Anmelden")}\n    <h1${anim()}>Passkey zurücksetzen</h1>`;
      const slot = anim();
      return `
    ${top}
    <div class="auth">
      <section class="auth-card"${slot}><p class="auth-msg" id="msg" role="status" aria-live="polite">Link wird geprüft …</p></section>
      ${registerBlock}
    </div>
    ${ui.renderFooter(ui.config, anim)}`;
    },
    script: `
(async () => {
  const token = location.hash.slice(1);
  // Out of the address bar and the history, whatever happens next.
  history.replaceState(null, "", location.pathname);
  if (!token) return say("Kein Reset-Link. Fordere auf der Login-Seite einen neuen an.", true);
  try {
    await api("/auth/reset/redeem", { token });
    say("Link gültig. Erstelle jetzt deinen neuen Passkey (10 Minuten Zeit).");
    document.getElementById("register").hidden = false;
  } catch (err) {
    say(why(err), true);
  }
})();
${registerScript}`,
  });
}

const NOTICES = {
  saved: "Gespeichert. Gilt sofort hier und überall nach spätestens einer Minute.",
  renamed: "Passkey umbenannt.",
  deleted: "Passkey gelöscht.",
  "signed-out": "Sitzung(en) abgemeldet.",
  notice: "Statustext gespeichert – Besucher sehen ihn nach spätestens ein paar Minuten.",
  "notice-cleared": "Statustext entfernt.",
  paused: "Musik und Spiele sind für Besucher verborgen (überall nach spätestens einer Minute).",
  "pause-ended": "Pause beendet. Was in der Pause lief, bleibt als „zuletzt“ verborgen.",
  added: "Passkey hinzugefügt.",
  "runs-on": "Infinite-Runs werden wieder erfasst – ab dem nächsten Match.",
  "runs-off": "Infinite-Runs pausiert: neue Matches zählen weder für noch gegen den Run.",
};
const ERRORS = {
  "last-passkey": "Der letzte Passkey kann nicht gelöscht werden – leg vorher einen neuen an.",
  "notice-link": "Der Link muss mit https:// oder http:// beginnen oder ein Pfad auf dieser Seite sein (/…). Nichts gespeichert.",
  "notice-date": "Das Datum liegt in der Vergangenheit. Nichts gespeichert.",
};

export const when = (ms) => (ms
  ? new Date(ms).toLocaleString("de-DE", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" })
  : "nie");

export function adminPage(ui, { settings, passkeys, sessions, current, notice, error, areas, boxes, pauseHours, repos, fortnite, noticeDays, hasPresenceToken }) {
  const { esc } = ui;
  const check = (name, value, checked, label, hint) =>
    `<label class="check"><input type="checkbox" name="${name}" value="${esc(value)}"${checked ? " checked" : ""}><span>${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ""}</span></label>`;
  const flash = Object.hasOwn(NOTICES, notice) ? `<p class="notice">${NOTICES[notice]}</p>` : Object.hasOwn(ERRORS, error) ? `<p class="notice bad">${ERRORS[error]}</p>` : "";
  const onlyOne = passkeys.length <= 1;
  const paused = settings.pauseUntil > Date.now();
  return page(ui, {
    path: "/admin",
    title: "Verwaltung",
    content: (anim) => {
      const top = `${back(ui, anim)}\n    <h1${anim()}>Verwaltung</h1>`;
      const slot = anim();
      return `
    ${top}
    <div class="auth">
      ${flash ? flash.replace(/^<p class="notice/, `<p${slot} class="notice`) : ""}
      <p class="row"${slot}>
        <a class="auth-btn secondary" href="/admin/status">Status &amp; Backup →</a>
        <a class="auth-btn secondary" href="/admin/links">Links →</a>
        <a class="auth-btn secondary" href="/admin/music">Hörverlauf →</a>
        <a class="auth-btn secondary" href="/admin/covers">Cover →</a>
        <a class="auth-btn secondary" href="/admin/recaps">Rückblicke →</a>
        <a class="auth-btn secondary" href="/admin/lobbybot">Lobby-Bot →</a>
      </p>
      <form class="auth-card" method="post" action="/admin/settings"${slot}>
        <h2>Zugriff</h2>
        <label class="check"><input type="checkbox" name="global" id="global"${settings.global ? " checked" : ""}><span>Ganze Seite nur mit Login<small>Datenschutz-Seite, Login und die Schnittstellen der Apps bleiben erreichbar, ebenso die Bilder aus public/.</small></span></label>
        <fieldset id="areas"${settings.global ? ' class="muted"' : ""}>
          <legend>Sonst nur diese Bereiche schützen</legend>
          ${areas.map((a) => check("area", a.id, settings.areas.includes(a.id), a.label, a.hint)).join("\n          ")}
        </fieldset>
        <h2 style="margin-top:22px">Boxen auf der Startseite</h2>
        <p class="hint">Abgehakt = für alle sichtbar. Ausgeblendete Boxen siehst nur du, solange du angemeldet bist.</p>
        ${boxes.map((b) => check("show", b.id, !settings.hidden.includes(b.id), b.label, b.hint)).join("\n        ")}
        <p><button class="auth-btn" type="submit">Speichern</button></p>
      </form>

      <form class="auth-card" method="post" action="/admin/notice"${slot}>
        <h2>Statustext auf der Startseite</h2>
        ${settings.noticeText
          ? `<p>Aktuell: <span class="state on">${esc(settings.noticeText)}</span>${settings.noticeUntil ? ` <span class="hint">(${settings.noticeUntil > Date.now() ? "bis" : "abgelaufen am"} ${when(settings.noticeUntil)})</span>` : ""}</p>`
          : '<p class="hint">Gerade keiner. Eine kurze Zeile unter der Bio, z. B. „Im Urlaub bis 20.12.“ oder „Neue Mod-Version ist raus“.</p>'}
        <label class="block" for="notice-text">Text</label>
        <input type="text" id="notice-text" name="text" maxlength="160" value="${esc(settings.noticeText)}" style="width:100%" placeholder="Bis 160 Zeichen">
        <label class="block" for="notice-link">Link (optional)</label>
        <input type="text" id="notice-link" name="link" maxlength="300" value="${esc(settings.noticeLink)}" style="width:100%" placeholder="https://… oder /mods">
        <label class="block" for="notice-days">Anzeigen</label>
        <p class="row">
          <select id="notice-days" name="days" class="auth-select">
            <option value="0">ohne Ablauf</option>
            ${noticeDays.map((d) => `<option value="${d}">${d === 1 ? "1 Tag" : `${d} Tage`}</option>`).join("")}
          </select>
          <span class="hint">oder bis einschließlich</span>
          <input type="date" name="date" aria-label="Anzeigen bis Datum" class="auth-select">
        </p>
        <p class="row"><button class="auth-btn" type="submit">Speichern</button>${settings.noticeText ? '<button class="auth-btn secondary" type="submit" name="clear" value="1">Entfernen</button>' : ""}</p>
      </form>

      <section class="auth-card"${slot}>
        <h2>Hörverlauf</h2>
        <p>Verdächtige Songs, nicht auf VocaDB gefundene Songs, Suche mit Umbenennen und Löschen, Korrekturen und „Clean history“ – wie <code>fix-ui.mjs</code>, nur im Browser und mit deinem Login statt Token.</p>
        <p><a class="auth-btn" href="/admin/music">Hörverlauf korrigieren →</a></p>
      </section>

      <section class="auth-card"${slot}>
        <h2>Jetzt-Box: Privatsphäre</h2>
        <p>Status: ${paused
          ? `<span class="state on">Musik und Spiele verborgen bis ${when(settings.pauseUntil)}</span>`
          : '<span class="state">sichtbar</span>'}</p>
        <form class="row" method="post" action="/admin/pause">
          <span>${paused ? "Verlängern:" : "Verbergen für"}</span>
          ${pauseHours.map((h) => `<button class="auth-btn secondary small" type="submit" name="hours" value="${h}">${h} h</button>`).join("\n          ")}
          ${paused ? '<button class="auth-btn small" type="submit" name="stop" value="1">Pause beenden</button>' : ""}
        </form>
        <p class="hint">Gilt für die Jetzt-Box (der LIVE-Button bleibt). Was in der Pause lief, taucht auch danach nicht als „Last listened / Last played“ auf. Gespeichert werden die Scrobbles weiter; Top-Songs, /music und deine eigene Discord-Anzeige bleiben unverändert.</p>
        <form method="post" action="/admin/blocklist">
          <label class="block" for="block-games">Spiele, die nie angezeigt werden</label>
          <textarea id="block-games" name="games" placeholder="Ein Spiel pro Zeile, genau wie im Discord-Status">${esc(settings.blockGames.join("\n"))}</textarea>
          <label class="block" for="block-songs">Songs und Künstler, die nie angezeigt werden</label>
          <textarea id="block-songs" name="songs" placeholder="Künstler – Titel&#10;oder nur Künstler (dann alle seine Songs)">${esc(settings.blockSongs.join("\n"))}</textarea>
          <p class="hint">Eine Zeile pro Eintrag, Groß-/Kleinschreibung egal. Gilt für die Jetzt-Box sowie Top-Songs und Top-Spiele auf der Startseite, nicht für die Statistikseiten unter /music.</p>
          <p><button class="auth-btn" type="submit">Sperrliste speichern</button></p>
        </form>
      </section>

      ${fortnite ? `<section class="auth-card"${slot}>
        <h2>Fortnite: Infinite-Runs</h2>
        <p>Erfassung: ${fortnite.runsOn ? '<span class="state on">aktiv</span>' : '<span class="state">pausiert</span>'}
          ${fortnite.infinite?.best ? `<span class="hint">· Rekord ${fortnite.infinite.best} Siege (${when(fortnite.infinite.bestAt)}) · aktueller Run ${fortnite.infinite.current}</span>` : '<span class="hint">· noch kein Run</span>'}</p>
        <form class="row" method="post" action="/admin/fortnite/runs">
          <button class="auth-btn${fortnite.runsOn ? " secondary" : ""}" type="submit" name="on" value="${fortnite.runsOn ? "0" : "1"}">${fortnite.runsOn ? "Erfassung pausieren" : "Erfassung aktivieren"}</button>
        </form>
        <p class="hint">Ein Run sind Victory Royales hintereinander (alle Modi, auch LTM wie Infinite Royale First Person), jedes andere Ergebnis beendet ihn, Pausen nicht. Pausiert zählen neue Matches weder dafür noch dagegen – z. B. für Runden, die nicht zu Infinite gehören. Rekord und aktueller Run bleiben stehen; auf /fortnite steht dann „paused“.</p>
      </section>` : ""}

      <section class="auth-card"${slot}>
        <h2>Sofort aktualisieren</h2>
        ${repos.length ? `<ul class="auth-list" id="repos">
          ${repos.map((r) => `<li>
            <span>${esc(r)}</span>
            <span class="row"><span class="out" data-out></span><button class="auth-btn secondary small" type="button" data-repo="${esc(r)}">Aktualisieren</button></span>
          </li>`).join("\n          ")}
        </ul>
        <p class="row"><button class="auth-btn secondary" type="button" id="all-repos">Alle Repos aktualisieren</button></p>
        <p class="hint">Holt Versionen, Downloads und Release-Notes für /mods und den Feed sofort von GitHub, statt bis zu einer Stunde zu warten. Aktualisiert wird der Cache des Cloudflare-Standorts, über den du gerade kommst (für Besucher aus der Nähe also sofort); andere Standorte folgen wie gewohnt innerhalb einer Stunde.</p>` : '<p class="hint">Keine GitHub-Repos verlinkt.</p>'}
        ${fortnite ? `<p class="row" style="margin-top:16px">
          <button class="auth-btn secondary" type="button" id="fortnite">Fortnite-Werte jetzt abrufen</button>
          <span class="out" id="fortnite-out">Zuletzt abgerufen: ${when(fortnite.updated)}${fortnite.error ? ` (Fehler: ${esc(fortnite.error)})` : ""}</span>
        </p>` : ""}
      </section>

      ${hasPresenceToken ? `<section class="auth-card"${slot}>
        <h2>Phone Presence einrichten</h2>
        <p class="hint">Zeigt einen QR-Code für die Android-App (<code>phonepresence://setup</code>). Der Code wird erst beim Klick geladen und lokal hier auf dem Server als SVG erzeugt – das Token verlässt deine Verbindung nicht.</p>
        <p class="row">
          <button class="auth-btn secondary" type="button" id="presence-qr-btn">QR-Code anzeigen</button>
          <button class="auth-btn secondary small" type="button" id="presence-qr-hide" hidden>Ausblenden</button>
        </p>
        <div id="presence-qr-box" hidden style="margin-top:12px">
          <div style="display:flex;flex-direction:column;gap:10px;align-items:flex-start">
            <div id="presence-qr-svg" style="background:#fff;padding:8px;border-radius:12px;line-height:0"></div>
            <p class="hint" style="margin:0">Mit der Handy-Kamera scannen oder auf dem Handy <a id="presence-qr-link" href="#">direkt öffnen</a>. Die App fragt vor dem Speichern noch einmal nach.</p>
          </div>
        </div>
        <p class="out" id="presence-qr-out"></p>
      </section>` : ""}

      <section class="auth-card"${slot}>
        <h2>Passkeys</h2>
        <ul class="auth-list">
          ${passkeys.map((p) => `<li>
            <form class="grow" method="post" action="/admin/passkey/rename">
              <input type="hidden" name="id" value="${esc(p.id)}">
              <input type="text" name="name" value="${esc(p.name)}" maxlength="60" aria-label="Name des Passkeys" required>
              <button class="auth-btn secondary small" type="submit">Umbenennen</button>
            </form>
            <form method="post" action="/admin/passkey/delete" data-confirm="${esc(`Passkey „${p.name}“ wirklich löschen?`)}">
              <input type="hidden" name="id" value="${esc(p.id)}">
              <button class="auth-btn danger small" type="submit"${onlyOne ? ' disabled title="Der letzte Passkey bleibt"' : ""}>Löschen</button>
            </form>
            <span class="meta">Erstellt ${when(p.created)} · zuletzt benutzt ${when(p.last_used)}</span>
          </li>`).join("\n          ")}
        </ul>
        <p class="row"><button class="auth-btn secondary" type="button" id="add">Passkey hinzufügen</button></p>
        <p class="auth-msg" id="msg" role="status" aria-live="polite"></p>
      </section>

      <section class="auth-card"${slot}>
        <h2>Sitzungen</h2>
        <ul class="auth-list">
          ${sessions.map((s) => `<li>
            <span>${esc(s.device || "Unbekanntes Gerät")}${s.hash === current ? ' <span class="tag">diese Sitzung</span>' : ""}</span>
            <form method="post" action="/admin/session/delete">
              <input type="hidden" name="hash" value="${esc(s.hash)}">
              <button class="auth-btn secondary small" type="submit">Abmelden</button>
            </form>
            <span class="meta">Angemeldet ${when(s.created)} · zuletzt aktiv ${when(s.last_seen)} · läuft ab ${when(s.expires)}</span>
          </li>`).join("\n          ")}
        </ul>
        ${sessions.length > 1 ? `<form method="post" action="/admin/sessions/others"><button class="auth-btn secondary small" type="submit">Alle anderen abmelden</button></form>` : ""}
      </section>

      <form method="post" action="/auth/logout"${slot}><button class="auth-btn secondary" type="submit">Abmelden</button></form>
    </div>
    ${ui.renderFooter(ui.config, anim)}`;
    },
    script: `
document.getElementById("global").addEventListener("change", (e) => { document.getElementById("areas").classList.toggle("muted", e.currentTarget.checked); });
// "Refresh now": one request per repo, one after the other (each costs the worker CPU time).
async function refreshRepo(button) {
  const out = button.parentElement.querySelector("[data-out]");
  out.className = "out";
  out.textContent = "lädt …";
  button.disabled = true;
  try {
    const res = await api("/admin/refresh/github", { repo: button.dataset.repo });
    out.textContent = res.versions.length ? res.versions.join(", ") : "aktualisiert (keine Releases)";
  } catch (err) {
    out.className = "out bad";
    out.textContent = why(err);
  } finally {
    button.disabled = false;
  }
}
document.getElementById("repos")?.addEventListener("click", (e) => {
  const button = e.target.closest("button[data-repo]");
  if (button) refreshRepo(button);
});
document.getElementById("all-repos")?.addEventListener("click", async (e) => {
  const all = e.currentTarget;
  all.disabled = true;
  for (const button of document.querySelectorAll("button[data-repo]")) await refreshRepo(button);
  all.disabled = false;
});
document.getElementById("fortnite")?.addEventListener("click", async (e) => {
  const button = e.currentTarget;
  const out = document.getElementById("fortnite-out");
  button.disabled = true;
  out.className = "out";
  out.textContent = "lädt …";
  try {
    await api("/admin/refresh/fortnite");
    out.textContent = "Gerade abgerufen.";
  } catch (err) {
    out.className = "out bad";
    out.textContent = why(err);
  } finally {
    button.disabled = false;
  }
});
document.getElementById("presence-qr-btn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const out = document.getElementById("presence-qr-out");
  const box = document.getElementById("presence-qr-box");
  const hide = document.getElementById("presence-qr-hide");
  btn.disabled = true;
  out.className = "out";
  out.textContent = "erzeugt QR-Code …";
  try {
    const res = await api("/admin/presence-setup");
    document.getElementById("presence-qr-svg").innerHTML = res.svg;
    document.getElementById("presence-qr-link").href = res.deepLink;
    box.hidden = false;
    hide.hidden = false;
    out.textContent = "";
  } catch (err) {
    out.className = "out bad";
    out.textContent = why(err);
  } finally {
    btn.disabled = false;
  }
});
document.getElementById("presence-qr-hide")?.addEventListener("click", () => {
  document.getElementById("presence-qr-box").hidden = true;
  document.getElementById("presence-qr-svg").innerHTML = "";
  document.getElementById("presence-qr-link").href = "#";
  document.getElementById("presence-qr-hide").hidden = true;
});
document.addEventListener("submit", (e) => {
  const msg = e.target?.dataset?.confirm;
  if (msg && !confirm(msg)) e.preventDefault();
});
document.getElementById("add").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  say("Warte auf den Passkey …");
  await passkeyRegister({});
  location.href = "/admin?ok=added";
}));`,
  });
}


// ---------- /admin/status ----------

const ago = (ms, now) => {
  if (!ms) return "nie";
  const minutes = Math.max(0, Math.round((now - ms) / 60000));
  if (minutes < 1) return "gerade eben";
  if (minutes < 60) return `vor ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `vor ${hours} h` : `vor ${Math.round(hours / 24)} Tagen`;
};
const number = (n) => (typeof n === "number" ? n.toLocaleString("de-DE") : "–");
const bytes = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const dayDate = (dayNumber) => new Date(dayNumber * 86_400_000).toLocaleDateString("de-DE", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const LEADER_LABELS = {
  primary: "discord-presence (primary)",
  pc: "pc-presence (pc)",
  phone: "phone-presence (phone)",
};
const leaderLabel = (role) => LEADER_LABELS[role] ?? role;

// Browser code of the backup export: the same files as the backup scripts (listening-history repo,
// scripts/backup-listens.mjs), so restore-aliases.mjs, restore-reviewed.mjs and import-lastfm.mjs
// read them. Everything is fetched page by page with the login cookie and put together here.
const EXPORT_SCRIPT = `
async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res.json();
    if (attempt >= 3 || (res.status < 500 && res.status !== 429)) throw new Error("HTTP " + res.status + (res.status === 401 ? " – bitte neu anmelden" : ""));
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const pretty = (rows) => JSON.stringify(rows, null, 2) + "\\n";
// Newest first, page by page, as backup-listens.mjs: the next page starts one second after the
// oldest listen of this one (max_ts is exclusive), repeats are dropped.
async function listensFile(progress) {
  const key = (l) => l.listened_at + "|" + l.track_metadata.artist_name + "|" + l.track_metadata.track_name;
  const seen = new Set();
  const listens = [];
  let maxTs = 0;
  for (;;) {
    const batch = (await getJson("/1/user/" + USER + "/listens?count=1000" + (maxTs ? "&max_ts=" + maxTs : ""))).payload.listens;
    const fresh = batch.filter((l) => !seen.has(key(l)));
    for (const l of fresh) { seen.add(key(l)); listens.push(l); }
    progress(listens.length + " Wiedergaben …");
    if (batch.length < 1000) break;
    const oldest = batch[batch.length - 1].listened_at;
    maxTs = fresh.length ? oldest + 1 : oldest;
  }
  listens.sort((a, b) => a.listened_at - b.listened_at);
  return { text: "[\\n" + listens.map((l) => JSON.stringify(l)).join(",\\n") + "\\n]\\n", count: listens.length };
}
async function aliasesFile() {
  const rows = (await getJson("/1/admin/aliases")).aliases
    .map((r) => ({ artist: r.artist, track: r.track ?? "", new_artist: r.new_artist ?? null, new_track: r.new_track ?? null }))
    .sort((a, b) => compare(a.artist, b.artist) || compare(a.track, b.track));
  return { text: pretty(rows), count: rows.length };
}
async function reviewedFile() {
  const rows = (await getJson("/1/admin/reviewed")).reviewed
    .map((r) => ({ artist: r.artist, track: r.track }))
    .sort((a, b) => compare(a.artist, b.artist) || compare(a.track, b.track));
  return { text: pretty(rows), count: rows.length };
}
const EXPORTS = {
  listens: { file: listensFile, name: "listens", what: "Wiedergaben" },
  aliases: { file: aliasesFile, name: "aliases", what: "Korrekturen" },
  reviewed: { file: reviewedFile, name: "reviewed", what: "Markierungen" },
};
function save(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  a.download = name;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
const today = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
async function runExport(kind) {
  const e = EXPORTS[kind];
  const out = document.querySelector('[data-export-out="' + kind + '"]');
  out.className = "out";
  out.textContent = "lädt …";
  try {
    const { text, count } = await e.file((t) => { out.textContent = t; });
    save(e.name + "-" + today() + ".json", text);
    out.textContent = count.toLocaleString("de-DE") + " " + e.what + " gespeichert";
  } catch (err) {
    out.className = "out bad";
    out.textContent = why(err);
  }
}
document.querySelectorAll("button[data-export]").forEach((b) => b.addEventListener("click", async () => {
  b.disabled = true;
  await runExport(b.dataset.export);
  b.disabled = false;
}));
document.getElementById("export-all").addEventListener("click", async (e) => {
  const all = e.currentTarget;
  all.disabled = true;
  for (const kind of Object.keys(EXPORTS)) await runExport(kind);
  all.disabled = false;
});
`;

const STATUS_STYLE = `
  .kv { display: grid; grid-template-columns: minmax(150px, max-content) 1fr; gap: 8px 18px; margin: 4px 0 0; }
  .kv dt { opacity: .7; }
  .kv dd { margin: 0; }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 8px; background: #8a9a98; vertical-align: 1px; }
  .dot.ok { background: #5fd68f; box-shadow: 0 0 8px rgba(95, 214, 143, .55); }
  .dot.warn { background: #ffb35c; box-shadow: 0 0 8px rgba(255, 179, 92, .55); }
  .dot.bad { background: #ff7b86; box-shadow: 0 0 8px rgba(255, 123, 134, .55); }
  .secrets { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
  .secrets li { padding: 7px 11px; border-radius: 10px; background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .07), rgba(255, 255, 255, .02)); border: 1px solid rgba(255, 255, 255, .10); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .14); }
  .secrets code { font-size: .85rem; }
  .secrets .off { opacity: .55; }
  @media (max-width: 520px) { .kv { grid-template-columns: 1fr; gap: 2px 0; } .kv dd { margin-bottom: 8px; } }
`;

export function statusPage(ui, s, { user }) {
  const { esc } = ui;
  const now = s.now;
  const dot = (kind) => `<span class="dot ${kind}" aria-hidden="true"></span>`;
  const row = (label, kind, html) => `<dt>${esc(label)}</dt><dd>${kind ? dot(kind) : ""}${html}</dd>`;
  const m = s.music;
  const lastScrobble = m?.at ?? null;
  const monthly = s.recaps.monthly ? `${String(s.recaps.monthly % 100).padStart(2, "0")}/${Math.floor(s.recaps.monthly / 100)}` : null;
  const backupKind = !s.backup ? "warn" : now - s.backup > 8 * 86_400_000 ? "warn" : "ok";
  const leader = s.presence.leader;
  const activeClients = s.presence.activeClients ?? [];
  const standby = activeClients.slice(1);
  const lastClient = s.presence.lastClient;
  const leaderRow = s.presence.configured
    ? row(
        "Discord-Leader",
        leader ? "ok" : lastClient && now - lastClient.updated < 86_400_000 ? "" : "warn",
        leader
          ? `${esc(leaderLabel(leader))} <span class="hint">(Ping ${ago(now - (activeClients[0]?.ageMs ?? 0), now)}${standby.length ? ` · Standby: ${esc(standby.map((c) => leaderLabel(c.role)).join(", "))}` : ""})</span>`
          : `kein aktiver Leader${lastClient ? ` <span class="hint">· zuletzt ${esc(leaderLabel(lastClient.role))} (${lastClient.active ? "letzter Ping" : "abgemeldet"} ${ago(lastClient.updated, now)}, ${when(lastClient.updated)})</span>` : ""}`,
      )
    : "";
  const base = page(ui, {
    path: "/admin/status",
    title: "Status",
    content: (anim) => {
      const top = `${back(ui, anim, "/admin", "Verwaltung")}\n    <h1${anim()}>Status</h1>`;
      const slot = anim();
      return `
    ${top}
    <div class="auth">
      ${s.errors.length ? `<p class="notice bad"${slot}>Nicht alles lesbar: ${esc(s.errors.join(" · "))}</p>` : ""}
      <section class="auth-card"${slot}>
        <h2>Musik</h2>
        <dl class="kv">
          ${row(m?.playing ? "Läuft gerade" : "Letzter Scrobble", !lastScrobble ? "warn" : m.playing || now - lastScrobble < 48 * 3_600_000 ? "ok" : "warn",
            m ? `${esc(m.artist)} – ${esc(m.track)} <span class="hint">(${m.playing ? `seit ${when(m.at)}` : `${ago(m.at, now)}, ${when(m.at)}`})</span>` : "noch keiner")}
          ${row("Wiedergaben", "", `${number(s.listens.total)} gesamt · ${number(s.listens.week)} in 7 Tagen · ${number(s.listens.day)} in 24 h`)}
          ${row("Songs", "", `${number(s.listens.songs)}${s.listens.since ? ` <span class="hint">seit ${when(s.listens.since)}</span>` : ""}`)}
          ${row("Scrobble-Wächter", !s.watchdog.configured ? "" : s.watchdog.alertSince ? "bad" : "ok",
            !s.watchdog.configured ? "aus (kein DISCORD_WEBHOOK_URL)" : s.watchdog.alertSince ? `Warnung verschickt – seit ${when(s.watchdog.alertSince)} kein Scrobble` : "alles gut")}
          ${row("Cover", s.covers.missing ? "" : "ok", `${number(s.covers.total)} gespeichert${s.covers.missing ? ` · ${number(s.covers.missing)} ohne Treffer` : ""}`)}
          ${row("YouTube-Kontingent", !s.youtube.configured ? "" : s.youtube.blockedUntil ? "warn" : "ok",
            !s.youtube.configured ? "kein API-Key" : s.youtube.blockedUntil ? `aufgebraucht bis ${when(s.youtube.blockedUntil)}` : "verfügbar")}
        </dl>
      </section>

      <section class="auth-card"${slot}>
        <h2>Dienste</h2>
        <dl class="kv">
          ${row("discord-presence", !s.presence.configured ? "" : s.presence.online ? "ok" : s.presence.lastPing && now - s.presence.lastPing < 86_400_000 ? "" : "warn",
            !s.presence.configured ? "kein PRESENCE_TOKEN" : s.presence.online
              ? `online${s.presence.games.length ? ` · spielt ${esc(s.presence.games.join(", "))}` : ""}`
              : `offline · letzter Ping ${ago(s.presence.lastPing, now)}${s.presence.lastPing ? ` (${when(s.presence.lastPing)})` : ""}`)}
          ${leaderRow}
          ${s.fortnite ? row("Fortnite", s.fortnite.error ? "warn" : "ok", `abgerufen ${ago(s.fortnite.updated, now)}${s.fortnite.error ? ` · Fehler: ${esc(s.fortnite.error)}` : ""}`) : ""}
          ${row("Wochenrückblick", "", s.recaps.weekly ? `zuletzt für die Woche ab ${dayDate(s.recaps.weekly)}` : "noch keiner")}
          ${s.recaps.toCheck != null ? row("Zu prüfen", s.recaps.toCheck ? "warn" : "ok", `${number(s.recaps.toCheck)} verdächtige Songs (Stand Sonntag) – <a href="/admin/music">Hörverlauf</a>`) : ""}
          ${row("Monatsrückblick", "", monthly ? `zuletzt für ${monthly}` : "noch keiner")}
        </dl>
      </section>

      <section class="auth-card"${slot}>
        <h2>Backup</h2>
        <dl class="kv">
          ${row("Letztes Komplett-Backup", backupKind, s.backup ? `${ago(s.backup, now)} <span class="hint">(${when(s.backup)}, Sonntags-Aufgabe oder Export hier)</span>` : "noch keins seit diesem Update")}
        </dl>
        <p class="hint">Dieselben Dateien wie die Backup-Skripte: <code>restore-aliases.mjs</code>, <code>restore-reviewed.mjs</code> und <code>import-lastfm.mjs</code> lesen sie wieder ein.</p>
        <ul class="auth-list">
          <li><span>Hörverlauf <code>listens-…json</code></span><span class="row"><span class="out" data-export-out="listens"></span><button class="auth-btn secondary small" type="button" data-export="listens">Herunterladen</button></span></li>
          <li><span>Korrekturen <code>aliases-…json</code></span><span class="row"><span class="out" data-export-out="aliases"></span><button class="auth-btn secondary small" type="button" data-export="aliases">Herunterladen</button></span></li>
          <li><span>„Looks right“ <code>reviewed-…json</code></span><span class="row"><span class="out" data-export-out="reviewed"></span><button class="auth-btn secondary small" type="button" data-export="reviewed">Herunterladen</button></span></li>
        </ul>
        <p><button class="auth-btn" type="button" id="export-all">Alle drei herunterladen</button></p>
      </section>

      <section class="auth-card"${slot}>
        <h2>Website</h2>
        <dl class="kv">
          ${row("Version", "", s.version ? `${esc(s.version.id.slice(0, 8))}${s.version.tag ? ` · ${esc(s.version.tag)}` : ""}${s.version.at ? ` · deployt ${when(s.version.at)}` : ""}` : "unbekannt")}
          ${row("Datenbank", "", s.dbBytes ? `${bytes(s.dbBytes)} <span class="hint">(D1 frei bis 500 MB)</span>` : "–")}
          ${row("Login", "", s.auth ? `${number(s.auth.passkeys)} Passkeys · ${number(s.auth.sessions)} aktive Sitzungen` : "–")}
        </dl>
        <h2 style="margin-top:18px">Secrets</h2>
        <ul class="secrets">
          ${s.secrets.map((x) => `<li class="${x.set ? "" : "off"}">${dot(x.set ? "ok" : "")}<code>${esc(x.name)}</code> <span class="hint">${esc(x.use)}${x.set ? "" : " – nicht gesetzt"}</span></li>`).join("\n          ")}
        </ul>
        <p class="hint">Anfragen, CPU-Zeit und D1-Kontingent stehen im Cloudflare-Dashboard (Workers &amp; Pages → mikubeam-de → Metrics, D1 → mikubeam-de).</p>
      </section>
      <p class="auth-msg" id="msg" role="status" aria-live="polite"></p>
    </div>
    ${ui.renderFooter(ui.config, anim)}`;
    },
    script: `const USER = ${JSON.stringify(user)};\n${EXPORT_SCRIPT}`,
  });
  return { ...base, style: base.style + STATUS_STYLE };
}

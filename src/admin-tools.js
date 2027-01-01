// More pages of the owner's admin area: /admin/covers (set album art by hand) and /admin/recaps
// (preview and send the weekly / monthly recap). Logic in auth.js, now.js, weekly.js, monthly.js;
// page helpers from admin.js. ui = { config, esc, renderIcon, renderFooter }.

import { back, page, when } from "./admin.js";

const STYLE = `
  .cover-list { list-style: none; margin: 0; padding: 0; }
  .cover-list li { display: grid; grid-template-columns: 56px 1fr; gap: 6px 14px; padding: 14px 0; border-top: 1px solid rgba(255, 255, 255, .1); }
  .cover-list li:first-child { border-top: 0; }
  .cover-list .thumb { grid-row: span 2; width: 56px; height: 56px; border-radius: 10px; object-fit: cover; background: rgba(255, 255, 255, .08); border: 1px solid rgba(255, 255, 255, .14); box-shadow: 0 4px 12px rgba(0, 0, 0, .35); display: grid; place-items: center; font-size: 1.4rem; }
  .cover-list .name { font-weight: 600; overflow-wrap: anywhere; }
  .cover-list .name small { display: block; font-weight: 400; opacity: .6; font-size: .8rem; }
  .cover-list form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 0; }
  .cover-list form input[type=text] { flex: 1 1 220px; }
  .search-row { display: flex; gap: 8px; }
  .search-row input { flex: 1; }
  .embed { border: 1px solid rgba(255, 255, 255, .12); border-left: 4px solid var(--accent); background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .06), rgba(255, 255, 255, .015)), rgba(6, 11, 22, .52); border-radius: 12px; padding: 14px 18px; margin-top: 12px; line-height: 1.48; font-size: .92rem; overflow-wrap: anywhere; box-shadow: inset 0 1px 0 rgba(255, 255, 255, .14); }
  .embed .e-title { font-weight: 700; margin-bottom: 6px; }
  .embed .e-title a { color: var(--accent); text-decoration: none; }
  .embed .e-field { margin-top: 10px; }
  .embed .e-name { font-weight: 700; }
  .embed .e-footer { margin-top: 10px; font-size: .78rem; opacity: .6; }
  .embed a { color: var(--accent); }
  .embed code { background: rgba(255, 255, 255, .1); padding: 1px 4px; border-radius: 4px; }
  .recap-tools { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
`;

const NOTICES = {
  saved: "Cover gespeichert. Überall sichtbar nach spätestens einer Minute.",
  none: "Als „kein Cover“ gespeichert – wird nicht mehr gesucht.",
  search: "Vergessen – der Song wird beim nächsten Anzeigen neu gesucht.",
};
const ERRORS = {
  url: "Das ist kein erlaubter Link: ein YouTube-Link oder ein Bild von iTunes (mzstatic.com), Deezer (dzcdn.net) oder YouTube (i.ytimg.com).",
};

// songs: [{ artist, track, plays, cover (path or null), state }] – state: "manual", "none", "found" or "missing".
function songList(ui, songs, q) {
  const { esc } = ui;
  if (!songs.length) return '<p class="hint">Keine.</p>';
  const stateText = { manual: "von Hand gesetzt", none: "von Hand: kein Cover", found: "automatisch gefunden", missing: "kein Treffer bei der Suche" };
  return `<ul class="cover-list">
    ${songs.map((s) => {
      const search = `https://www.youtube.com/results?search_query=${encodeURIComponent(`${s.artist} ${s.track}`)}`;
      return `<li>
      ${s.cover ? `<img class="thumb" src="${esc(s.cover)}" alt="" loading="lazy">` : '<span class="thumb" aria-hidden="true">♪</span>'}
      <span class="name">${esc(s.artist)} – ${esc(s.track)}<small>${s.plays != null ? `${s.plays}× gehört · ` : ""}${stateText[s.state] ?? ""} · <a href="${esc(search)}" target="_blank" rel="noopener noreferrer">auf YouTube suchen</a></small></span>
      <form method="post" action="/admin/covers/set">
        <input type="hidden" name="artist" value="${esc(s.artist)}">
        <input type="hidden" name="track" value="${esc(s.track)}">
        <input type="hidden" name="q" value="${esc(q)}">
        <input type="text" name="url" placeholder="YouTube-Link oder Bild-URL" aria-label="Cover-Link für ${esc(s.track)}">
        <button class="auth-btn small" type="submit" name="action" value="save">Speichern</button>
        <button class="auth-btn secondary small" type="submit" name="action" value="none" title="Nie ein Cover anzeigen">Kein Cover</button>
        <button class="auth-btn secondary small" type="submit" name="action" value="search" title="Gespeichertes Ergebnis vergessen, neu suchen">Neu suchen</button>
      </form>
    </li>`;
    }).join("\n    ")}
  </ul>`;
}

export function coversPage(ui, { q, results, missing, missingTotal, notice, error }) {
  const { esc } = ui;
  const base = page(ui, {
    path: "/admin/covers",
    title: "Cover",
    content: (anim) => {
      const top = `${back(ui, anim, "/admin", "Verwaltung")}\n    <h1${anim()}>Cover</h1>`;
      const slot = anim();
      return `
    ${top}
    <div class="auth">
      ${Object.hasOwn(NOTICES, notice) ? `<p class="notice"${slot}>${NOTICES[notice]}</p>` : Object.hasOwn(ERRORS, error) ? `<p class="notice bad"${slot}>${ERRORS[error]}</p>` : ""}
      <section class="auth-card"${slot}>
        <h2>Song suchen</h2>
        <form class="search-row" method="get" action="/admin/covers">
          <input type="text" name="q" value="${esc(q)}" placeholder="Künstler oder Titel" aria-label="Song suchen">
          <button class="auth-btn" type="submit">Suchen</button>
        </form>
        <p class="hint">Ein YouTube-Link nimmt das Vorschaubild des Videos (wie bei Songs, die auf YouTube liefen). Bild-Links gehen von iTunes, Deezer und YouTube – die Server, über die die Seite Cover ausliefert. Von Hand gesetzte Cover ersetzt keine automatische Suche mehr.</p>
        ${q ? songList(ui, results, q) : ""}
      </section>
      <section class="auth-card"${slot}>
        <h2>Ohne Cover (${missingTotal})</h2>
        <p class="hint">Songs, für die iTunes, Deezer und YouTube nichts gefunden haben, meistgehörte zuerst${missing.length < missingTotal ? ` (die ${missing.length} meistgehörten)` : ""}. Ohne Treffer wird nach 30 Tagen von selbst neu gesucht.</p>
        ${songList(ui, missing, q)}
      </section>
    </div>
    ${ui.renderFooter(ui.config, anim)}`;
    },
    script: "",
  });
  return { ...base, style: base.style + STYLE };
}

// Browser code of /admin/recaps: loads a preview (the Discord message as JSON) and draws it like
// Discord would, roughly; Discord's markdown is reduced to bold, code and links.
const RECAP_SCRIPT = String.raw`
function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function safeHttpUrl(s) {
  try {
    const u = new URL(String(s ?? ""));
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}
function md(text) {
  const kept = [];
  const stash = (fragment) => { kept.push(fragment); return "\u0000" + (kept.length - 1) + "\u0000"; };
  let t = String(text ?? "").replace(/\u0000/g, "").replace(/\\([\\*_~|\[\]()>#\-.\x60])/g, (_, c) => stash(escapeHtml(c)));
  t = escapeHtml(t);
  t = t.replace(/\x60([^\x60]+)\x60/g, (_, code) => stash("<code>" + code + "</code>"));
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    const href = safeHttpUrl(url.replace(/&amp;/g, "&"));
    return href ? stash('<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer">' + label + "</a>") : label;
  });
  t = t.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_, before, url) => {
    const href = safeHttpUrl(url.replace(/&amp;/g, "&"));
    return href ? before + stash('<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(href) + "</a>") : before + url;
  });
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)] ?? "");
  return t.replace(/\n/g, "<br>");
}
function drawEmbed(box, message) {
  const e = (message.embeds || [])[0] || {};
  const titleUrl = safeHttpUrl(e.url);
  let html = '<div class="e-title">' + (titleUrl ? '<a href="' + escapeHtml(titleUrl) + '" target="_blank" rel="noopener noreferrer">' + md(e.title) + "</a>" : md(e.title)) + "</div>";
  if (e.description) html += "<div>" + md(e.description) + "</div>";
  for (const f of e.fields || []) html += '<div class="e-field"><div class="e-name">' + md(f.name) + "</div><div>" + md(f.value) + "</div></div>";
  if (e.footer) html += '<div class="e-footer">' + escapeHtml(e.footer.text) + (e.timestamp ? " · " + new Date(e.timestamp).toLocaleString("de-DE") : "") + "</div>";
  box.innerHTML = html;
  box.hidden = false;
}
for (const card of document.querySelectorAll("[data-recap]")) {
  const kind = card.dataset.recap;
  const which = card.querySelector("select");
  const box = card.querySelector(".embed");
  const out = card.querySelector(".out");
  const raw = card.querySelector("pre");
  const send = card.querySelector("[data-send]");
  async function preview() {
    out.className = "out";
    out.textContent = "lädt …";
    try {
      const res = await api("/admin/recap/preview", { kind, which: which.value });
      drawEmbed(box, res.message);
      raw.textContent = JSON.stringify(res.message, null, 2);
      out.textContent = res.info;
    } catch (err) {
      out.className = "out bad";
      out.textContent = why(err);
      box.hidden = true;
    }
  }
  which.addEventListener("change", preview);
  card.querySelector("[data-preview]").addEventListener("click", preview);
  send.addEventListener("click", async () => {
    if (!confirm("Diesen Rückblick jetzt an deinen Discord-Kanal senden?")) return;
    send.disabled = true;
    out.className = "out";
    out.textContent = "sendet …";
    try {
      const res = await api("/admin/recap/send", { kind, which: which.value });
      out.textContent = res.info;
    } catch (err) {
      out.className = "out bad";
      out.textContent = why(err);
    } finally {
      send.disabled = false;
    }
  });
  preview();
}
`;

export function recapsPage(ui, { webhook }) {
  const card = (kind, title, options, hint, slot = "") => `
      <section class="auth-card" data-recap="${kind}"${slot}>
        <h2>${title}</h2>
        <div class="recap-tools">
          <select class="auth-select" aria-label="Zeitraum">${options.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>
          <button class="auth-btn secondary small" type="button" data-preview>Neu laden</button>
          <button class="auth-btn small" type="button" data-send${webhook ? "" : ' disabled title="Kein DISCORD_WEBHOOK_URL gesetzt"'}>An Discord senden</button>
        </div>
        <p class="out" style="margin-top:10px"></p>
        <div class="embed" hidden></div>
        <details><summary>Nachricht als JSON</summary><pre style="white-space:pre-wrap;font-size:.75rem"></pre></details>
        <p class="hint">${hint}</p>
      </section>`;
  const base = page(ui, {
    path: "/admin/recaps",
    title: "Rückblicke",
    content: (anim) => {
      const top = `${back(ui, anim, "/admin", "Verwaltung")}\n    <h1${anim()}>Rückblicke</h1>`;
      const slot = anim();
      return `
    ${top}
    <div class="auth">
      ${webhook ? "" : `<p class="notice bad"${slot}>Kein Discord-Webhook gesetzt (DISCORD_WEBHOOK_URL) – nur Vorschau möglich.</p>`}
      ${card("weekly", "Wochenrückblick", [["current", "Diese Woche (bis jetzt)"], ["last", "Letzte Woche"]],
        "Automatisch sonntags um 20 Uhr. Sendest du die letzte Woche von Hand, geht sie automatisch nicht noch einmal raus; eine laufende Woche ändert am Sonntag nichts. „To check“ ist die Zahl der Sonntags-Prüfung.", slot)}
      ${card("monthly", "Monatsrückblick", [["current", "Dieser Monat (bis jetzt)"], ["last", "Letzter Monat"]],
        "Automatisch am 1. um 10 Uhr. Ein von Hand gesendeter abgeschlossener Monat geht automatisch nicht noch einmal raus.", slot)}
      <p class="auth-msg" id="msg" role="status" aria-live="polite"></p>
    </div>
    ${ui.renderFooter(ui.config, anim)}`;
    },
    script: RECAP_SCRIPT,
  });
  return { ...base, style: base.style + STYLE };
}

// One line about a recap for the page: what it covers and whether the automatic one went out.
export function recapInfo(kind, recap, sentNow = false) {
  const range = kind === "weekly"
    ? `${new Date(recap.week.monday * 86_400_000).toLocaleDateString("de-DE", { day: "numeric", month: "short", timeZone: "UTC" })} – ${new Date(recap.week.sunday * 86_400_000).toLocaleDateString("de-DE", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}`
    : `${String(recap.month.month + 1).padStart(2, "0")}/${recap.month.year}`;
  const state = sentNow
    ? recap.complete ? "gesendet – automatisch geht er nicht noch einmal raus" : "gesendet (Zwischenstand)"
    : recap.sent ? "automatisch schon gesendet" : recap.complete ? "noch nicht gesendet" : `Zwischenstand bis ${when(Date.now())}`;
  return `${range}: ${state}`;
}

// ---------- /admin/links: live editor for socials and links (D1 override for config.json) ----------

const LINKS_STYLE = `
  .link-editor-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
  .link-item {
    display: flex; flex-direction: column; gap: 8px; padding: 12px 14px;
    border-radius: 12px; background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .06), rgba(255, 255, 255, .015)), rgba(6, 11, 22, .40); border: 1px solid rgba(255, 255, 255, .12); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .14);
  }
  .link-item.is-header { border-left: 3px solid var(--accent); background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .07), rgba(255, 255, 255, .02)), color-mix(in oklab, var(--accent) 10%, rgba(6, 11, 22, .40)); }
  .link-item-head { display: flex; gap: 8px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
  .link-item-title { font-weight: 600; font-size: .86rem; color: var(--accent); }
  .link-item-actions { display: flex; gap: 6px; align-items: center; }
  .link-item-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .link-item-grid input[type=text] { width: 100%; }
  .link-item-grid .span-all { grid-column: 1 / -1; }
  .icon-field { display: flex; gap: 6px; align-items: center; min-width: 0; }
  .icon-field input[type=text] { flex: 1 1 auto; min-width: 0; }
  @media (max-width: 560px) { .link-item-grid { grid-template-columns: 1fr; } }
  .icon-preview {
    width: 34px; height: 34px; flex: 0 0 34px; border-radius: 9px;
    border: 1px solid var(--border); background: rgba(255, 255, 255, .06);
    display: grid; place-items: center; overflow: hidden; color: var(--text);
  }
  .icon-preview .icon { width: 18px; height: 18px; display: block; object-fit: contain; }
  .icon-preview .icon.brand { background-color: currentColor; -webkit-mask: var(--icon) center / contain no-repeat; mask: var(--icon) center / contain no-repeat; }
  .icon-preview-empty { font-size: .8rem; opacity: .45; }
  .uploaded-icons-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; margin-top: 10px; }
  .uploaded-icon-card {
    display: flex; gap: 10px; align-items: center; padding: 10px 12px;
    border-radius: 12px; background: linear-gradient(160deg var(--in-oklab), rgba(255, 255, 255, .06), rgba(255, 255, 255, .015)), rgba(6, 11, 22, .40); border: 1px solid rgba(255, 255, 255, .12); box-shadow: inset 0 1px 0 rgba(255, 255, 255, .14);
  }
  .uploaded-icon-meta { flex: 1 1 auto; min-width: 0; }
  .uploaded-icon-name { display: block; font-weight: 600; font-size: .84rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .uploaded-icon-path { display: block; font-size: .74rem; opacity: .65; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .link-editor-bar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; justify-content: space-between; }
`;

const LINKS_SCRIPT = String.raw`
const state = window.__LINKS_INIT__ || { socials: [], links: [], custom: false, icons: [] };
const socialsEl = document.getElementById("socials-list");
const linksEl = document.getElementById("links-list");
const iconsEl = document.getElementById("uploaded-icons-list");
const hintsEl = document.getElementById("icon-hints");
const fileInput = document.getElementById("icon-file-input");
const sourceTag = document.getElementById("source-tag");
const resetBtn = document.getElementById("reset-links");
const DEFAULT_HINTS = ["github", "x", "reddit", "discord", "fluxer", "steam", "youtube", "youtubemusic", "tiktok", "twitch", "package", "/icons/vrchat.svg", "/icons/nintendo.svg", "/icons/medal.png"];
let uploadTarget = null;

function escAttr(v) {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function previewInner(icon) {
  const s = String(icon ?? "").trim();
  if (!s) return '<span class="icon-preview-empty" aria-hidden="true">·</span>';
  if (/^(https?:\/\/|\/)/.test(s)) {
    const clean = s.replace(/['"()\\\s]/g, "");
    if (/\.svg($|\?|#)/i.test(clean)) {
      return '<span class="icon brand" style="--icon:url(\'' + escAttr(clean) + '\')" aria-hidden="true"></span>';
    }
    return '<img class="icon" src="' + escAttr(clean) + '" alt="" aria-hidden="true">';
  }
  return '<span class="icon-preview-empty" aria-hidden="true">★</span>';
}

function renderHints() {
  const all = [...state.icons.map((ic) => ic.path), ...DEFAULT_HINTS];
  hintsEl.innerHTML = all.map((v) => '<option value="' + escAttr(v) + '">').join("");
}

function renderUploadedIcons() {
  if (!state.icons.length) {
    iconsEl.innerHTML = '<p class="hint">Noch keine eigenen Icons hochgeladen. Erlaubt: SVG, PNG, WebP, JPEG (max. 64 KB).</p>';
    return;
  }
  iconsEl.innerHTML = '<div class="uploaded-icons-grid">' + state.icons.map((ic) =>
    '<div class="uploaded-icon-card">'
    + '<span class="icon-preview">' + previewInner(ic.path) + '</span>'
    + '<span class="uploaded-icon-meta">'
    + '<span class="uploaded-icon-name" title="' + escAttr(ic.name || ic.path) + '">' + escAttr(ic.name || ic.path) + '</span>'
    + '<code class="uploaded-icon-path" title="' + escAttr(ic.path) + '">' + escAttr(ic.path) + '</code>'
    + '</span>'
    + '<button class="auth-btn danger small" type="button" data-del-icon="' + escAttr(ic.hash) + '">Entfernen</button>'
    + '</div>'
  ).join("") + '</div>';
}

function iconFieldHtml(value, spanAll = false) {
  return '<div class="icon-field' + (spanAll ? ' span-all' : '') + '">'
    + '<span class="icon-preview" data-preview="1">' + previewInner(value) + '</span>'
    + '<input type="text" data-k="icon" list="icon-hints" placeholder="Icon oder /icon/…" value="' + escAttr(value) + '">'
    + '<button class="auth-btn secondary small" type="button" data-upload="1" title="Eigenes Icon hochladen (SVG, PNG, WebP, JPEG)">Upload</button>'
    + '</div>';
}

function moveItem(list, index, delta) {
  const next = index + delta;
  if (next < 0 || next >= list.length) return;
  const tmp = list[index];
  list[index] = list[next];
  list[next] = tmp;
  renderAll();
}

function renderRowControls(list, index, label) {
  return '<div class="link-item-actions">'
    + '<button class="auth-btn secondary small" type="button" data-move="-1" aria-label="' + escAttr(label) + ' nach oben"' + (index === 0 ? " disabled" : "") + '>↑</button>'
    + '<button class="auth-btn secondary small" type="button" data-move="1" aria-label="' + escAttr(label) + ' nach unten"' + (index === list.length - 1 ? " disabled" : "") + '>↓</button>'
    + '<button class="auth-btn danger small" type="button" data-del="1">Entfernen</button>'
    + '</div>';
}

function renderSocials() {
  if (!state.socials.length) {
    socialsEl.innerHTML = '<li class="hint">Keine Social-Icons.</li>';
    return;
  }
  socialsEl.innerHTML = state.socials.map((s, i) => '<li class="link-item" data-i="' + i + '">'
    + '<div class="link-item-head"><span class="link-item-title">Icon ' + (i + 1) + '</span>' + renderRowControls(state.socials, i, s.label || "Icon") + '</div>'
    + '<div class="link-item-grid">'
    + '<input type="text" data-k="label" placeholder="Label (z. B. GitHub)" value="' + escAttr(s.label) + '">'
    + '<input type="text" data-k="url" placeholder="https://…" value="' + escAttr(s.url) + '">'
    + iconFieldHtml(s.icon, true)
    + '</div></li>').join("");
}

function renderLinks() {
  if (!state.links.length) {
    linksEl.innerHTML = '<li class="hint">Keine Links.</li>';
    return;
  }
  linksEl.innerHTML = state.links.map((l, i) => {
    const isHeader = l.type === "header";
    return '<li class="link-item' + (isHeader ? " is-header" : "") + '" data-i="' + i + '">'
      + '<div class="link-item-head"><span class="link-item-title">' + (isHeader ? "Überschrift" : "Link") + '</span>' + renderRowControls(state.links, i, l.label || "Eintrag") + '</div>'
      + (isHeader
        ? '<div class="link-item-grid"><input class="span-all" type="text" data-k="label" placeholder="Abschnittstitel (z. B. Projects)" value="' + escAttr(l.label) + '"></div>'
        : '<div class="link-item-grid">'
          + '<input type="text" data-k="label" placeholder="Label" value="' + escAttr(l.label) + '">'
          + '<input type="text" data-k="url" placeholder="https://… oder /mods" value="' + escAttr(l.url) + '">'
          + iconFieldHtml(l.icon)
          + '<input type="text" data-k="description" placeholder="Beschreibung (optional)" value="' + escAttr(l.description) + '">'
          + '</div>')
      + '</li>';
  }).join("");
}

function updateSource() {
  sourceTag.textContent = state.custom ? "Eigene Links aus D1 aktiv" : "Standard aus config.json aktiv";
  resetBtn.disabled = !state.custom;
}

function renderAll() {
  renderHints();
  renderUploadedIcons();
  renderSocials();
  renderLinks();
  updateSource();
}

function pickUpload(target) {
  uploadTarget = target;
  fileInput.value = "";
  fileInput.click();
}

function readDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Datei konnte nicht gelesen werden."));
    reader.readAsDataURL(file);
  });
}

fileInput.addEventListener("change", async () => {
  const file = fileInput.files && fileInput.files[0];
  const target = uploadTarget;
  uploadTarget = null;
  if (!file) return;
  if (file.size > 64 * 1024) {
    say("Icon zu groß (max. 64 KB).", true);
    return;
  }
  try {
    say("Lädt Icon hoch …");
    const dataUrl = await readDataUrl(file);
    const res = await api("/admin/links/icon/upload", { name: file.name, dataUrl });
    const icon = res.icon;
    if (!state.icons.some((ic) => ic.hash === icon.hash)) state.icons.unshift(icon);
    if (target && target.list[target.index]) {
      target.list[target.index].icon = icon.path;
      say("Icon hochgeladen und eingesetzt – jetzt noch „Speichern“ klicken.");
    } else {
      say("Icon hochgeladen: " + icon.path);
    }
    renderAll();
  } catch (err) {
    say(why(err), true);
  }
});

function bindList(el, list) {
  el.addEventListener("input", (e) => {
    const li = e.target.closest("li[data-i]");
    const k = e.target.dataset.k;
    if (!li || !k) return;
    list[Number(li.dataset.i)][k] = e.target.value;
    if (k === "icon") {
      const p = li.querySelector("[data-preview]");
      if (p) p.innerHTML = previewInner(e.target.value);
    }
  });
  el.addEventListener("click", (e) => {
    const li = e.target.closest("li[data-i]");
    if (!li) return;
    const i = Number(li.dataset.i);
    if (e.target.dataset.move) moveItem(list, i, Number(e.target.dataset.move));
    if (e.target.dataset.upload) pickUpload({ list, index: i });
    if (e.target.dataset.del) {
      list.splice(i, 1);
      renderAll();
    }
  });
}

iconsEl.addEventListener("click", (e) => {
  const hash = e.target.dataset.delIcon;
  if (!hash) return;
  if (!confirm("Dieses hochgeladene Icon wirklich löschen?")) return;
  busy(e.target, async () => {
    await api("/admin/links/icon/delete", { hash });
    state.icons = state.icons.filter((ic) => ic.hash !== hash);
    renderAll();
    say("Icon gelöscht.");
  });
});

document.getElementById("upload-icon-btn").addEventListener("click", () => pickUpload(null));

bindList(socialsEl, state.socials);
bindList(linksEl, state.links);

document.getElementById("add-social").addEventListener("click", () => {
  state.socials.push({ label: "", url: "", icon: "" });
  renderAll();
});
document.getElementById("add-link").addEventListener("click", () => {
  state.links.push({ label: "", url: "", icon: "", description: "" });
  renderAll();
});
document.getElementById("add-header").addEventListener("click", () => {
  state.links.push({ type: "header", label: "" });
  renderAll();
});

document.getElementById("save-links").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  say("Speichert …");
  const res = await api("/admin/links/save", { socials: state.socials, links: state.links });
  state.socials.splice(0, state.socials.length, ...(res.socials || []));
  state.links.splice(0, state.links.length, ...(res.links || []));
  state.custom = Boolean(res.custom);
  renderAll();
  say("Gespeichert – überall sichtbar nach spätestens einer Minute.");
}));

resetBtn.addEventListener("click", (e) => {
  if (!confirm("Eigene Links aus D1 löschen und wieder config.json verwenden?")) return;
  busy(e.currentTarget, async () => {
    const res = await api("/admin/links/reset");
    state.socials.splice(0, state.socials.length, ...(res.socials || []));
    state.links.splice(0, state.links.length, ...(res.links || []));
    state.custom = Boolean(res.custom);
    renderAll();
    say("Zurückgesetzt auf config.json.");
  });
});

renderAll();
`;

export function linksPage(ui, { socials, links, custom, icons = [] }) {
  const initJson = JSON.stringify({ socials, links, custom, icons }).replace(/</g, "\\u003c");
  const base = page(ui, {
    path: "/admin/links",
    title: "Links",
    content: (anim) => {
      const top = `${back(ui, anim, "/admin", "Verwaltung")}\n    <h1${anim()}>Links</h1>`;
      const slot = anim();
      return `
    ${top}
    <div class="auth">
      <input type="file" id="icon-file-input" accept="image/svg+xml,image/png,image/webp,image/jpeg,.svg,.png,.webp,.jpg,.jpeg" hidden>
      <datalist id="icon-hints"></datalist>
      <section class="auth-card"${slot}>
        <div class="link-editor-bar">
          <span class="tag" id="source-tag"></span>
          <div class="row">
            <button class="auth-btn" type="button" id="save-links">Speichern</button>
            <button class="auth-btn secondary" type="button" id="reset-links">Auf config.json zurücksetzen</button>
          </div>
        </div>
        <p class="auth-msg" id="msg" role="status" aria-live="polite" style="margin-top:10px"></p>
        <p class="hint">Änderungen werden in D1 gespeichert und ersetzen <code>config.json</code> ohne Git-Push (Cache: 1 Minute). Leere Einträge oder ungültige URLs werden beim Speichern übersprungen.</p>
      </section>
      <section class="auth-card"${slot}>
        <h2>Social-Icons</h2>
        <ul class="link-editor-list" id="socials-list"></ul>
        <p style="margin-top:12px"><button class="auth-btn secondary small" type="button" id="add-social">+ Social-Icon hinzufügen</button></p>
      </section>
      <section class="auth-card"${slot}>
        <h2>Links &amp; Überschriften</h2>
        <p class="hint">Einfache Links ohne Beschreibung und ohne GitHub-Repo werden auf der Startseite automatisch in einem 2-Spalten-Grid gruppiert.</p>
        <ul class="link-editor-list" id="links-list"></ul>
        <p class="row" style="margin-top:12px">
          <button class="auth-btn secondary small" type="button" id="add-link">+ Link hinzufügen</button>
          <button class="auth-btn secondary small" type="button" id="add-header">+ Überschrift hinzufügen</button>
        </p>
      </section>
      <section class="auth-card"${slot}>
        <div class="link-editor-bar">
          <h2 style="margin:0">Hochgeladene Icons</h2>
          <button class="auth-btn secondary small" type="button" id="upload-icon-btn">+ Icon hochladen</button>
        </div>
        <p class="hint">Eigene SVGs werden automatisch wie die anderen Icons eingefärbt; PNG, WebP und JPEG behalten ihre Originalfarben. Du kannst Icons auch direkt per <strong>Upload</strong> in einer Zeile einsetzen.</p>
        <div id="uploaded-icons-list"></div>
      </section>
    </div>
    ${ui.renderFooter(ui.config, anim)}`;
    },
    script: `window.__LINKS_INIT__ = ${initJson};\n${LINKS_SCRIPT}`,
  });
  return { ...base, style: base.style + STYLE + LINKS_STYLE };
}

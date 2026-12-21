// The actions of the listening history page (suspicious songs, not on VocaDB, search, rename,
// delete, corrections, clean), shared by the local page (scripts/fix-ui.mjs, a Node server that
// keeps the token) and the owner's page on the site (/admin/music, which runs them in the browser,
// logged in with a passkey). client = createClient() from listens-core.mjs.

import {
  UNKNOWN_ARTIST, applyClean, deleteListens, matchListens, notFoundSongs, planClean, planCleanFor, removeAlias,
  markReviewed, setArtistAlias, setSongAlias, songsOf, suggestion, suspiciousSongs, unmarkReviewed,
} from "./listens-core.mjs";
import { lookupSong, vocadbFacts } from "./song-lookup.mjs";

// A mistake in what was asked (shown as it is), unlike a failure of the worker or a database.
export class UserError extends Error {}

export function createEndpoints({ client, shown: SHOWN = 40 }) {
  // Songs hidden with "Skip" stay hidden until the page (browser) or the server (fix-ui.mjs) stops (keys: artist + title, lower case).
  const hidden = new Set();
  const songKey = (artist, track) => `${artist}\u001f${track}`.toLowerCase();

  // Changes run one after the other: every one ends with a clean of the whole history, and two
  // cleans at once would work on the same listens.
  let writing = Promise.resolve();
  function exclusive(task) {
    const run = writing.then(task).finally(() => { historyLoad = null; });
    writing = run.catch(() => {});
    return run;
  }

  // Every listen, shared for a few seconds: the page loads the suspicious and the not-found songs at
  // the same time, and both need the whole history (one load instead of two). A change made here
  // starts anew (see exclusive()).
  const HISTORY_REUSE_MS = 5000;
  let historyLoad = null;
  function loadHistory() {
    if (historyLoad && Date.now() - historyLoad.at < HISTORY_REUSE_MS) return historyLoad.promise;
    const load = { at: Infinity, promise: client.allListens() }; // reused while it runs, too
    historyLoad = load;
    load.promise.then(() => { load.at = Date.now(); }, () => { if (historyLoad === load) historyLoad = null; });
    return load.promise;
  }

  const str = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

  // The summary of a clean plan for the page (the full lists can be long, so they are capped).
  const planSummary = (plan) => ({
    checked: plan.checked,
    renames: plan.changes.length,
    songs: plan.renamed.length,
    duplicates: plan.duplicates.length,
    renamed: plan.renamed.slice(0, 500).map(({ from, to, count }) => ({ from, to, count })),
    duplicateList: plan.duplicates.slice(0, 100).map(({ played, artist, track }) => ({ played, artist, track })),
  });

  // Applies the rules and corrections to the whole history, as listens.mjs does after each change.
  async function cleanNow() {
    const plan = await planCleanFor(client);
    const done = plan.changes.length || plan.duplicates.length ? await applyClean(client, plan) : { renamed: 0, removed: 0 };
    return { ...planSummary(plan), done };
  }

  // The stored songs of the latest load (for the videos a lookup needs), by artist + title.
  let knownSongs = new Map();
  function rememberSongs(listens) {
    knownSongs = new Map(songsOf(listens).map((s) => [songKey(s.artist, s.track), s]));
    return listens;
  }

  const ENDPOINTS = {
    // listens.mjs suspicious [--all], without the songs hidden in this session.
    async suspicious({ all }) {
      const [history, reviewedRows] = await Promise.all([loadHistory(), client.reviewedRows()]);
      const { found, songs, reviewed } = suspiciousSongs(rememberSongs(history), reviewedRows);
      const visible = found.filter((s) => !hidden.has(songKey(s.artist, s.track)));
      const shown = all ? visible : visible.slice(0, SHOWN);
      return {
        songs,
        found: found.length,
        listens: found.reduce((sum, s) => sum + s.listens, 0),
        hidden: found.length - visible.length,
        reviewed,
        more: visible.length - shown.length,
        list: shown.map((s) => ({
          artist: s.artist,
          track: s.track,
          listens: s.listens,
          last: s.last.played,
          reasons: s.reasons,
          command: s.command,
          sent: s.sent.filter(([a, t]) => a !== s.artist || t !== s.track),
          suggestion: suggestion(s),
        })),
      };
    },

    // Songs vocadb-sync.mjs looked up but VocaDB didn't know, most played first: often a video title
    // split wrongly, else a song VocaDB has no entry for. Joined here from the listens and GET
    // /1/admin/meta, so the worker only reads its rows.
    async notFound({ all }) {
      const [history, metaRows, reviewedRows] = await Promise.all([loadHistory(), client.metaRows(), client.reviewedRows()]);
      const { found, looked, reviewed } = notFoundSongs(rememberSongs(history), metaRows, reviewedRows);
      const shown = all ? found : found.slice(0, SHOWN);
      return {
        found: found.length,
        listens: found.reduce((sum, s) => sum + s.listens, 0),
        looked,
        reviewed,
        more: found.length - shown.length,
        list: shown.map((s) => ({
          artist: s.artist,
          track: s.track,
          listens: s.listens,
          last: s.last.played,
          checked: s.checked,
          video: s.videos[0] ?? null,
          sent: s.sent.filter(([a, t]) => a !== s.artist || t !== s.track),
        })),
      };
    },

    // vocadb-sync.mjs for one song (e.g. right after correcting its name): looks it up on VocaDB as
    // strictly as the sync does and stores the result the same way (POST /1/admin/meta).
    async vocadbAgain(body) {
      const artist = str(body.artist);
      const track = str(body.track);
      if (!artist || !track) throw new UserError("artist and track are needed");
      rememberSongs(await loadHistory());
      const song = knownSongs.get(songKey(artist, track));
      if (!song) throw new UserError(`"${artist} – ${track}" isn't in the history under this name; the next vocadb-sync run looks up whatever it is called now.`);
      const facts = await vocadbFacts({ artist: song.artist, track: song.track, videos: song.videos });
      await client.api("meta", {
        set: [{
          artist: song.artist, track: song.track, vocadbId: facts?.vocadbId ?? null, artistId: facts?.artistId ?? null,
          voices: facts?.voices ?? [], year: facts?.year ?? null, genres: facts?.genres ?? [],
        }],
      });
      const vocadbId = Number.isSafeInteger(facts?.vocadbId) && facts.vocadbId > 0 ? facts.vocadbId : null;
      return {
        artist: song.artist,
        track: song.track,
        found: Boolean(facts),
        ...(facts && { how: facts.how, voices: facts.voices, year: facts.year, genres: facts.genres, url: vocadbId ? `https://vocadb.net/S/${vocadbId}` : null }),
      };
    },

    async hide({ artist, track }) {
      if (!str(artist) || !str(track)) throw new UserError("artist and track are needed");
      hidden.add(songKey(str(artist), str(track)));
      return { hidden: hidden.size };
    },

    async unhideAll() {
      const count = hidden.size;
      hidden.clear();
      return { unhidden: count };
    },

    // listens.mjs rename-song <artist> <title> <new title> [--artist <new artist>], or with everySong
    // rename-artist <artist> <new name>; both set the correction and then clean the whole history.
    rename(body) {
      const artist = str(body.artist);
      const track = str(body.track);
      const newArtist = str(body.newArtist);
      const newTrack = str(body.newTrack);
      if (!artist || !newArtist) throw new UserError("Fill in the artist.");
      if (newArtist === UNKNOWN_ARTIST) throw new UserError("Fill in the real artist.");
      return exclusive(async () => {
        let message;
        if (body.everySong) {
          if (newArtist === artist) throw new UserError("The new artist is the same as the old one.");
          await setArtistAlias(client, { artist, newArtist });
          message = `"${artist}" now counts as "${newArtist}" (also for future scrobbles).`;
        } else {
          if (!track || !newTrack) throw new UserError("Fill in the title.");
          if (newArtist === artist && newTrack === track) throw new UserError("Nothing to change.");
          // As rename-song without --artist when the artist stays.
          const changedArtist = newArtist === artist ? null : newArtist;
          await setSongAlias(client, { artist, track, newArtist: changedArtist, newTrack });
          message = `"${artist} – ${track}" now counts as "${changedArtist ?? artist} – ${newTrack}" (also for future scrobbles).`;
        }
        return { message, clean: await cleanNow() };
      });
    },

    // listens.mjs find <text>: the matching listens grouped by song, most played first.
    async find({ text }) {
      const needle = str(text);
      if (!needle) throw new UserError("Type something to search for.");
      const found = matchListens(rememberSongs(await client.allListens()), needle);
      const songs = new Map();
      for (const l of found) {
        const label = `${l.artist}\u001f${l.track}`; // as listens.mjs: exact stored names
        const song = songs.get(label) ?? { artist: l.artist, track: l.track, count: 0, listens: [] };
        song.count++;
        song.listens.push(l);
        songs.set(label, song);
      }
      const list = [...songs.values()].sort((a, b) => b.count - a.count).map((s) => ({
        ...s,
        more: Math.max(0, s.listens.length - 100),
        listens: s.listens.slice(-100).reverse(), // the latest 100, newest first
      }));
      return { listens: found.length, songs: list };
    },

    // listens.mjs delete <id> --yes, but for exactly the listens shown (an id alone could also
    // match another song played in the same millisecond).
    delete({ listens }) {
      const doomed = (Array.isArray(listens) ? listens : [])
        .filter((l) => Number.isFinite(l?.played) && typeof l.artist === "string" && typeof l.track === "string")
        .map(({ played, artist, track }) => ({ played, artist, track }));
      if (!doomed.length) throw new UserError("No listens given.");
      return exclusive(async () => ({ deleted: await deleteListens(client, doomed) }));
    },

    // Suggestions from VocaDB / MusicBrainz (scripts/lib/song-lookup.mjs) for a stored song; the form's
    // current values (title, newArtist) are the search terms, so an edited field searches for that.
    async lookup(body) {
      const artist = str(body.artist);
      const track = str(body.track);
      if (!artist || !track) throw new UserError("artist and track are needed");
      if (!knownSongs.has(songKey(artist, track))) rememberSongs(await client.allListens());
      const song = knownSongs.get(songKey(artist, track));
      const newArtist = str(body.newArtist);
      return lookupSong({
        titles: [str(body.title), track],
        artist: newArtist && newArtist !== UNKNOWN_ARTIST ? newArtist : null,
        videos: song?.videos ?? [],
        // The spelling the site already uses wins (not the song's own, wrong one).
        siteSongs: [...knownSongs.values()].filter((s) => s !== song),
      });
    },

    // listens.mjs mark-ok / unmark-ok / marked-ok: songs that look misparsed but are right, kept in
    // D1 so "suspicious" and the weekly recap leave them out (unlike "Skip", which lasts until the
    // server stops).
    async markOk({ artist, track }) {
      if (!str(artist) || !str(track)) throw new UserError("artist and track are needed");
      await markReviewed(client, { artist: str(artist), track: str(track) });
      return { message: "Marked as right." };
    },
    async unmarkOk({ artist, track }) {
      if (!str(artist) || !str(track)) throw new UserError("artist and track are needed");
      const result = await unmarkReviewed(client, { artist: str(artist), track: str(track) });
      if (!result.changed) throw new UserError("This song wasn't marked (maybe already removed).");
      return { message: "Mark removed." };
    },
    async reviewed() {
      return { reviewed: await client.reviewedRows() };
    },

    async aliases() {
      return { aliases: await client.aliasRows() };
    },

    // listens.mjs unalias <artist> [<title>]: removes the correction, then cleans if there was one.
    unalias({ artist, track }) {
      if (!str(artist)) throw new UserError("artist is needed");
      return exclusive(async () => {
        const result = await removeAlias(client, { artist: str(artist), track: str(track) });
        if (!result.changed) throw new UserError("No such correction (maybe already removed).");
        return { message: "Correction removed.", clean: await cleanNow() };
      });
    },

    // listens.mjs clean [--dry-run].
    clean({ dryRun }) {
      if (dryRun) return client.allListens().then(async (listens) => planSummary(planClean(listens, await client.aliasRows())));
      return exclusive(cleanNow);
    },
  };
  return ENDPOINTS;
}

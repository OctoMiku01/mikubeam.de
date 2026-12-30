// Live VRChat Creator Companion (VCC / VPM) package listing for /vpm.
// Fetches https://vpm.mikubeam.de/index.json, caches it for 1 hour in Cloudflare's cache
// (with up to 7 days stale fallback), and uses zero D1 reads.

export const VPM_LISTING_URL = "https://vpm.mikubeam.de/index.json";
export const VPM_SITE_URL = "https://vpm.mikubeam.de";
export const VPM_REPO_URL = "https://github.com/OctoMiku01/vpm";

const FRESH_MS = 60 * 60 * 1000;
const KEEP_S = 7 * 24 * 60 * 60;
const FETCH_TIMEOUT_MS = 3500;
const CACHE_KEY = "https://cache.mikubeam.internal/vpm/v1/index";

function safeHttpsUrl(value) {
  try {
    const u = new URL(String(value ?? "").trim());
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function safeHttpUrl(value) {
  try {
    const u = new URL(String(value ?? "").trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

const MAX_VPM_BYTES = 512 * 1024;
const MAX_VPM_PACKAGES = 100;
const MAX_VPM_VERSIONS = 100;
const MAX_VPM_DEPS = 32;

// Strict vcc:// deep link builder so safeUrl() stays restricted to standard web schemes.
export function vccAddRepoUrl(listingUrl = VPM_LISTING_URL) {
  const safe = safeHttpUrl(listingUrl);
  if (!safe || !safe.startsWith("https://")) return "#";
  return `vcc://vpm/addRepo?url=${encodeURIComponent(safe)}`;
}

// Compares semver strings (returns >0 if a > b). Stable releases rank above prereleases of the same core.
export function compareSemver(a, b) {
  const parse = (v) => {
    const [core, pre = ""] = String(v ?? "").trim().replace(/^v/i, "").split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { nums, pre: pre ? pre.split(".") : [] };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length, 3); i++) {
    const diff = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (diff) return diff;
  }
  if (!pa.pre.length && pb.pre.length) return 1;
  if (pa.pre.length && !pb.pre.length) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const diff = Number(x) - Number(y);
      if (diff) return diff;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

const cleanText = (v, max = 300) => {
  const s = String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : "";
};

export function parseVpmIndex(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rawPackages = raw.packages && typeof raw.packages === "object" ? raw.packages : {};
  const packages = [];

  for (const [pkgId, entry] of Object.entries(rawPackages).slice(0, MAX_VPM_PACKAGES)) {
    const versionsObj = entry?.versions && typeof entry.versions === "object" ? entry.versions : null;
    if (!versionsObj) continue;
    const versions = Object.values(versionsObj)
      .slice(0, MAX_VPM_VERSIONS)
      .filter((v) => v && typeof v === "object" && v.version)
      .sort((a, b) => compareSemver(b.version, a.version));
    if (!versions.length) continue;

    const latest = versions[0];
    const id = cleanText(latest.name || pkgId, 120);
    if (!id) continue;

    const deps = latest.vpmDependencies && typeof latest.vpmDependencies === "object"
      ? Object.entries(latest.vpmDependencies)
        .filter(([k, v]) => k && v)
        .slice(0, MAX_VPM_DEPS)
        .map(([name, range]) => ({ name: cleanText(name, 120), range: cleanText(range, 60) }))
      : [];

    const keywords = Array.isArray(latest.keywords)
      ? latest.keywords.map((k) => cleanText(k, 40)).filter(Boolean).slice(0, 8)
      : [];

    packages.push({
      id,
      displayName: cleanText(latest.displayName || id, 120),
      description: cleanText(latest.description, 500),
      version: cleanText(latest.version, 60),
      unity: cleanText(latest.unity, 30),
      license: cleanText(latest.license, 40),
      url: safeHttpsUrl(latest.url),
      documentationUrl: safeHttpUrl(latest.documentationUrl),
      changelogUrl: safeHttpUrl(latest.changelogUrl),
      licensesUrl: safeHttpUrl(latest.licensesUrl),
      keywords,
      dependencies: deps,
      versions: versions.slice(0, 5).map((v) => ({
        version: cleanText(v.version, 60),
        url: safeHttpsUrl(v.url),
      })),
    });
  }

  packages.sort((a, b) => a.displayName.localeCompare(b.displayName, "en"));

  return {
    name: cleanText(raw.name || "VRChat Tools", 120),
    description: cleanText(raw.description, 300),
    url: safeHttpUrl(raw.url) || VPM_LISTING_URL,
    infoUrl: safeHttpUrl(raw.infoLink?.url) || VPM_REPO_URL,
    packages,
  };
}

async function fetchVpmListing() {
  const res = await fetch(VPM_LISTING_URL, {
    headers: { accept: "application/json", "user-agent": "mikubeam.de" },
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    res.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  const len = Number(res.headers.get("content-length") || 0);
  if (len > MAX_VPM_BYTES) {
    res.body?.cancel?.().catch(() => {});
    throw new Error("VPM listing too large");
  }
  const text = await res.text();
  if (text.length > MAX_VPM_BYTES) throw new Error("VPM listing too large");
  const parsed = parseVpmIndex(JSON.parse(text));
  if (!parsed) throw new Error("Invalid VPM listing");
  return parsed;
}

export async function getVpmListing(ctx) {
  const cache = caches.default;
  const key = new Request(CACHE_KEY);
  const cached = await cache.match(key);
  let stored = null;
  if (cached) {
    try { stored = await cached.json(); } catch {}
  }
  const fresh = stored && Date.now() - stored.fetchedAt < FRESH_MS;
  if (fresh) return stored.data;

  const refresh = async () => {
    try {
      const data = await fetchVpmListing();
      await cache.put(key, new Response(JSON.stringify({ fetchedAt: Date.now(), data }), {
        headers: { "content-type": "application/json", "cache-control": `max-age=${KEEP_S}` },
      }));
      return data;
    } catch (err) {
      console.warn(`VPM listing: ${err.message}`);
      return stored?.data ?? null;
    }
  };

  if (stored?.data) {
    ctx?.waitUntil?.(refresh());
    return stored.data;
  }
  return refresh();
}

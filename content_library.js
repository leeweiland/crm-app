// Videos to send from the composer's Videos tab (Lee, 2026-11-26; Shorts +
// Drive in both apps 2026-11-30): YouTube long-forms AND Shorts from all
// three brands (Lee Weiland, Pacific Rim Athletics, Powerbatics), plus our
// Google Drive videos. "UULF"/"UUSH" + channel id are YouTube's own
// long-form-only / Shorts-only uploads lists. Read on demand with a 3-hour
// cache, never polled in the background. API key = public videos only.
// SAME FILE in crm-app and chat-app -- change both.
export const YT_BRANDS = [
  { key: "LW", name: "Lee Weiland", channel: "x7p3BDXwZipPsqqadBj_XQ" },
  { key: "PRA", name: "Pacific Rim Athletics", channel: "QvclKQ3IbjuPOGIl43nOuQ" },
  { key: "PB", name: "Powerbatics", channel: "TgJ5SgNdkmnGbQ_TRkenHA" },
];
const KINDS = [{ kind: "long", prefix: "UULF" }, { kind: "short", prefix: "UUSH" }];
const TTL = 3 * 60 * 60 * 1000;
let cache = null, cacheAt = 0, loading = null;

async function fetchList(brand, kind, prefix, key) {
  const out = [];
  let pageToken = "";
  for (let i = 0; i < 20; i++) {
    const u = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,status&maxResults=50&playlistId=${prefix}${brand.channel}&key=${key}` + (pageToken ? `&pageToken=${pageToken}` : "");
    const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    if (r.status === 404) return out; // a channel with no Shorts has no UUSH list
    if (!r.ok) throw new Error(j.error?.message || `YouTube ${r.status}`);
    for (const it of j.items || []) {
      if (it.status?.privacyStatus && it.status.privacyStatus !== "public") continue;
      const sn = it.snippet || {}, th = sn.thumbnails || {};
      const id = sn.resourceId?.videoId;
      if (!id) continue;
      out.push({
        source: "youtube", kind, brand: brand.key, brandName: brand.name, id,
        title: sn.title || "", publishedAt: sn.publishedAt || "",
        thumb: (th.medium || th.high || th.default || {}).url || `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
        url: kind === "short" ? `https://youtube.com/shorts/${id}` : `https://youtu.be/${id}`,
      });
    }
    pageToken = j.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

export async function getAllYouTube() {
  if (cache && Date.now() - cacheAt < TTL) return cache;
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) throw new Error("YOUTUBE_API_KEY not set");
  const jobs = YT_BRANDS.flatMap(b => KINDS.map(k => fetchList(b, k.kind, k.prefix, key).catch(e => { console.error("[content yt]", b.key, k.kind, e.message); return []; })));
  loading = loading || Promise.all(jobs)
    .then(lists => {
      const all = lists.flat().sort((a, b) => (b.publishedAt || "").localeCompare(a.publishedAt || ""));
      if (all.length) { cache = all; cacheAt = Date.now(); }
      return all.length ? all : (cache || []);
    })
    .finally(() => { loading = null; });
  return loading;
}

// Every word of the query has to appear in the title (any order).
export function matchesQuery(text, q) {
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  const t = String(text || "").toLowerCase();
  return words.every(w => t.includes(w));
}

// opts.brands (["LW","PRA","PB"]) / opts.kinds (["long","short"]) narrow
// the list -- the composer's YouTube channel + Long/Shorts toggles.
export async function searchYouTube(q, limit = 60, opts = {}) {
  const all = await getAllYouTube();
  const brands = opts.brands && opts.brands.length ? opts.brands : null;
  const kinds = opts.kinds && opts.kinds.length ? opts.kinds : null;
  return all.filter(v => (!q || matchesQuery(v.title, q)) && (!brands || brands.includes(v.brand)) && (!kinds || kinds.includes(v.kind))).slice(0, limit);
}

// The composer's "All / Drive / YouTube" filter, read from a request URL.
export function contentFilterFromUrl(url) {
  const src = ["drive", "youtube"].includes(url.searchParams.get("src")) ? url.searchParams.get("src") : "all";
  const list = (k) => (url.searchParams.get(k) || "").split(",").map(s => s.trim()).filter(Boolean);
  return { src, brands: src === "youtube" ? list("brands") : [], kinds: src === "youtube" ? list("kinds") : [] };
}

// ── Google Drive videos (lee@pacificrimathletics.com, all drives) ──────────
// Only OUR content: chat-app's student upload folders are skipped, and so is
// anything named like a private call recording (1;1s, kickoffs, Zoom
// recordings) -- those must never go out to a lead or student.
export const DRIVE_SKIP_FOLDERS = [
  "1ai5fTDbgvjYGEvH_IjR0WWCu3TQwJ_6O", // chat profile photos
  "1Da9BVFV5N8vRAEJiPHOSyabGkNPnUhqw", // chat images
  "1jal8c6AEV0xb9LOUGi2snkoZjBth9a6Y", // chat videos
  "1He6NLZU0g9YNiG87C8Vhn2AKfrT6Cz-j", // intake forms
  "1fOczxxstyKr9oaBnDvo4cDRhpgl_CWxG", // client notes
];
const PRIVATE_NAME = /\b1\s*[;:]\s*[12]\b|kick\s*off|zoom|\bGMT\d|recording|\bcall\b|meeting|webinar/i;
export function isPrivateDriveName(name) { return PRIVATE_NAME.test(String(name || "")); }

export async function searchDriveVideos(q, accessToken, extraSkipFolders = []) {
  const skip = new Set([...DRIVE_SKIP_FOLDERS, ...extraSkipFolders].filter(Boolean));
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4);
  // No search words = the most recent uploads (Lee 2026-12-07).
  const nameQ = words.map(w => `name contains '${w.replace(/\\/g, "").replace(/'/g, "\\'")}'`).join(" and ");
  const query = `mimeType contains 'video/' and trashed = false` + (nameQ ? ` and ${nameQ}` : "");
  const u = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&pageSize=${words.length ? 100 : 300}&corpora=allDrives&includeItemsFromAllDrives=true&supportsAllDrives=true&orderBy=${words.length ? "modifiedTime" : "createdTime"} desc&fields=files(id,name,modifiedTime,parents,thumbnailLink,videoMediaMetadata(durationMillis))`;
  const r = await fetch(u, { headers: { Authorization: "Bearer " + accessToken }, signal: AbortSignal.timeout(15000) });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || `Drive ${r.status}`);
  const seen = new Set();
  return (d.files || [])
    .filter(f => !(f.parents || []).some(pid => skip.has(pid)) && !isPrivateDriveName(f.name))
    .filter(f => { const k = f.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return !words.length || matchesQuery(f.name, q); })
    .slice(0, 40)
    .map(f => ({ source: "drive", fileId: f.id, title: f.name.replace(/\.[a-z0-9]{2,4}$/i, ""), thumb: f.thumbnailLink || "", durationSec: f.videoMediaMetadata?.durationMillis ? Math.round(Number(f.videoMediaMetadata.durationMillis) / 1000) : null, modifiedTime: f.modifiedTime }));
}

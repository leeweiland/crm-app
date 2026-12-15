// Newest YouTube Shorts per channel for the website's Shorts carousels
// (Framer /online = Powerbatics, /gym = PRA). Reads YouTube's public RSS
// feed of each channel's Shorts playlist (UUSH + channel id): no API key,
// no quota. Cached 30 minutes; served with open CORS.
//   GET /api/public/shorts?ch=pb|pra  ->  { ids: ["...", ...] }  newest first
const CHANNELS = {
  pb: "UCTgJ5SgNdkmnGbQ_TRkenHA",   // @powerbatics
  pra: "UCQvclKQ3IbjuPOGIl43nOuQ",  // @pacificrimathletics
};
const TTL = 30 * 60 * 1000;
const cache = new Map();

async function latestShorts(ch) {
  const hit = cache.get(ch);
  if (hit && Date.now() - hit.at < TTL) return hit.ids;
  try {
    const r = await fetch(`https://www.youtube.com/feeds/videos.xml?playlist_id=UUSH${CHANNELS[ch].slice(2)}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error("feed " + r.status);
    const xml = await r.text();
    const ids = [...xml.matchAll(/<yt:videoId>([\w-]{11})<\/yt:videoId>/g)].map(m => m[1]);
    if (!ids.length) throw new Error("feed empty");
    cache.set(ch, { at: Date.now(), ids });
    return ids;
  } catch (e) {
    console.error("[shorts-feed]", ch, e.message);
    return hit ? hit.ids : [];
  }
}

export async function handleShortsFeedRequest(req, res, url) {
  if (url.pathname !== "/api/public/shorts") return false;
  const headers = { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json", "Cache-Control": "public, max-age=600" };
  if (req.method === "OPTIONS") { res.writeHead(204, headers); res.end(); return true; }
  const ch = String(url.searchParams.get("ch") || "").toLowerCase();
  if (!CHANNELS[ch]) { res.writeHead(400, headers); res.end(JSON.stringify({ error: "ch must be pb or pra" })); return true; }
  res.writeHead(200, headers);
  res.end(JSON.stringify({ ids: await latestShorts(ch) }));
  return true;
}

import { writeFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, createReadStream, createWriteStream, unlinkSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { readJsonBody, sendJson, getSessionUser, DATA_DIR } from "./auth_backend.js";

const UPLOADS_DIR = join(DATA_DIR, "uploads");
const MIME_TO_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg" };
// Served-only types (voice notes: the recording + its waveform file).
const SERVE_EXTRA = { mp3: "audio/mpeg", json: "application/json" };
// Videos staged in the chat panel (Lee 2026-12-24, multi-upload). Streamed
// to disk, never held in memory, and served with Range so phones can scrub.
const VIDEO_EXT = { "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-m4v": "m4v" };
const VIDEO_SERVE = { mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4v: "video/mp4" };
const VIDEO_MAX = 300 * 1024 * 1024;

export async function handleUploadsRequest(req, res, url) {
  const p = url.pathname;

  // Public: serving the uploaded file itself needs no session (it's
  // embedded in emails opened by recipients, not just the CRM UI).
  const fileMatch = p.match(/^\/uploads\/([a-zA-Z0-9_-]+\.[a-z0-9]+)$/); // [a-z0-9]: ".mp3" voice notes 404d on [a-z]+
  if (fileMatch && req.method === "GET") {
    const filePath = join(UPLOADS_DIR, fileMatch[1]);
    if (!existsSync(filePath)) { res.writeHead(404); res.end("Not found"); return true; }
    const ext = fileMatch[1].split(".").pop();
    if (VIDEO_SERVE[ext]) {
      const size = statSync(filePath).size;
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
      const head = { "Content-Type": VIDEO_SERVE[ext], "Accept-Ranges": "bytes", "Cache-Control": "public, max-age=31536000, immutable" };
      if (range && (range[1] || range[2])) {
        let start = range[1] ? Number(range[1]) : size - Number(range[2]);
        let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        start = Math.max(0, start);
        if (start >= size || start > end) { res.writeHead(416, { "Content-Range": `bytes */${size}` }); res.end(); return true; }
        res.writeHead(206, { ...head, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
        createReadStream(filePath, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { ...head, "Content-Length": size });
        createReadStream(filePath).pipe(res);
      }
      return true;
    }
    const mime = Object.entries(MIME_TO_EXT).find(([, e]) => e === ext)?.[0] || SERVE_EXTRA[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime, "Cache-Control": "public, max-age=31536000, immutable" });
    res.end(readFileSync(filePath));
    return true;
  }

  // Saved images panel in the email editor: every picture/GIF ever uploaded
  // (email images, MMS pictures), newest first, so one can be reused.
  if (p === "/api/uploads/images" && req.method === "GET") {
    if (!getSessionUser(req)) return sendJson(res, 401, { error: "Not logged in" });
    const IMG = /\.(png|jpe?g|gif|webp|svg)$/i;
    let items = [];
    try {
      items = readdirSync(UPLOADS_DIR).filter(f => IMG.test(f)).map(f => {
        try { const st = statSync(join(UPLOADS_DIR, f)); return { url: `/uploads/${f}`, name: f, size: st.size, mtime: st.mtimeMs }; } catch { return null; }
      }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
    } catch {}
    return sendJson(res, 200, { ok: true, items });
  }

  // Raw video body (Content-Type video/*), streamed straight to /data/uploads.
  if (p === "/api/uploads/video" && req.method === "POST") {
    if (!getSessionUser(req)) return sendJson(res, 401, { error: "Not logged in" });
    const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    const ext = VIDEO_EXT[type];
    if (!ext) return sendJson(res, 400, { error: "Pick an MP4, MOV or WEBM video" });
    if (Number(req.headers["content-length"]) > VIDEO_MAX) return sendJson(res, 413, { error: "Video too large (max 300MB)" });
    if (!existsSync(UPLOADS_DIR)) mkdirSync(UPLOADS_DIR, { recursive: true });
    const filename = `${randomUUID()}.${ext}`, filePath = join(UPLOADS_DIR, filename);
    const out = createWriteStream(filePath);
    let bytes = 0, failed = false;
    const fail = (code, msg) => { if (failed) return; failed = true; req.unpipe?.(out); out.destroy(); try { unlinkSync(filePath); } catch {} sendJson(res, code, { error: msg }); };
    req.on("data", (c) => { bytes += c.length; if (bytes > VIDEO_MAX) { fail(413, "Video too large (max 300MB)"); req.destroy(); } });
    req.on("error", () => fail(400, "Upload interrupted"));
    out.on("error", () => fail(500, "Could not save the video"));
    out.on("finish", () => { if (!failed) sendJson(res, 200, { ok: true, url: `/uploads/${filename}`, bytes }); });
    req.pipe(out);
    return true;
  }

  if (p !== "/api/uploads/image" || req.method !== "POST") return false;
  const me = getSessionUser(req);
  if (!me) return sendJson(res, 401, { error: "Not logged in" });

  const { dataUrl } = await readJsonBody(req);
  const match = /^data:(image\/[a-z+]+);base64,(.+)$/.exec(dataUrl || "");
  if (!match) return sendJson(res, 400, { error: "Expected a base64 image data URL" });
  const [, mimeType, base64] = match;
  const ext = MIME_TO_EXT[mimeType];
  if (!ext) return sendJson(res, 400, { error: "Unsupported image type: " + mimeType });

  const buffer = Buffer.from(base64, "base64");
  if (buffer.length > 10 * 1024 * 1024) return sendJson(res, 400, { error: "Image too large (max 10MB)" });

  if (!existsSync(UPLOADS_DIR)) mkdirSync(UPLOADS_DIR, { recursive: true });
  const filename = `${randomUUID()}.${ext}`;
  writeFileSync(join(UPLOADS_DIR, filename), buffer);

  return sendJson(res, 200, { ok: true, url: `/uploads/${filename}` });
}

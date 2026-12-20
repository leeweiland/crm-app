import { writeFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { readJsonBody, sendJson, getSessionUser, DATA_DIR } from "./auth_backend.js";

const UPLOADS_DIR = join(DATA_DIR, "uploads");
const MIME_TO_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg" };
// Served-only types (voice notes: the recording + its waveform file).
const SERVE_EXTRA = { mp3: "audio/mpeg", json: "application/json" };

export async function handleUploadsRequest(req, res, url) {
  const p = url.pathname;

  // Public: serving the uploaded file itself needs no session (it's
  // embedded in emails opened by recipients, not just the CRM UI).
  const fileMatch = p.match(/^\/uploads\/([a-zA-Z0-9_-]+\.[a-z0-9]+)$/); // [a-z0-9]: ".mp3" voice notes 404d on [a-z]+
  if (fileMatch && req.method === "GET") {
    const filePath = join(UPLOADS_DIR, fileMatch[1]);
    if (!existsSync(filePath)) { res.writeHead(404); res.end("Not found"); return true; }
    const ext = fileMatch[1].split(".").pop();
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

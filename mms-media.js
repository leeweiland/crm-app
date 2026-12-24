// mms-media.js -- picture messages (MMS) from the CRM.
//
// window.MmsMedia.pickAndUpload({ onProgress }) opens a file picker, makes a
// phone-size copy and uploads it, resolving to { url, bytes, isGif } (url is
// a root-relative /uploads/... path; sms_backend.js makes it absolute for
// Twilio), or null if nothing was picked.
//
// Why the copy: Twilio refuses media over 5MB, and AT&T/Verizon/T-Mobile only
// reliably deliver about 1MB, and above ~300KB they drop GIF animation (one still frame arrives). GIFs are shrunk
// here in the browser (ImageDecoder + vendor/gifenc.esm.js), never on the
// server, so a big GIF can't stall the live CRM. Photos become a JPEG of at
// most 1280px. The original file is never changed.
(function () {
  // 290KB, not ~1MB: a 2026-11-22 live test showed an 830KB GIF arrive on
  // a phone as one still frame (the carrier shrinks oversized MMS images and
  // drops the animation); a 298KB one animated.
  const TARGET = 290 * 1024;      // GIF copy budget (bytes)
  const PHOTO_MAX_SIDE = 1280;
  let gifencPromise = null;
  const loadGifenc = () => (gifencPromise ||= import('/vendor/gifenc.esm.js'));
  // MessageChannel, not setTimeout: a background tab throttles timers to
  // 1/s, which made a shrink started before switching tabs crawl.
  const tick = () => new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); });

  function pickFile() {
    return new Promise(resolve => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/gif,image/jpeg,image/png,image/webp';
      input.style.display = 'none';
      input.onchange = () => { resolve(input.files?.[0] || null); input.remove(); };
      // Cancel fires no change event in most browsers -- the promise just
      // never resolves, which is fine (nothing is waiting on it visibly).
      document.body.appendChild(input);
      input.click();
    });
  }

  // One shared palette + "only redraw what changed": pixels close to what's
  // already on screen become transparent, so a mostly-still camera shot
  // costs a fraction of re-sending every full frame (same trick as
  // gifsicle -O3 / ffmpeg's diff mode).
  async function encodeGif(dec, frameCount, w, h, step, colors, onProgress, pass) {
    const { GIFEncoder, quantize, applyPalette } = await loadGifenc();
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const n = w * h;
    // Global palette from up to 12 evenly spaced frames.
    const picks = [...new Set(Array.from({ length: Math.min(12, frameCount) }, (_, k) => Math.floor(k * frameCount / Math.min(12, frameCount))))];
    const sample = new Uint8ClampedArray(n * 4 * picks.length);
    for (let k = 0; k < picks.length; k++) {
      const { image } = await dec.decode({ frameIndex: picks[k] });
      ctx.drawImage(image, 0, 0, w, h); image.close();
      sample.set(ctx.getImageData(0, 0, w, h).data, k * n * 4);
    }
    const palette = quantize(sample, colors - 1, { format: 'rgb444' });
    const TI = palette.length;
    const fullPalette = [...palette, [0, 0, 0]];
    const shown = new Uint8ClampedArray(n * 3);
    const gif = GIFEncoder();
    const THRESH = 50;
    for (let i = 0, f = 0; i < frameCount; i += step, f++) {
      let delayMs = 0, drawn = false;
      for (let j = i; j < Math.min(i + step, frameCount); j++) {
        const { image } = await dec.decode({ frameIndex: j });
        delayMs += (image.duration || 40000) / 1000;
        if (!drawn) { ctx.drawImage(image, 0, 0, w, h); drawn = true; }
        image.close();
      }
      const { data } = ctx.getImageData(0, 0, w, h);
      const index = applyPalette(data, palette, 'rgb444');
      if (f > 0) {
        for (let q = 0; q < n; q++) {
          const d = Math.abs(data[q * 4] - shown[q * 3]) + Math.abs(data[q * 4 + 1] - shown[q * 3 + 1]) + Math.abs(data[q * 4 + 2] - shown[q * 3 + 2]);
          if (d < THRESH) index[q] = TI;
          else { const c = palette[index[q]]; shown[q * 3] = c[0]; shown[q * 3 + 1] = c[1]; shown[q * 3 + 2] = c[2]; }
        }
      } else {
        for (let q = 0; q < n; q++) { const c = palette[index[q]]; shown[q * 3] = c[0]; shown[q * 3 + 1] = c[1]; shown[q * 3 + 2] = c[2]; }
      }
      gif.writeFrame(index, w, h, { palette: f === 0 ? fullPalette : undefined, delay: Math.max(20, Math.round(delayMs)), repeat: 0, transparent: f > 0, transparentIndex: TI, dispose: 1 });
      if (f % 8 === 0) { onProgress?.(`Shrinking GIF${pass > 1 ? ' (pass ' + pass + ')' : ''}… ${Math.round(i / frameCount * 100)}%`); await tick(); }
    }
    gif.finish();
    return new Blob([gif.bytes()], { type: 'image/gif' });
  }

  async function shrinkGif(file, onProgress) {
    if (file.size <= TARGET) return { blob: file, isGif: true };
    if (typeof ImageDecoder === 'undefined') throw new Error("This browser can't shrink GIFs -- use Chrome");
    const dec = new ImageDecoder({ data: await file.arrayBuffer(), type: 'image/gif' });
    await dec.tracks.ready;
    const frameCount = dec.tracks.selectedTrack.frameCount;
    const first = (await dec.decode({ frameIndex: 0 })).image;
    const ow = first.displayWidth, oh = first.displayHeight, firstMs = (first.duration || 40000) / 1000;
    first.close();
    // Fast GIFs (>16fps) drop to every other frame right away -- on a phone
    // it still reads as smooth motion and halves the size.
    let w = Math.min(ow, 480), step = firstMs < 60 ? 2 : 1, colors = 128, blob = null;
    for (let pass = 1; pass <= 9; pass++) {
      const h = Math.max(1, Math.round(oh * w / ow));
      blob = await encodeGif(dec, frameCount, w, h, step, colors, onProgress, pass);
      if (blob.size <= TARGET) break;
      const ratio = TARGET / blob.size;
      const nextW = Math.max(160, Math.floor(w * Math.sqrt(ratio) * 0.92));
      // Long clips: once the picture can't usefully shrink any more, drop
      // frames instead (a 30s GIF ends up ~4fps, still readable on a phone).
      if ((ratio < 0.6 && step < 3) || (nextW >= w && step < 6)) { step++; colors = Math.max(64, colors - 32); }
      else w = nextW;
    }
    dec.close();
    if (blob.size > TARGET * 1.15) throw new Error("Couldn't get this GIF under 1MB -- try a shorter clip");
    return { blob, isGif: true };
  }

  async function shrinkPhoto(file) {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    for (const q of [0.85, 0.75, 0.62]) {
      const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', q));
      if (blob.size <= TARGET || q === 0.62) return { blob, isGif: false };
    }
  }

  async function upload(blob) {
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result); fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
    const r = await fetch('/api/uploads/image', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dataUrl }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.url) throw new Error(d.error || 'Upload failed');
    return d.url;
  }

  async function prepare(file, onProgress) {
    if (!/^image\//.test(file.type)) throw new Error('Pick an image or GIF');
    onProgress?.(file.type === 'image/gif' ? 'Shrinking GIF…' : 'Preparing image…');
    return file.type === 'image/gif' ? shrinkGif(file, onProgress) : shrinkPhoto(file);
  }

  async function pickAndUpload({ onProgress } = {}) {
    const file = await pickFile();
    if (!file) return null;
    const { blob, isGif } = await prepare(file, onProgress);
    onProgress?.('Uploading…');
    const url = await upload(blob);
    return { url, bytes: blob.size, isGif };
  }

  const fmtSize = (b) => b >= 1024 * 1024 ? (b / 1024 / 1024).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB';

  // Shared editor widget for flow + sequence SMS steps: thumbnail, Add/Change
  // and Remove. `onChange(url)` gets '' on remove.
  function pickerHtml(url, attrs = '') {
    return `<div class="mms-picker" ${attrs}>
      ${url ? `<img class="mms-picker-thumb" src="${String(url).replace(/"/g, '&quot;')}" alt=""/>` : ''}
      <button type="button" class="pra-btn pra-btn-outline mms-picker-add">${url ? 'Change picture' : '+ Picture / GIF'}</button>
      ${url ? '<button type="button" class="mms-picker-remove" title="Remove picture">✕</button>' : ''}
      <span class="mms-picker-status pra-muted"></span>
    </div>`;
  }
  function wirePicker(root, onChange) {
    const add = root.querySelector('.mms-picker-add'), rm = root.querySelector('.mms-picker-remove'), status = root.querySelector('.mms-picker-status');
    if (add) add.onclick = async (e) => {
      e.stopPropagation();
      add.disabled = true;
      try {
        const r = await window.MmsMedia.pickAndUpload({ onProgress: (t) => { status.textContent = t; } });
        if (r) { status.textContent = ''; onChange(r.url, r); }
      } catch (err) { status.textContent = err.message; status.style.color = 'var(--pra-red)'; }
      finally { add.disabled = false; }
    };
    if (rm) rm.onclick = (e) => { e.stopPropagation(); onChange(''); };
  }

  // Several pictures and/or videos at once (the chat panel's camera button
  // and Attach tile, 2026-12-24). Resolves to the picked File list ([] on cancel never resolves).
  function pickFiles({ accept = 'image/*,video/*', multiple = true } = {}) {
    return new Promise(resolve => {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = accept; input.multiple = multiple;
      input.style.display = 'none';
      input.onchange = () => { resolve([...(input.files || [])]); input.remove(); };
      document.body.appendChild(input);
      input.click();
    });
  }
  // A video goes up as is (raw body, streamed to disk on the server), with
  // upload progress. onProgress(percent).
  function uploadVideo(file, onProgress) {
    return new Promise((resolve, reject) => {
      const type = /^video\/(mp4|quicktime|webm|x-m4v)$/.test(file.type) ? file.type : /\.mov$/i.test(file.name || '') ? 'video/quicktime' : 'video/mp4';
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/uploads/video');
      xhr.setRequestHeader('Content-Type', type);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(Math.round(e.loaded / e.total * 100)); };
      xhr.onload = () => {
        let d = {}; try { d = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status === 200 && d.url) resolve(d.url); else reject(new Error(d.error || 'Video upload failed'));
      };
      xhr.onerror = () => reject(new Error('Video upload failed -- check the connection'));
      xhr.send(file);
    });
  }

  window.MmsMedia = { pickAndUpload, pickFiles, uploadVideo, prepare, upload, fmtSize, pickerHtml, wirePicker };

  if (!document.getElementById('mms-media-css')) {
    const st = document.createElement('style');
    st.id = 'mms-media-css';
    st.textContent = `.mms-picker{display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap}
.mms-picker-thumb{width:56px;height:56px;object-fit:cover;border-radius:8px;border:1px solid var(--pra-border)}
.mms-picker-add{font-size:.76rem;padding:4px 10px}
.mms-picker-remove{background:none;border:none;color:var(--pra-dim);cursor:pointer;font-size:.9rem;padding:0 4px}
.mms-picker-remove:hover{color:var(--pra-white)}
.mms-picker-status{font-size:.74rem}`;
    document.head.appendChild(st);
  }
})();

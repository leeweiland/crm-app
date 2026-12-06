// Phone-number click popup + the in-call screen, shared by contacts.html,
// conversation-panel.js (inbox.html + contact-detail.html) and
// contact-detail.html's own dial icon. Browser global, same convention as
// window.ConditionRowBuilder: loaded once, used wherever a number renders.
//
// Lee, 2026-11-27: calls from the PRA Inbox app played through the
// loudspeaker. The popup now offers Phone (earpiece) or Speaker when the
// app's native CallAudio plugin is there, and a CRM call opens a phone-style
// call screen (name, timer, mute / keypad / speaker, hang up) that can be
// minimized to a floating bubble so the rest of the app stays usable.
window.CallPopup = (function () {
  // Twilio's own CDN no longer serves the UMD bundle (403 from its bucket on
  // every version tried); jsDelivr mirrors the same npm package and sets
  // window.Twilio the same way. Pinned so a release can't break it silently.
  const VOICE_SDK_URL = "https://cdn.jsdelivr.net/npm/@twilio/voice-sdk@2.18.5/dist/twilio.min.js";

  let cfg = null; // { personalPhoneConfigured, voiceConfigured, myIdentity }
  async function loadConfig() {
    if (cfg) return cfg;
    // A failed load isn't cached (it's preloaded on page open now, so a
    // network blip then would otherwise grey out CRM calling until reload).
    try {
      const r = await fetch("/api/calls/config");
      if (r.ok) { cfg = await r.json(); return cfg; }
      if (r.status === 401 || r.status === 403) { cfg = { personalPhoneConfigured: false, voiceConfigured: false }; return cfg; }
    } catch {}
    return { personalPhoneConfigured: false, voiceConfigured: true };
  }
  setTimeout(loadConfig, 0); // preload, so a number tap opens the popup instantly
  function toast(msg, isError) { if (window.showToast) window.showToast(msg, isError); }
  const esc = (t) => String(t == null ? "" : t).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // PRA Inbox app (pra-inbox-app MainActivity's CallAudio plugin): routes the
  // call to the earpiece or the loudspeaker. Absent on desktop / old builds.
  function nativeAudio() { return window.Capacitor?.Plugins?.CallAudio || null; }

  const ICON = {
    phone: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z"/></svg>',
    speaker: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>',
    mic: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-3.1A7 7 0 0 0 19 11h-2z"/></svg>',
    micOff: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 11h-1.7c0 .7-.2 1.4-.4 2l1.2 1.2c.6-.9.9-2 .9-3.2zm-4 .2V5a3 3 0 0 0-5.9-.6L15 10.2v1zM4.3 3 3 4.3l6 6V11a3 3 0 0 0 4.4 2.7l1.6 1.6A5 5 0 0 1 7 11H5a7 7 0 0 0 6 6.9V21h2v-3.1c.9-.1 1.8-.4 2.5-.9l4.2 4.2L21 20 4.3 3z"/></svg>',
    keypad: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="6" cy="5" r="1.8"/><circle cx="12" cy="5" r="1.8"/><circle cx="18" cy="5" r="1.8"/><circle cx="6" cy="11" r="1.8"/><circle cx="12" cy="11" r="1.8"/><circle cx="18" cy="11" r="1.8"/><circle cx="6" cy="17" r="1.8"/><circle cx="12" cy="17" r="1.8"/><circle cx="18" cy="17" r="1.8"/><circle cx="12" cy="22" r="1.5"/></svg>',
    hangup: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 9c-1.6 0-3.1.3-4.6.7v3.1c0 .4-.2.7-.6.9-1 .5-1.9 1.1-2.7 1.8-.2.2-.4.3-.7.3s-.5-.1-.7-.3L.3 13.1A1 1 0 0 1 0 12.4c0-.3.1-.5.3-.7A16.9 16.9 0 0 1 12 7c4.5 0 8.6 1.8 11.7 4.7.2.2.3.4.3.7s-.1.5-.3.7l-2.4 2.4c-.2.2-.4.3-.7.3s-.5-.1-.7-.3c-.8-.7-1.7-1.3-2.7-1.8a1 1 0 0 1-.6-.9V9.7C15.1 9.3 13.6 9 12 9z"/></svg>',
    down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
    hand: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M17 19a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v14zM16 2H8a3 3 0 0 0-3 3v14a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V5a3 3 0 0 0-3-3zm-4 16.5a1 1 0 1 0 0-2 1 1 0 0 0 0 2z"/></svg>',
  };

  // ── the number-click popup ──────────────────────────────────────────────
  let popupEl = null;
  function closePopup() {
    if (!popupEl) return;
    popupEl.remove(); popupEl = null;
    document.removeEventListener("mousedown", onOutsideClick, true);
    document.removeEventListener("touchstart", onOutsideClick, true);
  }
  function onOutsideClick(e) { if (popupEl && !popupEl.contains(e.target)) closePopup(); }

  async function open({ contactId, phone, anchorEl, event, name }) {
    closePopup();
    if (!phone) return;
    if (activeCall) { expand(); toast("You're already on a call", true); return; }
    const displayName = name || anchorEl?.dataset?.callName || "";
    // Settings are preloaded when the page opens (below). If that hasn't
    // come back yet, open the popup right away anyway instead of waiting on
    // the network (Alexis, 2026-12-06: a stuck thread download on her phone
    // kept this popup from ever appearing, so she dialed from her own phone).
    const c = cfg || await Promise.race([loadConfig(), new Promise(r => setTimeout(() => r({ voiceConfigured: true }), 1200))]);
    const canCrm = !!c.voiceConfigured;
    const disabledAttr = canCrm ? "" : ' disabled title="An admin needs to click Set Up Voice Calling in Settings > Twilio first"';
    const routed = !!nativeAudio();
    popupEl = document.createElement("div");
    popupEl.className = "call-popup";
    const rect = anchorEl?.getBoundingClientRect?.();
    const x = rect ? rect.left : (event?.clientX || 0), y = rect ? rect.bottom + 6 : (event?.clientY || 0);
    popupEl.style.left = Math.max(8, Math.min(x, window.innerWidth - 250)) + "px";
    popupEl.style.top = Math.max(8, Math.min(y, window.innerHeight - (routed ? 190 : 130))) + "px";
    popupEl.innerHTML = `
      <div class="call-popup-head">${esc(displayName || phone)}</div>
      ${routed ? `
        <button type="button" data-call-mode="earpiece"${disabledAttr}><i>${ICON.hand}</i>Phone</button>
        <button type="button" data-call-mode="speaker"${disabledAttr}><i>${ICON.speaker}</i>Speaker</button>
      ` : `
        <button type="button" data-call-mode="crm"${disabledAttr}><i>${ICON.phone}</i>Call</button>
      `}
    `;
    document.body.appendChild(popupEl);
    popupEl.querySelectorAll("button[data-call-mode]").forEach(b => b.onclick = () => {
      closePopup();
      callFromCrm({ contactId, phone, name: displayName, speaker: b.dataset.callMode === "speaker" });
    });
    // Deferred one tick so the click that OPENED the popup doesn't close it.
    setTimeout(() => {
      document.addEventListener("mousedown", onOutsideClick, true);
      document.addEventListener("touchstart", onOutsideClick, true);
    }, 0);
  }

  // ── Twilio Voice SDK ───────────────────────────────────────────────────
  let sdkLoading = null;
  function loadVoiceSdk() {
    if (window.Twilio?.Device) return Promise.resolve();
    if (sdkLoading) return sdkLoading;
    sdkLoading = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = VOICE_SDK_URL;
      s.onload = resolve;
      s.onerror = () => { sdkLoading = null; reject(new Error("Could not load the calling library")); };
      document.head.appendChild(s);
    });
    return sdkLoading;
  }

  // ── in-call screen + minimized bubble ──────────────────────────────────
  let device = null, activeCall = null;
  const st = { name: "", phone: "", speaker: false, muted: false, startedAt: 0, minimized: false, ended: false };
  let screenEl = null, bubbleEl = null, clockTimer = null;

  function fmtClock(ms) { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; }
  function initials(n) { const p = String(n || "").trim().split(/\s+/).filter(Boolean); return p.length ? (p[0][0] + (p.length > 1 ? p[p.length - 1][0] : "")).toUpperCase() : "#"; }
  function prettyPhone(p) { const d = String(p).replace(/\D/g, "").replace(/^1(?=\d{10}$)/, ""); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : p; }

  function buildScreen() {
    screenEl = document.createElement("div");
    screenEl.className = "call-screen";
    screenEl.innerHTML = `
      <div class="call-screen-card">
        <div class="cs-top">
          <button type="button" class="cs-min" title="Minimize (keep using the app)">${ICON.down}</button>
          <span class="cs-rec"><span></span>Recording</span>
        </div>
        <div class="cs-who">
          <div class="cs-name"></div>
          <div class="cs-status">Connecting…</div>
        </div>
        <div class="cs-avatar"></div>
        <div class="cs-keypad" hidden>
          <div class="cs-digits"></div>
          <div class="cs-keys">${"123456789*0#".split("").map(k => `<button type="button" data-dtmf="${k}">${k}</button>`).join("")}</div>
        </div>
        <div class="cs-actions">
          <button type="button" class="cs-btn" data-act="mute"><span class="cs-ic"></span><span class="cs-lbl">Mute</span></button>
          <button type="button" class="cs-btn" data-act="keypad"><span class="cs-ic">${ICON.keypad}</span><span class="cs-lbl">Keypad</span></button>
          <button type="button" class="cs-btn" data-act="speaker"${nativeAudio() ? "" : " hidden"}><span class="cs-ic">${ICON.speaker}</span><span class="cs-lbl">Speaker</span></button>
        </div>
        <button type="button" class="cs-hangup" title="Hang up">${ICON.hangup}</button>
      </div>`;
    screenEl.querySelector(".cs-min").onclick = minimize;
    screenEl.querySelector(".cs-hangup").onclick = hangUp;
    screenEl.querySelector('[data-act="mute"]').onclick = () => { st.muted = !st.muted; activeCall?.mute(st.muted); render(); };
    screenEl.querySelector('[data-act="keypad"]').onclick = () => { const k = screenEl.querySelector(".cs-keypad"); k.hidden = !k.hidden; screenEl.classList.toggle("keypad-open", !k.hidden); };
    screenEl.querySelector('[data-act="speaker"]').onclick = () => { st.speaker = !st.speaker; applyRoute(); render(); };
    screenEl.querySelectorAll("[data-dtmf]").forEach(b => b.onclick = () => {
      activeCall?.sendDigits(b.dataset.dtmf);
      screenEl.querySelector(".cs-digits").textContent += b.dataset.dtmf;
    });
    document.body.appendChild(screenEl);
  }
  function buildBubble() {
    bubbleEl = document.createElement("div");
    bubbleEl.className = "call-bubble";
    bubbleEl.innerHTML = `<span class="cb-dot"></span><span class="cb-text"><b class="cb-name"></b><span class="cb-time"></span></span><button type="button" class="cb-hangup" title="Hang up">${ICON.hangup}</button>`;
    bubbleEl.querySelector(".cb-hangup").onclick = (e) => { e.stopPropagation(); hangUp(); };
    // Drag anywhere on screen; a tap (no real movement) opens the call screen.
    let drag = null;
    bubbleEl.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".cb-hangup")) return;
      const r = bubbleEl.getBoundingClientRect();
      drag = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false };
      bubbleEl.setPointerCapture(e.pointerId);
    });
    bubbleEl.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 6) return;
      drag.moved = true;
      const w = bubbleEl.offsetWidth, h = bubbleEl.offsetHeight;
      bubbleEl.style.left = Math.max(6, Math.min(window.innerWidth - w - 6, drag.left + dx)) + "px";
      bubbleEl.style.top = Math.max(6, Math.min(window.innerHeight - h - 6, drag.top + dy)) + "px";
      bubbleEl.style.right = "auto"; bubbleEl.style.bottom = "auto";
    });
    bubbleEl.addEventListener("pointerup", () => { const wasTap = drag && !drag.moved; drag = null; if (wasTap) expand(); });
    document.body.appendChild(bubbleEl);
  }

  function render() {
    if (!screenEl) return;
    const now = Date.now();
    const status = st.ended ? st.endText : st.startedAt ? fmtClock(now - st.startedAt) : st.statusText;
    screenEl.querySelector(".cs-name").textContent = st.name || prettyPhone(st.phone);
    screenEl.querySelector(".cs-status").textContent = status;
    screenEl.querySelector(".cs-avatar").textContent = st.name ? initials(st.name) : "";
    screenEl.querySelector(".cs-avatar").classList.toggle("no-name", !st.name);
    const mute = screenEl.querySelector('[data-act="mute"]');
    mute.classList.toggle("on", st.muted);
    mute.querySelector(".cs-ic").innerHTML = st.muted ? ICON.micOff : ICON.mic;
    screenEl.querySelector('[data-act="speaker"]').classList.toggle("on", st.speaker);
    screenEl.classList.toggle("ended", st.ended);
    screenEl.classList.toggle("hidden", st.minimized);
    if (bubbleEl) {
      bubbleEl.querySelector(".cb-name").textContent = st.name || prettyPhone(st.phone);
      bubbleEl.querySelector(".cb-time").textContent = status;
      bubbleEl.classList.toggle("ended", st.ended);
      bubbleEl.classList.toggle("hidden", !st.minimized);
    }
  }
  function minimize() { st.minimized = true; if (!bubbleEl) buildBubble(); render(); }
  function expand() { st.minimized = false; render(); }
  let hangupListening = false;
  function hangUp() { if (activeCall) activeCall.disconnect(); else finish("Call ended"); }

  // Earpiece vs loudspeaker (app only). Re-applied on ringing/answer because
  // the WebView's own WebRTC setup picks the speaker when audio starts.
  function applyRoute() {
    const n = nativeAudio();
    if (!n) return;
    n.route({ speaker: !!st.speaker }).catch(() => {});
  }

  function onBeforeUnload(e) { if (activeCall) { e.preventDefault(); e.returnValue = ""; return ""; } }

  function finish(text) {
    if (st.ended) return;
    st.ended = true;
    st.endText = st.startedAt ? `${text} · ${fmtClock(Date.now() - st.startedAt)}` : text;
    clearInterval(clockTimer);
    activeCall = null;
    window.removeEventListener("beforeunload", onBeforeUnload);
    nativeAudio()?.stop().catch(() => {});
    render();
    setTimeout(() => {
      screenEl?.remove(); bubbleEl?.remove(); screenEl = null; bubbleEl = null;
      // The thread picks up the new call row from the server's own log.
      document.dispatchEvent(new CustomEvent("crm-call-ended"));
    }, 1800);
  }

  async function callFromCrm({ contactId, phone, name, speaker }) {
    if (activeCall) { expand(); return; }
    Object.assign(st, { name: name || "", phone, speaker: !!speaker, muted: false, startedAt: 0, minimized: false, ended: false, statusText: "Connecting…", endText: "" });
    screenEl?.remove(); bubbleEl?.remove(); screenEl = null; bubbleEl = null;
    buildScreen(); render();
    window.addEventListener("beforeunload", onBeforeUnload);
    try {
      await loadVoiceSdk();
      const c = await loadConfig();
      if (!device) {
        const r = await fetch("/api/calls/voice-token", { method: "POST" });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || "Voice calling isn't set up");
        device = new window.Twilio.Device(d.token, { logLevel: "error" });
        device.on("error", (e) => { toast("Call error: " + e.message, true); if (activeCall || !st.ended) finish("Call failed"); });
        device.on("tokenWillExpire", async () => {
          try { const r2 = await fetch("/api/calls/voice-token", { method: "POST" }); const d2 = await r2.json(); if (d2.token) device.updateToken(d2.token); } catch {}
        });
      }
      const n = nativeAudio();
      if (n) {
        // App builds with the call service: an "On a call" notification keeps
        // the call alive outside the app; its Hang up button lands here.
        if (!hangupListening && n.addListener) { hangupListening = true; try { n.addListener("hangup", () => hangUp()); } catch {} }
        await n.start({ speaker: st.speaker, name: st.name || prettyPhone(st.phone) }).catch(() => {});
      }
      const call = await device.connect({ params: { To: phone, ContactId: contactId || "", FromUserId: c.myIdentity || "" } });
      activeCall = call;
      call.on("ringing", () => { st.statusText = "Ringing…"; applyRoute(); render(); });
      call.on("accept", () => {
        st.startedAt = Date.now(); applyRoute(); setTimeout(applyRoute, 800); render();
        clearInterval(clockTimer); clockTimer = setInterval(render, 1000);
      });
      call.on("disconnect", () => finish("Call ended"));
      call.on("cancel", () => finish("Call ended"));
      call.on("reject", () => finish("Call declined"));
      call.on("error", () => finish("Call failed"));
      applyRoute();
    } catch (e) {
      toast(e.message || "Could not start the call", true);
      finish("Call failed");
    }
  }

  return { open, expand, isInCall: () => !!activeCall };
})();

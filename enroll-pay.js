// Payment box inside the Enroll popup (enroll-popup.js) -- what shows under the
// Payment dropdown depends on the processor picked (Lee, 2026-11-28):
//   Paypal       card boxes; empty -> green "Send payment link (SMS & email)",
//                filled -> glowing "Submit payment now" (charged right here)
//   Kurv         "Send payment link (SMS & email)" + "Type card in Kurv" (pre-filled Kurv window)
//   Venmo        "Send payment link (SMS & email)" (prefilled Venmo link) + Open Venmo
//   Wise         "Send payment link (SMS & email)" (Wise link / bank details) + Open Wise
//   SwipeSimple  Open SwipeSimple        Melio  Open Melio
//   Zelle / Bank Transfer  "Send pay details (SMS & email)"
// PayPal and Kurv are confirmed automatically (the popup then saves the
// enrollment by itself); the rest are marked paid with the normal Save.
// Backend: enroll_pay_backend.js.
window.EnrollPay = (function () {
  let cfgPromise = null;
  let sdkPromise = null;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (n) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const timeOf = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); };

  // [label, website, Android package, Android link the app may claim]. On
  // Android the button is an intent: link naming the app, so Chrome hands it
  // to the installed app and falls back to the website if the app doesn't
  // take it (Lee, 2026-11-28: SwipeSimple on Android opened the browser).
  const SELLER_APPS = {
    Kurv: ["Open Kurv", "https://kurv.app/", "com.kurv.app", "https://kurv.app/"],
    Venmo: ["Open Venmo", "https://account.venmo.com/", "com.venmo", "venmo://"],
    Wise: ["Open Wise", "https://wise.com/home", "com.transferwise.android", "https://wise.com/home"],
    SwipeSimple: ["Open SwipeSimple", "https://swipesimple.com/companies/1571767", "com.cardflight.swipesimple", "https://swipesimple.com/"],
    Melio: ["Open Melio", "https://app.meliopayments.com/", "com.meliopayments.app", "https://app.meliopayments.com/"],
  };
  const isAndroid = /Android/i.test(navigator.userAgent || "");
  function appHref(app) {
    if (!isAndroid || !app[2]) return app[1];
    const m = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(app[3] || app[1]);
    if (!m) return app[1];
    return `intent://${m[2]}#Intent;scheme=${m[1]};package=${app[2]};S.browser_fallback_url=${encodeURIComponent(app[1])};end`;
  }
  // Which of "our details" a processor needs before it can send anything.
  const NEEDS = { Venmo: ["venmo"], Wise: ["wiseLink"], Zelle: ["zelle"], "Bank Transfer": ["bank"] };
  const DETAIL_LABELS = { venmo: "Our Venmo username or phone", wiseLink: "Our Wise payment link", wiseDetails: "Wise bank details (optional, added under the link)", zelle: "Our Zelle email or phone", bank: "Our bank transfer details" };

  function injectStyles() {
    if (document.getElementById("epPayStyles")) return;
    const st = document.createElement("style");
    st.id = "epPayStyles";
    st.textContent = `
      .ep-pay { margin-top:10px; }
      .ep-cf { border:1px solid var(--pra-border,#2a2a33); border-radius:10px; background:#0b0b0e; margin-bottom:8px; overflow:hidden; }
      .ep-cf-row { display:flex; gap:8px; } .ep-cf-row .ep-cf { flex:1; min-width:0; }
      .ep-pay-btn { display:inline-block; width:auto; border:0; border-radius:8px; padding:8px 16px; margin-top:2px; background:#16a34a; color:#fff; font:inherit; font-weight:700; font-size:.86rem; cursor:pointer; transition:background .15s, box-shadow .15s; }
      .ep-pay-btn:hover { filter:brightness(1.08); }
      .ep-pay-btn:disabled { opacity:.55; cursor:default; }
      .ep-pay-btn.glow { background:#22c55e; box-shadow:0 0 14px rgba(34,197,94,.9), 0 0 30px rgba(34,197,94,.5); animation:epGlow 1.6s ease-in-out infinite; }
      @keyframes epGlow { 50% { box-shadow:0 0 22px rgba(34,197,94,1), 0 0 44px rgba(34,197,94,.6); } }
      .ep-pay-apps { display:inline-flex; gap:8px; flex-wrap:wrap; margin:2px 0 0 6px; vertical-align:top; }
      .ep-pay-app { display:inline-block; text-align:center; padding:7px 14px; border-radius:8px; border:1px solid var(--pra-blue,#009bff); color:var(--pra-blue,#009bff); text-decoration:none; font-weight:700; font-size:.86rem; }
      .ep-pay-app:hover { background:rgba(0,155,255,.12); color:#fff; }
      .ep-pay-status { margin-top:8px; font-size:.84rem; line-height:1.4; }
      .ep-pay-status.wait { color:#ffd36b; } .ep-pay-status.ok { color:#4ade80; font-weight:700; } .ep-pay-status.err { color:#ff6b6b; }
      .ep-pay-details { margin-top:8px; padding:10px; border:1px dashed var(--pra-border,#2a2a33); border-radius:10px; }
      .ep-pay-details label { display:block; font-size:.76rem; color:var(--pra-dim,#9a9aa5); margin:6px 0 4px; }
      .ep-pay-details textarea { width:100%; box-sizing:border-box; }
      .ep-pay-hint { font-size:.74rem; color:var(--pra-dim,#9a9aa5); margin-top:6px; }
      .ep-pay-copy { background:transparent; font-family:inherit; font-size:.86rem; font-weight:700; cursor:pointer; }
      .ep-pay-copy:disabled { opacity:.55; cursor:default; }
      .ep-pay-copied { display:block; width:100%; box-sizing:border-box; margin-top:6px; padding:7px 9px; border-radius:8px; border:1px solid var(--pra-border,#2a2a33); background:#0b0b0e; color:#fff; font:inherit; font-size:.8rem; resize:none; }
    `;
    document.head.appendChild(st);
  }

  // Copy text that only exists after a fetch: a ClipboardItem holding a
  // promise keeps the click's permission on Safari/iPhone; elsewhere it falls
  // back to writeText. Resolves true/false, never throws.
  function copyLater(textPromise) {
    const plain = () => textPromise.then(t => navigator.clipboard.writeText(t)).then(() => true, () => false);
    try {
      if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
        const blob = textPromise.then(t => new Blob([t], { type: "text/plain" }));
        return navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]).then(() => true, plain);
      }
    } catch { /* fall through */ }
    return navigator.clipboard ? plain() : Promise.resolve(false);
  }

  function loadSdk(clientId) {
    if (window.praPP) return Promise.resolve(window.praPP);
    if (!sdkPromise) sdkPromise = new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(clientId)}&components=card-fields&currency=USD&intent=capture`;
      s.setAttribute("data-namespace", "praPP");
      s.onload = () => window.praPP ? res(window.praPP) : rej(new Error("PayPal didn't load"));
      s.onerror = () => { sdkPromise = null; rej(new Error("PayPal didn't load")); };
      document.head.appendChild(s);
    });
    return sdkPromise;
  }

  // ctx: { contact, crmApi, getAmount(), getProgram(), validate() -> error|null,
  //        onPaid(payment), onWaitingChange(bool), toast(msg, isErr) }
  function mount(root, ctx) {
    injectStyles();
    const api = (path, opts) => ctx.crmApi(path, opts).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); return j; });
    if (!cfgPromise) cfgPromise = api("/api/enroll-pay/config").catch(e => { cfgPromise = null; throw e; });
    let pendingRec = null; // the saved "pending" enrollment for a manual processor
    async function savePending() {
      try {
        const { payment } = await api("/api/enroll-pay/pending-save", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contactId: ctx.contact.id, amount: ctx.getAmount(), program: ctx.getProgram(), processor, snapshot: ctx.getSnapshot && ctx.getSnapshot(), replaceId: pendingRec && pendingRec.id }) });
        pendingRec = payment;
      } catch { /* the popup still works; just no banner */ }
    }
    let cfg = null, processor = null, waiting = null, pollTimer = null, cardFields = null, cardFilled = false, busy = false, renderSeq = 0;
    const alive = () => document.body.contains(root);

    function setStatus(text, kind) {
      const el = root.querySelector(".ep-pay-status");
      if (el) { el.className = "ep-pay-status" + (kind ? " " + kind : ""); el.innerHTML = text || ""; }
    }
    function setWaiting(p) { waiting = p; ctx.onWaitingChange && ctx.onWaitingChange(!!p); }

    // Kurv has no "paid" notice on this plan, so the CRM asks Kurv only when
    // something happens -- the Kurv window closes, Alexis comes back to the
    // CRM tab, or she clicks Check payment -- never on a timer (Lee,
    // 2026-11-28: every 15s is wasteful). PayPal's check below only reads
    // the CRM's own record (PayPal's capture lands there), no PayPal call.
    let kurvWin = null, winTimer = null;
    const onFocus = () => { if (waiting && waiting.processor === "kurv") checkOnce(); };
    async function checkOnce() {
      if (!waiting || !alive()) return;
      const p = waiting;
      setStatus("Checking Kurv for the payment...", "wait");
      try {
        const { payment } = await api(`/api/enroll-pay/status/${p.id}`);
        if (payment && payment.status === "paid") { paidNow(payment); return; }
      } catch { /* fall through */ }
      if (waiting && waiting.id === p.id) kurvWaitingStatus(p, true);
    }
    function kurvWaitingStatus(p, checked) {
      setStatus(`${checked ? "Not in Kurv yet. " : ""}Waiting for the $${money(p.amount)} Kurv payment. It's checked when the Kurv window closes or you come back here. <a href="#" data-a="checkKurv">Check payment</a>`, "wait");
      const a = root.querySelector('[data-a="checkKurv"]');
      if (a) a.onclick = (e) => { e.preventDefault(); checkOnce(); };
    }
    function watchKurvWindow(w) {
      kurvWin = w;
      clearInterval(winTimer);
      // window.closed is a local check, no network.
      winTimer = setInterval(() => { if (!alive()) { clearInterval(winTimer); return; } if (kurvWin && kurvWin.closed) { clearInterval(winTimer); kurvWin = null; checkOnce(); } }, 1000);
    }
    window.addEventListener("focus", onFocus);

    function stopPoll() { clearTimeout(pollTimer); pollTimer = null; }
    function poll(p) {
      stopPoll();
      setWaiting(p);
      if (p.processor === "kurv") { kurvWaitingStatus(p, false); return; }
      const tick = async () => {
        if (!alive() || !waiting || waiting.id !== p.id) return;
        try {
          const { payment } = await api(`/api/enroll-pay/status/${p.id}`);
          if (payment && payment.status === "paid") { paidNow(payment); return; }
        } catch { /* keep waiting */ }
        pollTimer = setTimeout(tick, 4000);
      };
      pollTimer = setTimeout(tick, 4000);
    }
    function paidNow(payment) {
      stopPoll(); setWaiting(null);
      const via = { card: "card", paypal: "PayPal", venmo: "Venmo", apple_pay: "Apple Pay", google_pay: "Google Pay", kurv: "Kurv" }[payment.paidVia] || "";
      setStatus(`Paid $${money(payment.paidAmount || payment.amount)}${via ? ` (${esc(via)})` : ""}. Saving the enrollment...`, "ok");
      const btn = root.querySelector(".ep-pay-btn"); if (btn) btn.disabled = true;
      ctx.onPaid(payment);
    }

    async function sendMessage(text, subject) {
      const c = ctx.contact;
      const sent = [], failed = [];
      if (c.phone) { try { await api("/api/inbox/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contactId: c.id, channel: "sms", body: text }) }); sent.push("text"); } catch (e) { failed.push(`text (${e.message})`); } }
      if (c.email) { try { await api("/api/inbox/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contactId: c.id, channel: "email", subject, body: text }) }); sent.push("email"); } catch (e) { failed.push(`email (${e.message})`); } }
      if (!c.phone && !c.email) throw new Error("This contact has no phone or email");
      if (!sent.length) throw new Error("Couldn't send: " + failed.join(", "));
      return { sent, failed };
    }
    const first = () => ctx.contact.first || "there";
    const sentLine = (r) => `Sent by ${r.sent.join(" & ")}${r.failed.length ? ` (failed: ${esc(r.failed.join(", "))})` : ""}`;

    // What goes to them for the manual processors: the full message (sent)
    // and the part worth copying (the link itself, or the details).
    function manualPay(amount, program) {
      const d = cfg.details;
      const who = [ctx.contact.first, ctx.contact.last].filter(Boolean).join(" ");
      if (processor === "Venmo") {
        const user = d.venmo.replace(/^@/, "").trim();
        const note = `${who} ${program}`;
        // A phone number can't go in a venmo.com link (usernames only), so
        // the message tells them who to Venmo instead.
        const digits = user.replace(/\D/g, "");
        const isPhone = /^[\d\s()+.-]+$/.test(user) && digits.length >= 10;
        const phone = isPhone ? (digits.length === 10 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : user) : "";
        const url = `https://venmo.com/${encodeURIComponent(user)}?txn=pay&amount=${encodeURIComponent(Number(amount).toFixed(2))}&note=${encodeURIComponent(note)}`;
        const text = isPhone
          ? `Hi ${first()}, to pay $${money(amount)} for ${program} by Venmo, send it to ${phone} with the note "${note}".`
          : `Hi ${first()}, you can pay $${money(amount)} for ${program} on Venmo here: ${url}`;
        return { text, copy: isPhone ? text : url, subject: `How to pay by Venmo: ${program}`, where: "Venmo" };
      }
      if (processor === "Wise") {
        const text = `Hi ${first()}, you can pay $${money(amount)} for ${program} through Wise here: ${d.wiseLink}${d.wiseDetails ? `\n\nOr by bank transfer:\n${d.wiseDetails}` : ""}`;
        return { text, copy: d.wiseLink, subject: `How to pay: ${program}`, where: "Wise" };
      }
      if (processor === "Zelle") {
        const text = `Hi ${first()}, to pay $${money(amount)} for ${program} by Zelle, send it to ${d.zelle} (Pacific Rim Athletics) with the note "${who} ${program}".`;
        return { text, copy: text, subject: `How to pay: ${program}`, where: "Zelle", noun: "the Zelle payment is in" };
      }
      if (processor === "Bank Transfer") {
        const text = `Hi ${first()}, here are the bank transfer details for ${program} ($${money(amount)}):\n${d.bank}\n\nPlease put your name in the reference.`;
        return { text, copy: text, subject: `Bank transfer details: ${program}`, where: "Bank", noun: "the transfer is in" };
      }
      return null;
    }

    // "Copy link": the same link/details the send button sends, to paste to
    // them yourself (WhatsApp, IG, etc.). Nothing is sent from the CRM.
    async function onCopy() {
      if (busy) return;
      setStatus("");
      if (!checkReady()) return;
      const amount = ctx.getAmount(), program = ctx.getProgram();
      busy = true;
      const cbtn = root.querySelector('[data-a="copyLink"]');
      if (cbtn) cbtn.disabled = true;
      let payment = null;
      const linked = processor === "Paypal" || processor === "Kurv";
      const manual = linked ? null : manualPay(amount, program);
      const textP = linked
        ? api("/api/enroll-pay/link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contactId: ctx.contact.id, amount, program, processor: processor === "Paypal" ? "paypal" : "kurv", snapshot: ctx.getSnapshot && ctx.getSnapshot() }) }).then(j => { payment = j.payment; return payment.url; })
        : Promise.resolve(manual ? manual.copy : "");
      if (linked) setStatus("Making the link...", "wait");
      const copied = await copyLater(textP);
      let text;
      try { text = await textP; }
      catch (e) { setStatus(esc(e.message || "Couldn't make the link"), "err"); busy = false; if (cbtn) cbtn.disabled = false; return; }
      const what = linked || processor === "Venmo" || processor === "Wise" ? "Link" : "Details";
      const box = `<textarea class="ep-pay-copied" rows="${what === "Link" ? 2 : 4}" readonly onclick="this.select()">${esc(text)}</textarea>`;
      const head = copied ? `${what} copied. Paste it to them.` : `Copy this ${what.toLowerCase()} and send it to them:`;
      if (linked) {
        poll(payment);
        if (processor === "Paypal") setStatus(`${head} Waiting for the payment, this saves by itself once they pay.${box}`, "wait");
        else {
          setStatus(`${head} ` + root.querySelector(".ep-pay-status").innerHTML + box, "wait");
          const a = root.querySelector('[data-a="checkKurv"]'); if (a) a.onclick = (e) => { e.preventDefault(); checkOnce(); };
        }
      } else {
        setStatus(`${head} Saved as pending: finish in Step 2 once ${manual.noun || `the money is in ${manual.where}`}.${box}`, "wait");
        await savePending();
      }
      busy = false;
      if (cbtn) cbtn.disabled = false;
    }

    function checkReady() {
      const err = ctx.validate();
      if (err) { setStatus(esc(err), "err"); return false; }
      return true;
    }

    async function onButton(mode) {
      if (busy) return;
      setStatus("");
      if (!checkReady()) return;
      const amount = ctx.getAmount(), program = ctx.getProgram();
      const d = cfg.details;
      busy = true;
      let charging = false;
      const btn = root.querySelector(".ep-pay-btn");
      if (btn) btn.disabled = true;
      try {
        if (processor === "Paypal" && cardFilled && cardFields) {
          const state = await cardFields.getState().catch(() => null);
          if (state && !state.isFormValid) throw new Error("Check the card number, expiry date and CVC");
          setStatus("Charging the card...", "wait");
          charging = true; // onApprove / onError re-enable the button
          await cardFields.submit();
          return;
        }
        if (processor === "Paypal" || processor === "Kurv") {
          setStatus("Making the link...", "wait");
          // Kurv's page refuses to sit inside other sites, so "Type card in
          // Kurv" opens it pre-filled in its own window (no message sent).
          const typeHere = processor === "Kurv" && mode === "type";
          const win = typeHere ? window.open("about:blank", "kurvPay", "width=520,height=760") : null;
          const { payment } = await api("/api/enroll-pay/link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contactId: ctx.contact.id, amount, program, processor: processor === "Paypal" ? "paypal" : "kurv", snapshot: ctx.getSnapshot && ctx.getSnapshot() }) });
          if (typeHere) {
            if (win) { win.location.href = payment.url; watchKurvWindow(win); } else window.open(payment.url, "_blank");
            poll(payment);
            return;
          }
          const r = await sendMessage(`Hi ${first()}, here's your secure payment link for ${program} ($${money(amount)}): ${payment.url}`, `Your payment link: ${program}`);
          poll(payment);
          if (processor === "Paypal") setStatus(`${sentLine(r)} at ${timeOf(payment.sentAt)}. Waiting for the payment, this saves by itself once they pay.`, "wait");
          else setStatus(`${sentLine(r)} at ${timeOf(payment.sentAt)}. ` + root.querySelector(".ep-pay-status").innerHTML, "wait");
          const a = root.querySelector('[data-a="checkKurv"]'); if (a) a.onclick = (e) => { e.preventDefault(); checkOnce(); };
          return;
        }
        const m = manualPay(amount, program);
        if (m) {
          const r = await sendMessage(m.text, m.subject);
          setStatus(`${sentLine(r)}. Saved as pending: finish in Step 2 once ${m.noun || `the money is in ${m.where}`}.`, "wait");
          await savePending();
          return;
        }
      } catch (e) {
        charging = false;
        setStatus(esc(e.message || "Something went wrong"), "err");
      } finally {
        busy = false;
        if (btn && !charging) btn.disabled = false;
      }
    }

    function detailsEditor(keys) {
      if (!cfg.canEditDetails) return `<div class="ep-pay-hint">Ask Lee to add ${esc(keys.map(k => DETAIL_LABELS[k].toLowerCase()).join(" and "))} first.</div>`;
      const all = processor === "Wise" ? ["wiseLink", "wiseDetails"] : keys;
      return `<div class="ep-pay-details">${all.map(k => `<label>${esc(DETAIL_LABELS[k])}</label><textarea class="pra-input" rows="${k === "bank" || k === "wiseDetails" ? 3 : 1}" data-k="${k}">${esc(cfg.details[k] || "")}</textarea>`).join("")}
        <button type="button" class="pra-btn pra-btn-ghost" style="margin-top:8px" data-a="saveDetails">Save details</button></div>`;
    }

    async function render(proc) {
      const seq = ++renderSeq;
      processor = proc;
      cardFields = null; cardFilled = false;
      if (!cfg) { try { cfg = await cfgPromise; } catch { root.innerHTML = ""; return; } }
      if (seq !== renderSeq || !alive()) return;
      const need = (NEEDS[proc] || []).filter(k => !String(cfg.details[k] || "").trim());
      const sendLabel = proc === "Zelle" || proc === "Bank Transfer" ? "Send pay details (SMS &amp; email)" : "Send payment link (SMS &amp; email)";
      const hasSend = (proc === "Paypal" && cfg.paypalClientId) || (proc === "Kurv" && cfg.kurv) || ["Venmo", "Wise", "Zelle", "Bank Transfer"].includes(proc);
      const app = SELLER_APPS[proc];
      root.innerHTML = `<div class="ep-pay">
        ${proc === "Paypal" && cfg.paypalClientId ? `<div id="epCfNumber" class="ep-cf"></div><div class="ep-cf-row"><div id="epCfExpiry" class="ep-cf"></div><div id="epCfCvv" class="ep-cf"></div></div>` : ""}
        ${hasSend && !need.length ? `<button type="button" class="ep-pay-btn">${sendLabel}</button><div class="ep-pay-apps"><button type="button" class="ep-pay-app ep-pay-copy" data-a="copyLink">${proc === "Zelle" || proc === "Bank Transfer" ? "Copy details" : "Copy link"}</button></div>` : ""}
        ${proc === "Kurv" && cfg.kurv ? `<div class="ep-pay-apps"><button type="button" class="ep-pay-app" data-a="kurvType" style="background:transparent;font-family:inherit;font-size:.86rem;font-weight:700;cursor:pointer">Type card in Kurv</button></div>` : ""}
        ${need.length ? detailsEditor(need) : ""}
        ${app ? `<div class="ep-pay-apps"><a class="ep-pay-app" href="${esc(appHref(app))}"${isAndroid ? "" : ` target="_blank" rel="noopener"`}>${esc(app[0])}</a></div>` : ""}
        ${proc === "Paypal" && cfg.paypalClientId ? `<div class="ep-pay-hint">Type their card to charge it now, or leave the boxes empty to text and email them a payment link (card, Apple Pay, Google Pay, PayPal or Venmo).</div>` : ""}
        ${proc === "Kurv" && cfg.kurv ? `<div class="ep-pay-hint">Type card in Kurv opens Kurv's card page already filled in with the amount; the enrollment saves by itself once Kurv has the payment.</div>` : ""}
        ${proc === "Paypal" || proc === "Kurv" ? "" : proc === "Cash" ? `<div class="ep-pay-hint">Cash in hand: finish in Step 2 below.</div>` : (hasSend || app ? `<div class="ep-pay-hint">The CRM can't see this money: finish in Step 2 below once it's in. If you don't, a green banner reminds you.</div>` : "")}
        <div class="ep-pay-status"></div>
      </div>`;
      const btn = root.querySelector(".ep-pay-btn");
      if (btn) btn.onclick = () => onButton("send");
      root.querySelectorAll(".ep-pay-app[href]").forEach(a => a.addEventListener("click", () => {
        // Charging in SwipeSimple / Melio happens outside the CRM: keep the
        // form as pending so the banner reminds if Enroll isn't clicked.
        if (["SwipeSimple", "Melio"].includes(processor) && !ctx.validate()) savePending();
      }));
      const cl = root.querySelector('[data-a="copyLink"]');
      if (cl) cl.onclick = onCopy;
      const kt = root.querySelector('[data-a="kurvType"]');
      if (kt) kt.onclick = () => onButton("type");
      const sd = root.querySelector('[data-a="saveDetails"]');
      if (sd) sd.onclick = async () => {
        const body = {};
        root.querySelectorAll(".ep-pay-details textarea").forEach(t => { body[t.dataset.k] = t.value; });
        try { const j = await api("/api/enroll-pay/details", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); cfg.details = j.details; render(processor); }
        catch (e) { setStatus(esc(e.message), "err"); }
      };
      if (waiting) setStatus(`Link sent ${timeOf(waiting.sentAt)}. Waiting for the payment, this saves by itself once they pay.`, "wait");
      if (proc === "Paypal" && cfg.paypalClientId) mountCard(seq);
    }

    async function mountCard(seq) {
      let pp;
      try { pp = await loadSdk(cfg.paypalClientId); } catch { setStatus("PayPal card boxes didn't load. Payment links still work.", "err"); return; }
      if (seq !== renderSeq || !alive()) return;
      const btn = root.querySelector(".ep-pay-btn");
      const setFilled = (f) => {
        cardFilled = f;
        if (!btn) return;
        btn.classList.toggle("glow", f);
        btn.innerHTML = f ? "Submit payment now" : "Send payment link (SMS &amp; email)";
      };
      let cf;
      try {
        cf = pp.CardFields({
          createOrder: async () => {
            const j = await api("/api/enroll-pay/order", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contactId: ctx.contact.id, amount: ctx.getAmount(), program: ctx.getProgram(), snapshot: ctx.getSnapshot && ctx.getSnapshot() }) });
            return j.id;
          },
          onApprove: async (data) => {
            try {
              const j = await api("/api/enroll-pay/capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderID: data.orderID }) });
              paidNow(j.payment);
            } catch (e) {
              setStatus(esc(e.message || "The card was declined."), "err");
              if (btn) btn.disabled = false;
            }
          },
          onError: () => { setStatus("The card payment didn't go through. Check the details or try another card.", "err"); if (btn) btn.disabled = false; },
          inputEvents: {
            onChange: (data) => {
              const f = data && (data.fields || data);
              const empty = (k) => !f || !f[k] || f[k].isEmpty !== false;
              setFilled(!(empty("cardNumberField") && empty("cardExpiryField") && empty("cardCvvField")));
            },
          },
          style: {
            input: { "font-size": "15px", "font-family": "Arial, sans-serif", color: "#ffffff", padding: "10px 12px", "background-color": "#0b0b0e" },
            ".invalid": { color: "#ff6b6b" },
          },
        });
      } catch { cf = null; }
      if (!cf || !cf.isEligible()) { ["epCfNumber", "epCfExpiry", "epCfCvv"].forEach(id => root.querySelector("#" + id)?.remove()); return; }
      cardFields = cf;
      cf.NumberField({ placeholder: "Card number" }).render(root.querySelector("#epCfNumber"));
      cf.ExpiryField({ placeholder: "MM / YY" }).render(root.querySelector("#epCfExpiry"));
      cf.CVVField({ placeholder: "CVC" }).render(root.querySelector("#epCfCvv"));
    }

    // A payment already made (popup closed before it landed) or a link still
    // out for this contact.
    async function resume(id) {
      try {
        const { payment } = await api(`/api/enroll-pay/pending?contactId=${encodeURIComponent(ctx.contact.id)}${id ? `&id=${encodeURIComponent(id)}` : ""}`);
        if (!payment || !alive()) return null;
        if (payment.status === "paid") return payment;
        if (payment.status === "pending") { pendingRec = payment; return payment; }
        if (payment.processor === "paypal" || payment.processor === "kurv") { poll(payment); setStatus(`Link sent ${timeOf(payment.sentAt)} ($${money(payment.amount)}). Waiting for the payment, this saves by itself once they pay.`, "wait"); }
        return payment;
      } catch { /* nothing pending */ }
      return null;
    }

    return {
      render,
      resume,
      isWaiting: () => !!waiting,
      lastRec: () => pendingRec,
      setPending: (rec) => { pendingRec = rec; },
      markRecorded: (id) => api(`/api/enroll-pay/recorded/${id}`, { method: "POST" }).catch(() => {}),
      destroy: () => { stopPoll(); waiting = null; clearInterval(winTimer); window.removeEventListener("focus", onFocus); },
    };
  }

  return { mount };
})();

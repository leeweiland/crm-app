// Settings store a status by its ID, so renaming one never breaks a flow,
// form, calendar or segment. These show its name (a name saved before IDs
// still works).
function statusRefName(ref, statuses) { return (statuses || []).find(s => s.id === ref)?.label || (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(ref || "") ? "(deleted status)" : ref || ""); }
function statusRefId(ref, statuses) { return (statuses || []).find(s => s.label === ref)?.id || ref || ""; }
// Open a contact's Inbox thread. During a live CRM call (call-popup.js) a page
// load would hang the call up, so on the Inbox page it opens in place instead.
// Elsewhere during a call it opens in call-popup.js's call shell (the call
// keeps going in the bubble wherever you go).
// open "booking" = scroll their thread to the booking (booking notifications).
function openContactKeepingCall(id, open) {
  const target = id ? "/inbox.html?contact=" + encodeURIComponent(id) + (open ? "&open=" + encodeURIComponent(open) : "") : "/inbox.html";
  const CP = window.CallPopup, inFrame = window.top !== window;
  if (CP?.isInCall?.() && location.pathname === "/inbox.html" && window.openInboxContact && (inFrame || !CP.shellOpen?.())) {
    window.openInboxContact(id, open);
    return;
  }
  if (!inFrame && CP?.go) { CP.go(target); return; }
  location.href = target;
}
// PRA Inbox Android app = a Capacitor shell around /inbox.html whose
// WebView user agent carries "PRAInboxApp" (capacitor.config.json's
// appendUserAgent). Set before anything else so the nav filter below and
// the bell/push block at the bottom of this file can read it.
window.crmAppMode = /PRAInboxApp/.test(navigator.userAgent);
// App: the Inbox / Logs pages open on two centered buttons instead of the
// page title (+ the Inbox's Active / via Gmail toggles) -- Lee, 2026-11-27.
if (window.crmAppMode) {
  document.documentElement.classList.add("pra-app");
  const addAppSwitch = () => {
    const path = location.pathname;
    const host = path === "/inbox.html" ? document.querySelector(".inbox-title-row")
      : path === "/logs.html" ? document.querySelector(".lg-sticky")
      : path === "/calendar.html" ? document.querySelector(".cal-page-head") : null;
    if (!host || host.querySelector(".app-switch")) return;
    const sw = document.createElement("div");
    sw.className = "app-switch";
    sw.innerHTML = `<a href="/inbox.html"${path === "/inbox.html" ? ' class="on"' : ""}>Inbox</a><a href="/logs.html"${path === "/logs.html" ? ' class="on"' : ""}>Logs</a><a href="/calendar.html"${path === "/calendar.html" ? ' class="on"' : ""}>Calendar</a>`;
    host.prepend(sw);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", addAppSwitch); else addAppSwitch();
}
// Hover (computer) / long-press (phone, Inbox app) any icon to see its label.
if (!document.getElementById('pra-icon-tips-js')) {
  const s = document.createElement('script'); s.id = 'pra-icon-tips-js'; s.src = '/icon-tips.js?v=1';
  (document.head || document.documentElement).appendChild(s);
}
// Green "finish this enrollment" banner (payments waiting on the Enroll click).
if (!document.getElementById('pra-enroll-banner-js')) {
  const s = document.createElement('script'); s.id = 'pra-enroll-banner-js'; s.src = '/enroll-banner.js?v=2';
  (document.head || document.documentElement).appendChild(s);
}
// Red "refund needed" banner -- no close button, clears when PayPal shows the refund.
if (!document.getElementById('pra-refund-banner-js')) {
  const s = document.createElement('script'); s.id = 'pra-refund-banner-js'; s.src = '/refund-banner.js?v=2';
  (document.head || document.documentElement).appendChild(s);
}
// Every table's header row (sort bar) stays on screen while its rows scroll.
if (!document.getElementById('pra-sticky-heads-js')) {
  const s = document.createElement('script'); s.id = 'pra-sticky-heads-js'; s.src = '/sticky-heads.js?v=2';
  (document.head || document.documentElement).appendChild(s);
}
// Status history panel (clock button next to a contact's status dropdown).
if (!document.getElementById('pra-status-history-js')) {
  const s = document.createElement('script'); s.id = 'pra-status-history-js'; s.src = '/status-history.js?v=1';
  (document.head || document.documentElement).appendChild(s);
}

// Shared sidebar nav — injected into any page with an empty <div id="appSidebar">,
// same "one shared script, injected per page" pattern chat-app uses for chat-header.js.
//
// window.crmNavReady: this whole IIFE runs its fetches (me/team/etc) async,
// so window.crmMe/crmTeamUsers aren't guaranteed set by the time a page's
// OWN init code runs -- a page's rendering can easily resolve first (race,
// not sequence). Any code calling ownerFieldHtml/wireOwnerFields must
// `await window.crmNavReady` first so the shared globals it reads are
// actually populated, not silently render as "no admin, no team" on a page
// that happens to load fast.
window.crmNavReady = (async function () {
  const NAV_ITEMS = [
    { href: "/inbox.html", label: "Inbox" },
    { href: "/calendar.html", label: "Calendar" },
    { href: "/logs.html", label: "Logs" },
    { href: "/contacts.html", label: "Contacts" },
    { href: "/forms.html", label: "Forms" },
    { href: "/scheduling.html", label: "Calendar Embeds" },
    { href: "/products.html", label: "Products" },
    { href: "/flows.html", label: "Flows" },
    { href: "/campaigns.html", label: "Email Campaigns" },
    { href: "/automations.html", label: "Email Automations" },
    { href: "/workflows.html", label: "SMS Sequences" },
    { href: "/ai-agents.html", label: "AI Agents" },
    { href: "/reporting.html", label: "Reporting" },
    { href: "/financials.html", label: "Financials" },
    { href: "/connect-email.html", label: "Connect Email" },
    { href: "/settings.html", label: "Settings" },
  ];

  // Detail/editor pages aren't in NAV_ITEMS (they're reached by clicking
  // through from a list page, not from the sidebar) -- map each to the tab
  // it belongs to so the permission check and active-link highlighting
  // below treat e.g. contact-detail.html as part of "/contacts.html"
  // instead of an unrecognized path. Without this, any non-admin role
  // landing on one of these got redirected straight to their first allowed
  // tab (Inbox), since an unmapped path always fails allowedHrefs.has(path).
  const DETAIL_PAGE_PARENT = {
    "/contact-detail.html": "/contacts.html",
    "/summary-image.html": "/contacts.html",
    "/automation-builder.html": "/automations.html",
    "/automation-report.html": "/automations.html",
    "/workflow-detail.html": "/workflows.html",
    "/campaign-builder.html": "/campaigns.html",
    "/campaign-report.html": "/campaigns.html",
    "/form-builder.html": "/forms.html",
    "/scheduling-editor.html": "/scheduling.html",
    "/flow-builder.html": "/flows.html",
    "/ai-agent-editor.html": "/ai-agents.html",
    "/ai-agent-refunds.html": "/ai-agents.html",
  };

  const sidebar = document.getElementById("appSidebar");
  if (!sidebar) return;

  const [meRes, siteRes, navPermRes, teamRes] = await Promise.all([
    fetch("/api/auth/me"), fetch("/api/integrations/site"), fetch("/api/integrations/nav-permissions"), fetch("/api/auth/team"),
  ]);
  if (!meRes.ok) {
    location.href = "/login.html?next=" + encodeURIComponent(location.pathname);
    return;
  }
  const me = (await meRes.json()).user;
  // Shared by every page's "assigned to" dropdown (inbox sidebar/chat panel,
  // contacts table, contact detail page) so each doesn't fetch its own copy.
  window.crmTeamUsers = teamRes.ok ? (await teamRes.json()).users : [];
  const logoUrl = siteRes.ok ? (await siteRes.json()).logoUrl : "";
  // Admin is never restricted (see integrations_backend.js's
  // getNavPermissions comment) -- user/superuser only see whichever tabs an
  // admin has allowed for their role from Settings > Users, defaulting to
  // just Inbox + Contacts.
  const navPerms = navPermRes.ok ? await navPermRes.json() : { user: [], superuser: [] };
  const allowedHrefs = me.role === "admin" ? null : new Set(navPerms[me.role] || []);
  // Calendar (the Logs scheduler on its own page) goes with Logs access.
  const canSee = (href) => !allowedHrefs || allowedHrefs.has(href) || (href === "/calendar.html" && allowedHrefs.has("/logs.html"));
  let visibleItems = NAV_ITEMS.filter(item => canSee(item.href));
  // PRA Inbox Android app: the same menu as the CRM in a browser (every page
  // this user's role may see) -- Lee, 2026-12-14. It used to hold only
  // Inbox / Logs / Calendar and bounce every other page back to the Inbox.
  // A logo replaces the text wordmark entirely rather than sitting next to
  // it -- matches how the booking page's branding works (logo present hides
  // the brand-name line there too).
  const logoHtml = logoUrl
    ? `<img class="app-sidebar-logo-img" src="${logoUrl}" alt="Pacific Rim Athletics"/>`
    : `Pacific Rim Athletics`;

  const path = location.pathname;
  const effectivePath = DETAIL_PAGE_PARENT[path] || path;
  // Real enforcement, not just hiding the link -- a user/superuser landing
  // directly on a URL their role isn't allowed (typed in, bookmarked, an
  // old link) gets bounced to the first tab they DO have, same as an
  // expired session bouncing to login above.
  if (allowedHrefs && !canSee(effectivePath) && visibleItems.length) {
    location.href = visibleItems[0].href;
    return;
  }
  sidebar.innerHTML = `
    <div class="app-sidebar-logo">${logoHtml}</div>
    <nav>
      ${visibleItems.map(item => `<a class="app-nav-link${effectivePath === item.href ? " active" : ""}" href="${item.href}">${item.label}</a>`).join("")}
    </nav>
    <div class="app-sidebar-footer">
      ${me.first} ${me.last}<br/>
      <span class="pra-badge pra-badge-${me.role}">${me.role}</span>
      <div style="margin-top:8px"><a class="pra-link" id="logoutLink" style="font-size:.8rem">Log out</a></div>
    </div>
  `;
  document.getElementById("logoutLink").onclick = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    location.href = "/login.html";
  };

  // Off-canvas sidebar toggle (tablet/mobile only, see crm-design-system.css)
  // -- injected once here rather than per-page, so every page gets it for
  // free just by including this script and the empty #appSidebar div.
  if (!document.getElementById("appSidebarToggleBtn")) {
    const toggleBtn = document.createElement("button");
    toggleBtn.id = "appSidebarToggleBtn";
    toggleBtn.className = "app-sidebar-toggle-btn";
    toggleBtn.setAttribute("aria-label", "Open menu");
    toggleBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none"><path d="M4 6h16M4 12h16M4 18h16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
    const backdrop = document.createElement("div");
    backdrop.id = "appSidebarBackdrop";
    backdrop.className = "app-sidebar-backdrop";
    // Persistent top-center logo (tablet/mobile only) -- the in-sidebar
    // logo above is hidden at that breakpoint (crm-design-system.css) since
    // it's only ever visible while the off-canvas menu is slid open; this
    // stays visible whether the menu is open or closed.
    const mobileLogo = document.createElement("div");
    mobileLogo.id = "appMobileLogo";
    mobileLogo.className = "app-mobile-logo";
    mobileLogo.innerHTML = logoUrl
      ? `<img class="app-mobile-logo-img" src="${logoUrl}" alt="Pacific Rim Athletics"/>`
      : `<span style="font-family:var(--font-secondary);font-size:.85rem;color:var(--pra-white)">Pacific Rim Athletics</span>`;
    document.body.append(toggleBtn, backdrop, mobileLogo);

    const closeSidebar = () => { sidebar.classList.remove("open"); backdrop.classList.remove("show"); };
    toggleBtn.onclick = () => { sidebar.classList.toggle("open"); backdrop.classList.toggle("show"); };
    backdrop.onclick = closeSidebar;
    sidebar.querySelectorAll(".app-nav-link").forEach(link => link.addEventListener("click", closeSidebar));
  }

  window.crmMe = me;
})();

// ── "Assigned to" (contact.ownerId) -- shared across the Inbox sidebar/chat
// panel, the Contacts table, and the contact detail page, so all four stay
// visually/behaviorally consistent instead of four separate implementations.
// Admin-only to edit (contacts_backend.js's PATCH enforces this too, not
// just this UI) -- everyone else sees the current assignee as plain text.
function ownerFieldHtml(contact, extraClass) {
  const teamUsers = window.crmTeamUsers || [];
  // Every staff member can assign, not just admins (Lee, 2026-11-27) -- the
  // old read-only label also showed the full word "Unassigned" on phones.
  const options = `<option value="">Unassigned</option>` + teamUsers.map(u =>
    `<option value="${u.id}" ${contact?.ownerId === u.id ? 'selected' : ''}>${escapeHtmlForOwnerField(u.first)} ${escapeHtmlForOwnerField(u.last)}</option>`
  ).join('');
  return `<select class="pra-select owner-field-select${extraClass ? ' ' + extraClass : ''}" data-owner-contact="${contact?.id || ''}">${options}</select>`;
}
function escapeHtmlForOwnerField(s) { const d = document.createElement("div"); d.textContent = String(s ?? ""); return d.innerHTML; }
// Call once after inserting ownerFieldHtml() output into the DOM -- wires
// every unwired owner-field-select inside `root` (defaults to the whole
// page).
function wireOwnerFields(root, onSaved) {
  (root || document).querySelectorAll('.owner-field-select:not([data-owner-wired])').forEach(sel => {
    sel.dataset.ownerWired = "1";
    sel.addEventListener('click', (e) => e.stopPropagation());
    sel.addEventListener('change', async (e) => {
      e.stopPropagation();
      const contactId = sel.dataset.ownerContact;
      if (!contactId) return;
      const r = await fetch(`/api/contacts/${contactId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerId: sel.value || null }),
      });
      if (!r.ok) { showToast('Could not save assignment', true); return; }
      showToast('Assigned');
      if (onSaved) onSaved(contactId, sel.value || null);
    });
  });
}

function showToast(message, isError) {
  let el = document.getElementById("crmToast");
  if (!el) {
    el = document.createElement("div");
    el.id = "crmToast";
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.className = "toast show" + (isError ? " error" : "");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("show"), 3000);
}
window.showToast = showToast;

// Click-outside-to-close for every .modal-backdrop on the site, so users
// aren't forced to hunt for a Cancel button -- clicking the dimmed
// backdrop (not the panel itself) closes whichever modal is open, same
// affordance as clicking the panel's own Cancel/Close button.
//
// The mouse press has to have started on the backdrop too. A drag that
// begins inside the panel (selecting text, dragging a block) and releases
// out over the dimmed area still fires a click whose target is the
// backdrop (the nearest common ancestor of both ends), which used to close
// the modal mid-edit -- losing an unsaved email step that had never been
// committed.
let modalMouseDownTarget = null;
document.addEventListener("mousedown", (e) => { modalMouseDownTarget = e.target; }, true);
document.addEventListener("click", (e) => {
  if (e.target.classList && e.target.classList.contains("modal-backdrop") && modalMouseDownTarget === e.target) {
    e.target.classList.remove("show");
  }
});

// ── Mobile select enhancer ───────────────────────────────────────────────
// Android's native <select> renders a full-screen "tap Done" list picker
// once there are more than a few options -- this is what the "I have to
// press Done just to pick a status" complaints are about. Every <select>
// on every page gets wrapped with a lightweight custom trigger + popover
// that selects and closes on a single tap; crm-design-system.css only
// shows it at <=900px, so desktop keeps the normal native dropdown
// untouched. The real <select> stays in the DOM (just hidden on mobile)
// and remains the one source of truth for .value/.selectedIndex/'change',
// so no other page's code has to change to get this for free -- including
// code that sets .value directly without dispatching 'change' (caught via
// a per-instance property override below) and code that repopulates the
// option list later via .innerHTML (caught via a MutationObserver).
function escapeHtmlForMobileSelect(s) { const d = document.createElement("div"); d.textContent = String(s ?? ""); return d.innerHTML; }
function enhanceSelectForMobile(sel) {
  // A select already removed again by the time this runs (the MutationObserver
  // delivers records after the fact -- e.g. a condition row that replaces its
  // value <select> twice while loading) has nothing to wrap; if it's ever
  // re-attached the observer sees it as a fresh addition.
  if (!sel.parentNode) return;
  if (sel.dataset.mobileEnhanced || sel.multiple) return;
  sel.dataset.mobileEnhanced = "1";

  // Snapshot layout-relevant computed values before any DOM changes --
  // needed because plenty of pages size selects via descendant/type
  // selectors (e.g. ".chat-sidebar-filters select { flex:1 }") that only
  // ever match the real <select> tag, not the <span> anchor replacing it
  // visually. Copying className/id (below) covers class/id-based rules;
  // this covers type/descendant-selector rules the same way.
  const computed = getComputedStyle(sel);
  const layoutStyle = `flex:${computed.flex};min-width:${computed.minWidth};max-width:${computed.maxWidth};margin:${computed.margin};`;

  const wrap = document.createElement("span");
  wrap.className = "mobile-select-wrap";
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);
  sel.classList.add("mobile-select-native");

  const anchor = document.createElement("span");
  anchor.className = (sel.className || "").replace("mobile-select-native", "").trim() + " mobile-select-anchor";
  if (sel.id) anchor.id = sel.id; // deliberately duplicate -- see below
  anchor.setAttribute("style", layoutStyle + (sel.getAttribute("style") || ""));
  wrap.appendChild(anchor);

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "mobile-select-trigger";
  trigger.innerHTML = '<span class="mobile-select-trigger-label"></span><span class="mobile-select-trigger-caret">&#9662;</span>';
  anchor.appendChild(trigger);
  const label = trigger.querySelector(".mobile-select-trigger-label");

  // Appended to <body> (not the anchor) and positioned with `fixed`
  // coordinates computed at open time -- some anchors sit inside a
  // scrollable/clipping ancestor (e.g. a horizontally-scrolling filter
  // row), and an absolutely-positioned child would get clipped to that
  // ancestor's bounds instead of floating freely over the page below it.
  const menu = document.createElement("div");
  menu.className = "mobile-select-menu";
  document.body.appendChild(menu);

  // Options may carry a data-color attribute (e.g. status dropdowns, set
  // by the page populating them) -- the closed trigger box itself glows
  // that color when selected, same "status at a glance" idea as the
  // colored avatar rings elsewhere in the app (no per-option dots).
  // The Inbox sidebar's status/assigned selects are deliberately this tiny
  // even before the mobile enhancer touches them (see inbox.html's own
  // max-width on .convo-status-select/.owner-field-select) -- an ellipsis
  // there just wastes width restating "there's more text" for a label
  // nobody's meant to read in full at that size (status's glow color and
  // the OPEN dropdown's full untruncated list already carry the real
  // information). First letter only, no dots, saves the space instead.
  // owner-field-select is the base class every assigned-user dropdown gets
  // (chat panel header, Contacts table, sidebar rows alike) -- convo-owner-
  // field is the EXTRA class ownerFieldHtml() only adds for the sidebar's
  // own tight rows (see inbox.html's ownerFieldHtml(c.contact, 'convo-
  // owner-field') call). Checking the bare base class here over-applied
  // this to every owner select app-wide, including the chat panel header
  // and Contacts table, where there's plenty of room for the full name.
  const isCompactTrigger = sel.classList.contains("convo-status-select") || sel.classList.contains("convo-owner-field");
  // The label text shrank to one letter, but the anchor was still stuck at
  // whatever max-width the full-text select had (e.g. owner-field-select's
  // 110px) -- shrink the box itself to match, not just what's inside it.
  if (isCompactTrigger) {
    anchor.style.setProperty("max-width", "34px", "important");
    // No room left for the caret once the box is this narrow -- it was
    // winning the space over the letter itself (flex-shrink:0 on the
    // caret, default shrink on the label), so the letter wasn't showing
    // at all. The letter alone is the whole point here; drop the caret
    // and just center what's left.
    trigger.querySelector(".mobile-select-trigger-caret").style.display = "none";
    trigger.style.justifyContent = "center";
  }
  function renderTrigger() {
    const opt = sel.options[sel.selectedIndex];
    const fullText = opt ? opt.textContent : "";
    label.textContent = isCompactTrigger ? (fullText.trim().charAt(0).toUpperCase() || "") : fullText;
    trigger.disabled = sel.disabled;
    const color = opt && opt.dataset.color;
    anchor.classList.toggle("has-color-glow", !!color);
    if (color) anchor.style.setProperty("--opt-color", color);
  }
  function renderMenu() {
    menu.innerHTML = Array.from(sel.options).map((opt, i) => `
      <div class="mobile-select-option${i === sel.selectedIndex ? " selected" : ""}" data-i="${i}">${escapeHtmlForMobileSelect(opt.textContent)}</div>
    `).join("");
    menu.querySelectorAll(".mobile-select-option").forEach(item => item.onclick = (e) => {
      e.stopPropagation();
      sel.selectedIndex = Number(item.dataset.i);
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      closeMenu();
    });
  }
  function openMenu() {
    if (sel.disabled) return;
    renderMenu();
    const rect = anchor.getBoundingClientRect();
    menu.style.top = (rect.bottom + 4) + "px";
    menu.style.left = rect.left + "px";
    // min-width (not width) -- forcing the menu to the trigger's own width
    // meant a deliberately-shrunk trigger (e.g. the Inbox sidebar's compact
    // status/assigned selects) truncated every OPTION down to that same
    // narrow width too, not just the closed button. No fixed width lets it
    // size to its longest option's content instead; capped against the
    // viewport edge so it can't run off-screen to the right.
    menu.style.minWidth = rect.width + "px";
    menu.style.width = "max-content";
    menu.style.maxWidth = (window.innerWidth - rect.left - 12) + "px";
    menu.classList.add("open");
    document.addEventListener("mousedown", onOutsideClick, true);
  }
  function closeMenu() {
    menu.classList.remove("open");
    document.removeEventListener("mousedown", onOutsideClick, true);
  }
  function onOutsideClick(e) { if (!anchor.contains(e.target) && !menu.contains(e.target)) closeMenu(); }
  trigger.onclick = (e) => {
    e.stopPropagation();
    menu.classList.contains("open") ? closeMenu() : openMenu();
  };

  sel.addEventListener("change", renderTrigger);
  new MutationObserver(renderTrigger).observe(sel, { childList: true, attributes: true, attributeFilter: ["disabled"] });

  // Some pages assign `select.value = x` / `.selectedIndex = i` directly
  // without dispatching 'change' -- shadow the accessor on this one
  // instance so the trigger label stays in sync with those too. Only
  // affects JS reading/writing the property; the browser's own native
  // picker (still fully functional on desktop) mutates state at the
  // platform level and fires a real 'change' event either way, which the
  // listener above already handles.
  ["value", "selectedIndex"].forEach(prop => {
    const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, prop);
    Object.defineProperty(sel, prop, {
      configurable: true,
      get() { return desc.get.call(sel); },
      set(v) { desc.set.call(sel, v); renderTrigger(); },
    });
  });

  renderTrigger();
}
// A native <select> never fires 'change' when the option it already shows is
// picked again (confirmed live) -- so an already-Enrolled contact could never
// re-open the enrollment popup (renewal/travel) from a status dropdown. On
// mousedown, a status select showing ENROLLED is temporarily blanked
// (selectedIndex -1) so picking Enrolled again IS a change; closing the
// dropdown without picking anything puts ENROLLED straight back on blur.
// While blanked, the real value is kept in data-held-value -- praSelectValue
// reads that, so an autosave that happens to run mid-click can never read the
// blank as "status cleared". (The mobile custom menu already fires change
// unconditionally, so this only matters for the native desktop dropdown.)
function praMakeEnrolledReselectable(sel) {
  if (!sel || sel.dataset.enrolledReselectable) return;
  sel.dataset.enrolledReselectable = "1";
  sel.addEventListener("mousedown", () => {
    if (sel.dataset.heldValue === undefined && String(sel.value).toUpperCase() === "ENROLLED") {
      sel.dataset.heldValue = sel.value;
      sel.selectedIndex = -1;
    }
  });
  // Capture phase: cleared before any page's own change handler runs, so
  // those handlers see an ordinary change to whatever was picked.
  sel.addEventListener("change", () => { delete sel.dataset.heldValue; }, true);
  sel.addEventListener("blur", () => {
    if (sel.dataset.heldValue === undefined) return;
    const held = sel.dataset.heldValue;
    delete sel.dataset.heldValue;
    if (sel.selectedIndex === -1) sel.value = held;
  });
}
window.praMakeEnrolledReselectable = praMakeEnrolledReselectable;
window.praSelectValue = (sel) => (sel && sel.dataset.heldValue !== undefined ? sel.dataset.heldValue : sel ? sel.value : "");
function enhanceAllSelectsForMobile(root) {
  (root || document).querySelectorAll("select:not(.mobile-select-native)").forEach(enhanceSelectForMobile);
}
enhanceAllSelectsForMobile();
new MutationObserver((records) => {
  for (const r of records) {
    r.addedNodes.forEach(node => {
      if (node.nodeType !== 1) return;
      if (node.matches && node.matches("select")) enhanceSelectForMobile(node);
      if (node.querySelectorAll) node.querySelectorAll("select").forEach(enhanceSelectForMobile);
    });
  }
}).observe(document.body, { childList: true, subtree: true });

// Shared client-side pagination bar -- same "Showing X-Y of Z" / per-page
// picker / Prev-Next markup contacts.html uses for its server-paged table,
// reused as-is on list pages (campaigns, forms, flows, automations,
// sequences, ai agents) that fetch their full row set in one shot and just
// need to page through it client-side rather than re-fetching per page.
function praRenderPagination(container, { total, page, pageSize, onPrev, onNext, onPageSize }) {
  container.style.cssText = 'display:flex;align-items:center;gap:14px;margin-top:14px;font-size:.85rem;flex-shrink:0';
  container.innerHTML = `
    <span class="pra-muted" data-pg-summary></span>
    <span style="flex:1"></span>
    <label class="pra-muted" style="display:flex;align-items:center;gap:6px">
      Per page
      <select class="pra-select" data-pg-size style="width:auto">
        <option value="10">10</option>
        <option value="20">20</option>
        <option value="50">50</option>
        <option value="100">100</option>
      </select>
    </label>
    <button class="pra-btn pra-btn-ghost pra-btn-sm" data-pg-prev type="button">‹ Prev</button>
    <span class="pra-muted" data-pg-indicator></span>
    <button class="pra-btn pra-btn-ghost pra-btn-sm" data-pg-next type="button">Next ›</button>
  `;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const start = total ? (page - 1) * pageSize + 1 : 0;
  const end = Math.min(page * pageSize, total);
  container.querySelector('[data-pg-summary]').textContent = total ? `Showing ${start.toLocaleString()}–${end.toLocaleString()} of ${total.toLocaleString()}` : 'No results';
  container.querySelector('[data-pg-indicator]').textContent = `Page ${page} of ${pageCount}`;
  const prevBtn = container.querySelector('[data-pg-prev]');
  const nextBtn = container.querySelector('[data-pg-next]');
  const sizeSelect = container.querySelector('[data-pg-size]');
  prevBtn.disabled = page <= 1;
  nextBtn.disabled = page >= pageCount;
  sizeSelect.value = String(pageSize);
  prevBtn.onclick = onPrev;
  nextBtn.onclick = onNext;
  sizeSelect.onchange = (e) => onPageSize(parseInt(e.target.value, 10) || 20);
}
window.praRenderPagination = praRenderPagination;

// Same mechanism as contacts.html's #contactsTablePanel and reporting.html's
// Attribution/Reporting tabs: keeps the pagination bar always in view
// instead of requiring a page-level scroll past however many rows are on
// the current page to reach it. Recomputed (not a fixed vh value) since the
// panel's own top position can shift -- call after every render, on window
// resize, and on tab switch for a multi-tab page.
function praResizeTablePanel(panelId, paginationContainerId) {
  const panel = document.getElementById(panelId);
  const bar = document.getElementById(paginationContainerId);
  // window.innerHeight reads 0 while the tab/pane itself isn't actually
  // being rendered (e.g. backgrounded) -- computing off that would bake in
  // a bogus, too-short height that then never gets corrected, since nothing
  // fires another resize event once the pane comes back. Skip entirely
  // rather than risk that; the next real resize/render call fixes it.
  if (!panel || !bar || panel.getBoundingClientRect().width === 0 || window.innerHeight < 200) return;
  const top = panel.getBoundingClientRect().top;
  const available = window.innerHeight - top - bar.offsetHeight - 24;
  panel.style.maxHeight = Math.max(240, Math.round(available)) + 'px';
}
window.praResizeTablePanel = praResizeTablePanel;

// ── PRA Inbox Android app: bell icon (turns inbound-SMS push on/off for this
// phone) + notification taps open that contact's thread. Only runs inside
// the app; the regular CRM in a browser never sees any of this.
if (window.crmAppMode) (function () {
  const style = document.createElement("style");
  style.textContent = `
    #crmPushBell { position: fixed; top: 14px; right: 14px; z-index: 300; width: 40px; height: 40px; border-radius: 8px;
      display: flex; align-items: center; justify-content: center; background: var(--pra-panel-2); border: 1px solid var(--pra-border);
      color: var(--pra-dim); cursor: pointer; padding: 0; }
    #crmPushBell svg { width: 20px; height: 20px; }
    #crmPushBell.on { color: var(--pra-blue); border-color: var(--pra-blue); }
    #crmPushBell.on .bell-slash { display: none; }
    body:has(#chatView.thread-open) #crmPushBell { display: none; }`;
  document.head.appendChild(style);

  const TOKEN_KEY = "praInboxPushToken";
  const OFF_KEY = "praInboxPushOff";
  const ls = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} } };

  function plugin() { return window.Capacitor?.Plugins?.PushNotifications || null; }

  const bell = document.createElement("button");
  bell.id = "crmPushBell";
  bell.type = "button";
  bell.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><path class="bell-slash" d="M3 3l18 18"/></svg>';
  function paint(on) {
    bell.classList.toggle("on", !!on);
    bell.setAttribute("aria-label", on ? "Text notifications on" : "Text notifications off");
    bell.title = on ? "Text notifications on (tap to turn off)" : "Turn on text notifications";
  }
  paint(!!ls.get(TOKEN_KEY) && !ls.get(OFF_KEY));

  async function register() {
    const P = plugin();
    if (!P) { window.showToast?.("Notifications need the PRA Inbox app", true); return; }
    let perm = await P.checkPermissions();
    if (perm.receive !== "granted") perm = await P.requestPermissions();
    if (perm.receive !== "granted") { window.showToast?.("Notifications are blocked. Allow them in Android Settings > Apps > PRA Inbox.", true); paint(false); return; }
    await P.register(); // token arrives on the "registration" listener below
  }
  async function saveToken(token) {
    ls.set(TOKEN_KEY, token);
    if (ls.get(OFF_KEY)) return;
    const r = await fetch("/api/push/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, platform: "android" }) });
    paint(r.ok);
    return r.ok;
  }

  bell.onclick = async () => {
    const on = bell.classList.contains("on");
    if (on) {
      ls.set(OFF_KEY, "1");
      const token = ls.get(TOKEN_KEY);
      if (token) await fetch("/api/push/unregister", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
      paint(false);
      window.showToast?.("Text notifications off");
    } else {
      ls.set(OFF_KEY, null);
      window._praInboxAnnounce = true;
      await register();
    }
  };

  function boot() {
    document.body.appendChild(bell);
    const P = plugin();
    if (!P) return;
    // A page inside the call shell's frame (call-popup.js): the page under it
    // already listens; a second set would handle every tap twice.
    if (window.top !== window) return;
    // Without a channel of our own Android files pushes under a normal-importance
    // fallback: straight to the notification list, no banner, so on a muted
    // phone nothing shows at all (Lee, 2026-12-26). 5 = pops up as a banner.
    // crm_push.js sends to this id; Android ignores repeat creates.
    P.createChannel?.({ id: "pra_messages", name: "Messages", description: "New texts, emails, bookings and payments", importance: 5, visibility: 0, vibration: true })?.catch?.(() => {});
    P.addListener("registration", async t => {
      const ok = await saveToken(t.value);
      if (window._praInboxAnnounce) { window._praInboxAnnounce = false; window.showToast?.(ok ? "Text notifications on" : "Could not turn on notifications", !ok); }
    });
    P.addListener("registrationError", e => { paint(false); window.showToast?.("Notification setup failed: " + (e?.error || "unknown"), true); });
    // App open on screen: builds from 2026-12-29 on (PRAInboxBanner) show the
    // normal banner themselves; older builds show nothing, so toast there.
    P.addListener("pushNotificationReceived", n => { if (!/PRAInboxBanner/.test(navigator.userAgent)) window.showToast?.(`${n.title || "New text"}: ${n.body || ""}`); });
    // Tapped a notification: open that contact's thread.
    P.addListener("pushNotificationActionPerformed", a => {
      const d = a?.notification?.data || {};
      // A payment with no contact found opens Financials, not the Inbox list.
      if (!d.contactId && d.paymentId && !window.CallPopup?.isInCall?.()) { location.href = "/financials.html"; return; }
      openContactKeepingCall(d.contactId, d.open);
    });
    // Refresh the token every launch (FCM can rotate it), unless switched off.
    // First launch turns notifications on by default (asks permission once).
    // Only the very first launch ever ASKS for permission; after that this
    // just refreshes silently when permission is already granted. Asking on
    // every page load re-opened Android's permission prompt on each screen
    // for anyone who tapped "Don't allow" (and a prompt landing mid page
    // change crashed the app on the test emulator). The bell still asks.
    if (!ls.get(OFF_KEY) && location.pathname !== "/login.html") {
      window.crmNavReady?.then(async () => {
        if (!window.crmMe || !P) return;
        try {
          const perm = await P.checkPermissions();
          if (perm.receive === "granted") { register().catch(() => {}); return; }
          if (ls.get("praInboxPushAsked")) { paint(false); return; }
          ls.set("praInboxPushAsked", "1");
          window._praInboxAnnounce = true;
          register().catch(() => {});
        } catch {}
      });
    }
  }
  if (document.body) boot(); else document.addEventListener("DOMContentLoaded", boot);
})();

// Failed-send banner (Lee, 2026-11-13): a text or email YOU sent from the
// Inbox that failed or bounced in the last 7 days shows as a red bar at the
// top of every page. Clicking it opens that chat (and clears it); X clears
// it. The same failure also pushes to your PRA Inbox app (failed_sends.js).
(function () {
  if (/\/login\.html$/.test(location.pathname)) return;
  const style = document.createElement("style");
  style.textContent = `
    #crmFailedSends { position: fixed; top: 8px; left: 50%; transform: translateX(-50%); z-index: 1200;
      width: min(640px, calc(100vw - 16px)); display: flex; flex-direction: column; gap: 6px; pointer-events: none; }
    #crmFailedSends .fs-item { pointer-events: auto; display: flex; align-items: center; gap: 10px; padding: 9px 10px 9px 14px;
      background: #c62828; color: #fff; border-radius: 9px; box-shadow: 0 6px 20px rgba(0,0,0,.28); cursor: pointer;
      font-family: var(--font-primary, inherit); font-size: .84rem; line-height: 1.3; }
    #crmFailedSends .fs-item:hover { background: #b71c1c; }
    #crmFailedSends .fs-text { flex: 1; min-width: 0; }
    #crmFailedSends .fs-text b { font-weight: 700; }
    #crmFailedSends .fs-sub { display: block; opacity: .85; font-size: .76rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #crmFailedSends .fs-open { flex-shrink: 0; font-weight: 700; text-decoration: underline; font-size: .78rem; }
    #crmFailedSends .fs-x { flex-shrink: 0; background: none; border: 0; color: #fff; font-size: 1.15rem; line-height: 1; padding: 2px 4px; cursor: pointer; opacity: .9; }
    #crmFailedSends .fs-more { pointer-events: auto; align-self: center; background: #c62828; color: #fff; border-radius: 8px; padding: 4px 10px; font-size: .76rem; cursor: pointer; }`;
  document.head.appendChild(style);
  const esc = (s) => { const d = document.createElement("div"); d.textContent = String(s ?? ""); return d.innerHTML; };
  const when = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); };
  // Twilio/SES wording -> plain words; anything unknown is shown as-is.
  const niceReason = (r) => !r ? "" : /1600 character|Twilio (30019|21617)/i.test(r) ? "Too long for the carrier (send it shorter)" : /Twilio 30007/.test(r) ? "Blocked by the carrier as spam" : /Twilio (30003|30005|30006|21211|21614)/.test(r) ? "Their number can't get texts" : /Twilio 30034/.test(r) ? "Our texting number isn't registered" : /opted out|unsubscribed|21610/i.test(r) ? "They opted out of texts" : /not a valid|invalid.*(number|phone)|21211|21614/i.test(r) ? "Not a valid phone number" : String(r).slice(0, 80);
  let items = [], showAll = false, box = null;
  async function dismiss(ids) {
    items = items.filter(i => !ids.includes(i.id));
    render();
    try { await fetch("/api/failed-sends/dismiss", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) }); } catch { /* shows again next load */ }
  }
  function render() {
    if (!box) { box = document.createElement("div"); box.id = "crmFailedSends"; document.body.appendChild(box); }
    const shown = showAll ? items : items.slice(0, 3);
    box.innerHTML = shown.map(i => `
      <div class="fs-item" data-id="${esc(i.id)}" data-contact="${esc(i.contactId || "")}" role="button" title="Open this chat">
        <span class="fs-text">${i.senderName ? `<b>${esc(i.senderName)}:</b> ` : ""}<b>${i.channel === "email" ? (i.status === "bounced" ? "Email bounced" : "Email failed to send") : "Text failed to send"}</b> to ${esc(i.name || "a contact")} · ${esc(when(i.at))}
          ${i.reason || i.preview ? `<span class="fs-sub">${esc([niceReason(i.reason), i.preview ? "“" + i.preview + "”" : ""].filter(Boolean).join(" · "))}</span>` : ""}</span>
        <span class="fs-open">Open chat</span>
        <button class="fs-x" type="button" title="Dismiss" aria-label="Dismiss">&times;</button>
      </div>`).join("") + (items.length > shown.length ? `<div class="fs-more">+${items.length - shown.length} more failed</div>` : "");
    box.querySelectorAll(".fs-item").forEach(el => {
      el.onclick = (e) => {
        const id = el.dataset.id, contact = el.dataset.contact;
        if (e.target.closest(".fs-x")) { e.stopPropagation(); dismiss([id]); return; }
        dismiss([id]).finally(() => { if (contact) openContactKeepingCall(contact); });
      };
    });
    const more = box.querySelector(".fs-more");
    if (more) more.onclick = () => { showAll = true; render(); };
  }
  async function load() {
    if (document.visibilityState === "hidden") return;
    try {
      const r = await fetch("/api/failed-sends");
      if (!r.ok) return;
      items = (await r.json()).items || [];
      render();
    } catch { /* offline -- try again next tick */ }
  }
  function boot() { load(); setInterval(load, 60000); document.addEventListener("visibilitychange", load); }
  if (document.body) boot(); else document.addEventListener("DOMContentLoaded", boot);
})();

// Refresh keeps the subtab you were on (Lee, 2026-11-29), on every page:
// clicking a subtab (.tab-btn[data-tab], Reporting's journey subtabs)
// remembers it for this page + URL in this browser tab (sessionStorage, so a
// new tab still opens on the default); after a reload it's clicked again.
// A URL that names its own tab (?tab= or #hash, e.g. Settings deep links) wins.
(function rememberSubtabs() {
  const GROUPS = [{ sel: ".tab-btn[data-tab]", attr: "tab" }, { sel: ".journey-subtab-btn[data-subtab]", attr: "subtab" }];
  const key = "crm-subtab:" + location.pathname + location.search;
  const read = () => { try { return JSON.parse(sessionStorage.getItem(key) || "{}"); } catch { return {}; } };
  document.addEventListener("click", (e) => {
    for (const g of GROUPS) {
      const btn = e.target.closest?.(g.sel);
      if (!btn || btn.closest(".modal-backdrop, .modal, [role=dialog]")) continue;
      const saved = read(); saved[g.attr] = btn.dataset[g.attr];
      try { sessionStorage.setItem(key, JSON.stringify(saved)); } catch {}
    }
  }, true);
  if (new URLSearchParams(location.search).has("tab") || location.hash) return;
  function restore() {
    const saved = read();
    GROUPS.forEach((g, i) => {
      const val = saved[g.attr];
      if (!val) return;
      // Main tabs first, then subtabs inside them; retry briefly for pages that build their tabs late.
      let tries = 0;
      const attempt = () => {
        const btn = [...document.querySelectorAll(g.sel)].find(b => b.dataset[g.attr] === val && !b.closest(".modal-backdrop, .modal, [role=dialog]"));
        if (btn) { if (!btn.classList.contains("active")) btn.click(); return; }
        if (++tries < 20) setTimeout(attempt, 100);
      };
      setTimeout(attempt, i * 150);
    });
  }
  if (document.readyState === "complete") setTimeout(restore, 0); else window.addEventListener("load", () => setTimeout(restore, 0));
})();

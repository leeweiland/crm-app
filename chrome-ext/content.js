// PRA Ads Columns: draws the CRM columns inside the ad platform's own table.
// Meta: a dark block at the right edge of the Name column (widen the Name
// column to make room), a header block in the Name header, and a totals block
// in the "Results from ..." footer. Row IDs come from page_meta.js.
// Data: one CRM request per date range / attribution model (the CRM caches it;
// the refresh button forces a new one). Nothing polls.
(() => {
  const PLATFORM = location.hostname === "ads.google.com" ? "google" : "meta";
  const COLS = window.PRA_COLUMNS, FMT = window.PRA_FMT;
  const BY_KEY = Object.fromEntries(COLS.map(c => [c.k, c]));
  const COL_W = 92;
  const DEFAULTS = { cols: window.PRA_DEFAULT_COLS.slice(), model: "first" };
  // Column views come from the CRM (Reporting -> Ad Columns): { model, defaultView,
  // views: [{id, name, match, cols}] }. A view is auto-picked when every selected
  // campaign's name contains one of its comma-separated match words; otherwise the
  // default view shows. The gear can pin a view instead (remembered per browser).
  let crmSettings = null, viewPick = "auto";
  const settings = {
    get model() { return crmSettings?.model || "first"; },
    get cols() { return currentView()?.cols || DEFAULTS.cols; },
  };
  let data = null, dataKey = null, loading = false, error = null, crmUrl = "https://crm-app-production-eb8f.up.railway.app";
  let ver = 1, range = null, narrowWarned = false;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const activeCols = () => settings.cols.map(k => BY_KEY[k]).filter(Boolean);
  function selectedCampaigns() {
    const sel = A.selection();
    if (sel.campaigns.length) return sel.campaigns;
    return [...new Set(sel.adsets.map(id => data?.parents?.adset?.[id]).filter(Boolean))];
  }
  function autoView() {
    if (!crmSettings) return null;
    const names = selectedCampaigns().map(id => data?.names?.campaign?.[id]).filter(Boolean).map(n => n.toUpperCase());
    if (names.length) {
      for (const v of crmSettings.views) {
        const words = (v.match || "").split(",").map(w => w.trim().toUpperCase()).filter(Boolean);
        if (words.length && names.every(n => words.some(w => n.includes(w)))) return v;
      }
    }
    return crmSettings.views.find(v => v.id === crmSettings.defaultView) || crmSettings.views[0];
  }
  function currentView() {
    if (!crmSettings) return null;
    return (viewPick !== "auto" && crmSettings.views.find(v => v.id === viewPick)) || autoView();
  }
  function loadSettings() {
    try {
      chrome.runtime.sendMessage({ type: "crm", path: "/api/reporting/ext-columns/settings" }, (res) => {
        if (chrome.runtime.lastError || !res) return;
        if (res.status === 200 && res.json?.views?.length) {
          const modelBefore = settings.model;
          crmSettings = res.json; ver++;
          if (settings.model !== modelBefore) ensureData(false);
        }
      });
    } catch { /* extension reloaded */ }
  }
  try { chrome.storage.local.get({ praView: "auto" }, (s) => { viewPick = s.praView || "auto"; ver++; }); } catch { /* ignore */ }
  loadSettings();
  // Pick up edits made in the CRM when you come back to this tab (no polling).
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") loadSettings(); });
  // Dragging a header label reorders the view on screen and saves it to the CRM.
  const saveViewCols = (cols) => {
    const v = currentView();
    if (!v || !crmSettings) { ver++; return; }
    v.cols = cols; ver++;
    try {
      chrome.runtime.sendMessage({ type: "crm", path: "/api/reporting/ext-columns/settings", method: "PUT", body: { model: crmSettings.model, defaultView: crmSettings.defaultView, views: crmSettings.views } }, (res) => {
        if (chrome.runtime.lastError || !res || res.status !== 200) toast("Couldn't save the new column order to the CRM.");
        else crmSettings = res.json;
      });
    } catch { /* ignore */ }
  };

  // ── Name column width that sticks ──
  // Meta and Google each keep the Name column's width per tab and drop it on
  // navigation/refresh. The width you last dragged it to is remembered here (one
  // value per platform) and re-applied on every tab: Meta through its own table's
  // resize callback (page_meta.js reads data-pra-name-w), Google by setting the
  // name cells' width. A drag is recognised as a mousedown on the table header or
  // the Name column's edge that leaves the width changed when the mouse comes up.
  // Google: EVERY column you drag is remembered (essfield -> width), since Google
  // forgets them all on navigation/refresh -- e.g. widen Status once and its
  // "Eligible (Learning) ..." text stops wrapping into fat rows.
  const WKEY = "praNameW_" + PLATFORM;
  const GKEY = "praColW_google";
  let nameW = null, downW = null, colW = {}, downCols = null;
  const root = document.documentElement;
  const publishW = () => { if (nameW) root.dataset.praNameW = String(nameW); };
  if (PLATFORM === "meta") {
    // Until you drag it yourself, the Name column defaults to room for every CRM column plus ~220px of name.
    try { chrome.storage.local.get(WKEY, (s) => { nameW = s?.[WKEY] || (activeCols().length * COL_W + 34 + 220); publishW(); }); } catch { /* ignore */ }
  } else {
    try { chrome.storage.local.get(GKEY, (s) => { colW = s?.[GKEY] || {}; }); } catch { /* ignore */ }
  }
  const nameHeaderNow = () => { const r = A.rows(); return r.length ? A.header(r[0].host) : null; };
  const googleHeaderWidths = () => {
    const t = A.table?.();
    const out = {};
    if (t) for (const h of t.querySelectorAll('[role="columnheader"][essfield]')) out[h.getAttribute("essfield")] = Math.round(h.getBoundingClientRect().width);
    return out;
  };
  document.addEventListener("mousedown", (e) => {
    if (e.target.closest?.(".pra-block")) return;
    if (PLATFORM === "google") {
      if (!e.target.closest?.("ess-table")) return;
      downCols = googleHeaderWidths();
      downW = 1;
      return;
    }
    const h = nameHeaderNow();
    if (!h) return;
    const r = h.getBoundingClientRect();
    const onEdge = Math.abs(e.clientX - r.right) < 14 && e.clientY >= r.top - 4;
    if (!onEdge && !e.target.closest?.('[role="columnheader"]')) return;
    downW = r.width;
    root.dataset.praMouseDown = "1";
  }, true);
  document.addEventListener("mouseup", () => {
    if (downW == null) return;
    const before = downW, beforeCols = downCols;
    setTimeout(() => {
      downW = null; downCols = null;
      root.dataset.praMouseDown = "";
      if (PLATFORM === "google") {
        const now = googleHeaderWidths();
        let changed = false;
        for (const [f, w] of Object.entries(now)) if (beforeCols?.[f] != null && Math.abs(w - beforeCols[f]) > 3) { colW[f] = w; changed = true; }
        if (changed) { try { chrome.storage.local.set({ [GKEY]: colW }); } catch { /* ignore */ } }
        return;
      }
      const h = nameHeaderNow();
      if (!h) return;
      const w = Math.round(h.getBoundingClientRect().width);
      if (Math.abs(w - before) > 3) { nameW = w; try { chrome.storage.local.set({ [WKEY]: w }); } catch { /* ignore */ } publishW(); }
    }, 500);
  }, true);

  // ── Date range from the page ──
  const MON = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
  const DATE_RE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? (\d{1,2})(?:, (\d{4}))?/g;
  function parseRangeText(t) {
    const hits = [...t.matchAll(DATE_RE)];
    if (!hits.length) return null;
    const year = hits.map(h => h[3]).filter(Boolean).pop();
    if (!year) return null;
    const ymd = (h) => `${h[3] || year}-${String(MON[h[1]]).padStart(2, "0")}-${String(h[2]).padStart(2, "0")}`;
    let start = ymd(hits[0]), end = ymd(hits[hits.length - 1]);
    if (start > end && !hits[0][3]) start = `${Number(year) - 1}${start.slice(4)}`; // "Dec 20 – Jan 5, 2027"
    return { start, end, label: t.trim() };
  }
  function findRangeText() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let best = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.nodeValue;
      if (!t || t.length > 90 || !/\d{4}/.test(t)) continue;
      DATE_RE.lastIndex = 0;
      if (!DATE_RE.test(t)) continue;
      const el = n.parentElement;
      if (!el || el.closest(".pra-block, .pra-pop, .pra-modal")) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || r.top > 320) continue;
      if (!best || r.top < best.top) best = { t: el.closest("[role=button]")?.innerText || t, top: r.top };
    }
    return best ? parseRangeText(best.t.replace(/\s+/g, " ")) : null;
  }

  // ── Platform adapters ──
  const meta = {
    rows() { return [...document.querySelectorAll('[role="table"] [data-pra-id]')].map(cell => ({ host: cell, id: cell.dataset.praId, type: cell.dataset.praType })); },
    header(first) {
      if (!first) return null;
      const r = first.getBoundingClientRect();
      return [...document.querySelectorAll('[role="table"] [role="columnheader"]')].find(h => { const hr = h.getBoundingClientRect(); return hr.left <= r.left + 14 && hr.right >= r.right - 14; }) || null;
    },
    footer(first) {
      if (!first) return null;
      const table = document.querySelector('[role="table"]');
      const walker = document.createTreeWalker(table, NodeFilter.SHOW_TEXT);
      const r = first.getBoundingClientRect();
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!/^\s*Results from/.test(n.nodeValue || "")) continue;
        for (let el = n.parentElement; el && el !== table; el = el.parentElement) {
          const er = el.getBoundingClientRect();
          if (Math.abs(er.left - r.left) < 16 && Math.abs(er.width - r.width) < 16) return el;
          if (er.width > r.width + 40) break;
        }
      }
      return null;
    },
    level(rows) {
      if (rows[0]?.type) return rows[0].type;
      const p = location.pathname;
      return /campaigns/.test(p) ? "campaign" : /adsets/.test(p) ? "adset" : "ad";
    },
    selection() {
      const u = new URL(location.href);
      const ids = (k) => (u.searchParams.get(k) || "").split(",").filter(Boolean);
      return { campaigns: ids("selected_campaign_ids"), adsets: ids("selected_adset_ids") };
    },
  };
  // Google Ads: the page has no IDs in its table. A row's ID comes from the
  // "Campaign ID" / "Ad group ID" / "Ad ID" column when that column is shown,
  // otherwise campaigns and ad groups are matched by name (the CRM sends the
  // names; campaign names are unique per account, a duplicated ad group name is
  // left blank rather than guessed). The Ads tab needs the Ad ID column.
  const ID_HEADER = { campaign: /^Campaign ID\b/i, adset: /^Ad group ID\b/i, ad: /^Ad ID\b/i };
  let nameIndex = { at: null };
  function idByName(level, name) {
    if (!data?.names || level === "ad") return null;
    if (nameIndex.at !== data) {
      nameIndex = { at: data };
      for (const lvl of ["campaign", "adset"]) {
        const m = new Map();
        for (const [id, n] of Object.entries(data.names[lvl] || {})) m.set(n, m.has(n) ? null : id);
        nameIndex[lvl] = m;
      }
    }
    return nameIndex[level]?.get(name) || null;
  }
  const google = {
    table() { return document.querySelector('ess-table[debugid="main-ess-table"]') || document.querySelector("ess-table"); },
    level() { const p = location.pathname; return /\/aw\/adgroups/.test(p) ? "adset" : /\/aw\/ads\b/.test(p) ? "ad" : "campaign"; },
    headers(t) { return [...t.querySelectorAll('[role="columnheader"]')]; },
    nameHeader(t) { const hs = this.headers(t); return hs.find(h => h.classList.contains("last-frozen-column")) || hs.find(h => h.getAttribute("essfield") === "name") || null; },
    rows() {
      const t = this.table();
      if (!t) return [];
      const nh = this.nameHeader(t);
      if (!nh) return [];
      const lvl = this.level();
      const nf = nh.getAttribute("essfield");
      const idf = this.headers(t).find(h => ID_HEADER[lvl].test(h.innerText.trim()))?.getAttribute("essfield");
      const out = [];
      for (const r of t.querySelectorAll(".particle-table-row")) {
        if (r.classList.contains("particle-table-summary-row")) continue;
        const host = r.querySelector(`ess-cell[essfield="${CSS.escape(nf)}"]`);
        if (!host) continue;
        let id = idf ? (r.querySelector(`ess-cell[essfield="${CSS.escape(idf)}"]`)?.innerText || "").replace(/\D/g, "") : "";
        if (!id) id = idByName(lvl, (host.innerText || "").split("\n")[0].trim());
        // Rows not matched yet still get a block (dots until the CRM answers), so the header and totals appear.
        out.push({ host, id: id || "", type: lvl });
      }
      return out;
    },
    header() { const t = this.table(); return t ? this.nameHeader(t) : null; },
    nameCells() {
      const t = this.table(), nh = t && this.nameHeader(t);
      if (!nh) return [];
      return [nh, ...t.querySelectorAll(`ess-cell[essfield="${CSS.escape(nh.getAttribute("essfield"))}"]`)];
    },
    footer() {
      const t = this.table(), nh = t && this.nameHeader(t);
      const sr = nh && t.querySelector(".particle-table-summary-row");
      return sr ? sr.querySelector(`ess-cell[essfield="${CSS.escape(nh.getAttribute("essfield"))}"]`) : null;
    },
    selection() {
      const u = new URL(location.href);
      return { campaigns: [u.searchParams.get("campaignId")].filter(Boolean), adsets: [u.searchParams.get("adGroupId")].filter(Boolean) };
    },
  };
  const A = PLATFORM === "meta" ? meta : google;

  // ── Data ──
  function ensureData(force) {
    if (!range) return;
    const key = `${PLATFORM}|${range.start}|${range.end}|${settings.model}`;
    if (!force && (key === dataKey || loading)) return;
    loading = true; error = null; ver++;
    const path = `/api/reporting/ext-columns?platform=${PLATFORM}&start=${range.start}&end=${range.end}&model=${settings.model}${force ? "&fresh=1" : ""}`;
    try {
      chrome.runtime.sendMessage({ type: "crm", path }, (res) => {
        loading = false; dataKey = key;
        if (chrome.runtime.lastError || !res) error = "The extension was reloaded: refresh this page";
        else if (res.status === 401) error = "login";
        else if (res.status === 0) error = "Can't reach the CRM (" + (res.error || "network") + ")";
        else if (res.status !== 200 || !res.json || res.json.error) error = (res.json && res.json.error) || "CRM error " + res.status;
        else { data = res.json; if (res.crmUrl) crmUrl = res.crmUrl; }
        ver++;
      });
    } catch { loading = false; error = "The extension was reloaded: refresh this page"; ver++; }
  }

  const ZERO = { spend: 0, impressions: 0, clicks: 0, linkClicks: 0, leads: 0, emailsOnline: 0, emailsGym: 0, bookings: 0, applications: 0, calls: 0, enrollments: 0, revenue: 0, cash: 0, customers: 0, buyers: 0, frontRevenue: 0, bumpBuyers: 0, refunds: 0, c: { leads: [], calls: [], enrollments: [], cash: [], buyers: [] } };
  const NUM_KEYS = Object.keys(ZERO).filter(k => k !== "c");
  function sum(list) {
    const t = { ...ZERO, c: { leads: [], calls: [], enrollments: [], cash: [], buyers: [] } };
    for (const m of list) {
      for (const k of NUM_KEYS) t[k] += m[k] || 0;
      for (const l of Object.keys(t.c)) for (const id of m.c?.[l] || []) if (!t.c[l].includes(id)) t.c[l].push(id);
    }
    return t;
  }
  function totalsFor(level) {
    if (!data) return null;
    const sel = A.selection();
    if (!sel.campaigns.length && !sel.adsets.length) return data.totals;
    const pick = Object.entries(data[level] || {}).filter(([id]) => {
      if (level === "campaign") return !sel.campaigns.length || sel.campaigns.includes(id);
      if (level === "adset") return sel.adsets.length ? sel.adsets.includes(id) : sel.campaigns.includes(data.parents?.adset?.[id]);
      const p = data.parents?.ad?.[id];
      if (!p) return false;
      return sel.adsets.length ? sel.adsets.includes(p[0]) : sel.campaigns.includes(p[1]);
    }).map(([, m]) => m);
    return sum(pick);
  }

  // ── Drawing ──
  // Meta: the block lives inside the Name cell (Meta's table is absolutely
  // positioned, so nothing can be inserted between its columns). Google: the
  // rows are plain flex rows, so the block is its own column inserted right
  // after the Campaign/Ad group/Ad cell -- it never covers the ad previews or
  // the edit buttons.
  const GOOGLE_COL = PLATFORM === "google";
  function block(host, kind) {
    let b = GOOGLE_COL
      ? (host.nextElementSibling?.classList.contains("pra-block") ? host.nextElementSibling : null)
      : host.querySelector(":scope > .pra-block");
    if (b && !b.classList.contains("pra-" + kind)) { b.className = "pra-block pra-" + kind + (GOOGLE_COL ? " pra-gcol" : ""); b.dataset.key = ""; }
    if (!b) {
      if (!GOOGLE_COL && getComputedStyle(host).position === "static") host.style.position = "relative";
      b = document.createElement("div");
      b.className = "pra-block pra-" + kind + (GOOGLE_COL ? " pra-gcol" : "");
      b.addEventListener("click", onClick);
      b.addEventListener("dragstart", onDragStart);
      b.addEventListener("dragover", onDragOver);
      b.addEventListener("drop", onDrop);
      for (const ev of ["mousedown", "mouseup", "click", "dblclick", "pointerdown", "pointerup", "dragstart", "dragover", "dragenter", "drop", "keydown"]) b.addEventListener(ev, e => e.stopPropagation());
      if (GOOGLE_COL) host.after(b); else host.appendChild(b);
    }
    return b;
  }
  // Google rows that get no block (e.g. "Total: Account") still need an empty
  // column of the same width, or every column after it would shift left.
  function googleSpacers() {
    const t = A.table();
    if (!t) return;
    const nh = A.nameHeader(t);
    if (!nh) return;
    const f = CSS.escape(nh.getAttribute("essfield"));
    for (const cell of t.querySelectorAll(`ess-cell[essfield="${f}"]`)) {
      if (cell.nextElementSibling?.classList.contains("pra-block")) continue;
      const s = document.createElement("div");
      s.className = "pra-block pra-gcol pra-spacer";
      s.innerHTML = `<div class="pra-tools-sp"></div>` + activeCols().map(() => `<div class="pra-c" style="width:${COL_W}px"></div>`).join("");
      cell.after(s);
    }
    for (const s of t.querySelectorAll(".pra-spacer")) {
      const want = activeCols().length;
      if (s.childElementCount - 1 !== want) s.innerHTML = `<div class="pra-tools-sp"></div>` + activeCols().map(() => `<div class="pra-c" style="width:${COL_W}px"></div>`).join("");
    }
  }
  function valueCell(col, m, ref) {
    const v = m ? col.get(m) : null;
    const txt = m ? FMT(col.fmt, v) : "·";
    let cls = "pra-c";
    if (m && (col.k === "profit" || col.k === "roi" || col.k === "totalProfit") && v) cls += v > 0 ? " pra-pos" : " pra-neg";
    if (m && col.lowGood && v != null && Number.isFinite(v)) cls += v <= 0 ? " pra-pos" : " pra-neg";
    const drill = m && col.drill && v > 0 && ref;
    return `<div class="${cls}" style="width:${COL_W}px">${drill ? `<a class="pra-d" data-d="${col.drill}" data-ref="${esc(ref)}" data-l="${esc(col.label)}">${esc(txt)}</a>` : esc(txt)}</div>`;
  }
  const ICON_GEAR = '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M19.4 13a7.5 7.5 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.6 7.6 0 0 0-1.7-1L15 3h-4l-.4 2.9a7.6 7.6 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.5 7.5 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1a7.6 7.6 0 0 0 1.7 1L11 21h4l.4-2.9a7.6 7.6 0 0 0 1.7-1l2.5 1 2-3.5zM13 15.5A3.5 3.5 0 1 1 13 8.5a3.5 3.5 0 0 1 0 7z"/></svg>';
  const ICON_REFRESH = '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M17.7 6.3A8 8 0 1 0 20 12h-2a6 6 0 1 1-1.8-4.2L13 11h7V4z"/></svg>';

  function headerHtml() {
    const vname = currentView()?.name;
    const tools = `<div class="pra-tools"><button class="pra-btn" data-act="cfg" title="${esc(vname ? "View: " + vname + " (click to switch)" : "Column views")}">${ICON_GEAR}</button><button class="pra-btn" data-act="refresh" title="Refresh CRM numbers">${ICON_REFRESH}</button></div>`;
    if (error === "login") return tools + `<div class="pra-msg">Not logged in to the CRM. <a data-act="login">Log in</a>, then refresh.</div>`;
    if (error) return tools + `<div class="pra-msg pra-err" title="${esc(error)}">${esc(error)}</div>`;
    const sortHint = PLATFORM === "google" ? "click to sort, drag to reorder" : "drag to reorder";
    const cols = activeCols().map((c, i) => {
      const arrow = sortBy?.k === c.k ? (sortBy.dir > 0 ? " ▲" : " ▼") : "";
      return `<div class="pra-h${arrow ? " pra-sorted" : ""}" draggable="true" data-i="${i}" data-k="${c.k}" style="width:${COL_W}px" title="${esc(c.tip || c.label)} (${sortHint})">${esc(c.label)}${arrow}</div>`;
    }).join("");
    return tools + cols + (loading ? `<div class="pra-loading"></div>` : "");
  }
  function widthNeeded() { return activeCols().length * COL_W + 34; }

  function render() {

    const rows = A.rows();
    if (!rows.length) return;
    const now = findRangeTextThrottled();
    if (now && (!range || now.start !== range.start || now.end !== range.end)) range = now;
    ensureData(false); // no-op unless the range or attribution model changed
    const level = A.level(rows);
    const fresh = data && dataKey === `${PLATFORM}|${range?.start}|${range?.end}|${settings.model}`;
    // Every block's right edge sits 10px inside the Name column's right edge (the
    // 10px keeps Meta's column-resize handle grabbable), measured against the
    // header so rows, header and totals line up even when their cells differ.
    const head = A.header(rows[0].host);
    const headRight = head ? head.getBoundingClientRect().right : null;
    const align = (b, host) => {
      if (headRight == null || GOOGLE_COL) return;
      const want = Math.round(host.getBoundingClientRect().right - headRight + 10) + "px";
      if (b.style.right !== want) b.style.right = want;
    };
    for (const { host, id, type } of rows) {
      const b = block(host, "row");
      align(b, host);
      const key = `${id}|${ver}`;
      if (b.dataset.key === key) continue;
      b.dataset.key = key;
      const m = fresh && id ? (data[type]?.[id] || ZERO) : null;
      b.innerHTML = `<div class="pra-tools-sp"></div>` + activeCols().map(c => valueCell(c, m, `${type}:${id}`)).join("");
    }
    if (head) {
      const hb = block(head, "head");
      if (hb.dataset.key !== String(ver)) { hb.dataset.key = String(ver); hb.innerHTML = headerHtml(); }
      if (!GOOGLE_COL && !narrowWarned && rows[0].host.getBoundingClientRect().width < widthNeeded() + 190) { narrowWarned = true; toast("Drag the right edge of the Name column wider to make room for the CRM columns."); }
    }
    // Google: hold every remembered column width (not while the mouse is down, so a drag isn't fought).
    if (PLATFORM === "google" && downW == null) {
      const t = A.table();
      if (t) for (const [f, w] of Object.entries(colW)) {
        const want = w + "px";
        for (const el of t.querySelectorAll(`[essfield="${CSS.escape(f)}"]`)) if (el.style.width !== want) el.style.width = want;
      }
    }
    if (PLATFORM === "google") applySort(rows, level, fresh);
    if (GOOGLE_COL) googleSpacers();
    const foot = A.footer(rows[0].host);
    if (foot) {
      const fb = block(foot, "foot");
      align(fb, foot);
      const fkey = `${ver}|${location.search}`;
      if (fb.dataset.key !== fkey) {
        fb.dataset.key = fkey;
        const t = fresh ? totalsFor(level) : null;
        fb.innerHTML = `<div class="pra-tools-sp"></div>` + activeCols().map(c => valueCell(c, t, `total:${level}`)).join("");
      }
    }
  }
  // ── Sorting (Google only) ──
  // Google's rows are plain flex rows in one column container, so CSS `order`
  // re-sorts them on screen without touching Google's own code. Meta's table only
  // renders the rows in view and positions each one itself, so it can't be
  // re-sorted from outside. Clicking a CRM header: high-to-low, low-to-high, off.
  let sortBy = null; // { k, dir: -1 | 1 }
  let sortSig = "";
  function applySort(rows, level, fresh) {
    const t = A.table();
    if (!t) return;
    const all = [...t.querySelectorAll(".particle-table-row")];
    const sig = `${sortBy?.k}|${sortBy?.dir}|${ver}|${all.length}|${rows.map(r => r.id).join(",")}`;
    if (sig === sortSig) return;
    sortSig = sig;
    if (!sortBy || !fresh) { for (const r of all) r.style.order = ""; return; }
    const col = BY_KEY[sortBy.k];
    const val = (id) => { const m = id ? (data[level]?.[id] || ZERO) : null; const v = m ? col.get(m) : null; return v == null || !Number.isFinite(v) ? null : v; };
    const ranked = rows.map((r, i) => ({ row: r.host.closest(".particle-table-row"), v: val(r.id), i }))
      .sort((a, b) => (a.v == null) - (b.v == null) || (a.v == null ? a.i - b.i : (a.v - b.v) * sortBy.dir || a.i - b.i));
    ranked.forEach((x, n) => { if (x.row) x.row.style.order = String(n + 1); });
    for (const r of all) {
      if (r.classList.contains("particle-table-summary-row")) r.style.order = "100000";
      else if (!ranked.some(x => x.row === r)) r.style.order = "0"; // drafts row stays on top
    }
  }
  function toggleSort(k) {
    if (PLATFORM !== "google") { toast("Meta's table can't be re-sorted by outside columns. Use the gear to pick columns; sorting works in Google Ads."); return; }
    sortBy = sortBy?.k !== k ? { k, dir: -1 } : sortBy.dir === -1 ? { k, dir: 1 } : null;
    ver++;
  }

  let lastRangeAt = 0, lastRange = null;
  function findRangeTextThrottled() {
    if (Date.now() - lastRangeAt < 1500) return lastRange;
    lastRangeAt = Date.now();
    lastRange = findRangeText() || lastRange;
    return lastRange;
  }

  // ── Clicks ──
  function onClick(e) {
    const sh = e.target.closest(".pra-h[data-k]");
    if (sh) { e.preventDefault(); return toggleSort(sh.dataset.k); }
    const a = e.target.closest("[data-act], .pra-d");
    if (!a) return;
    e.preventDefault();
    if (a.dataset.act === "cfg") return openConfig();
    if (a.dataset.act === "refresh") { range = findRangeText() || range; loadSettings(); return ensureData(true); }
    if (a.dataset.act === "login") return window.open(crmUrl + "/login.html", "_blank");
    if (a.classList.contains("pra-d")) return openDrill(a, e);
  }
  function peopleFor(ref, list) {
    const [type, id] = ref.split(":");
    const m = type === "total" ? totalsFor(id) : data?.[type]?.[id];
    return (m?.c?.[list] || []).map(cid => ({ id: cid, ...(data.people?.[cid] || { n: cid }) }));
  }
  const LIST_TITLE = { leads: "Lead details", calls: "Call details (bookings + applications)", enrollments: "Enrollment details", cash: "Sale details (cash collected)", buyers: "Protocol buyers" };
  function openDrill(a, e) {
    closePop();
    const people = peopleFor(a.dataset.ref, a.dataset.d);
    const pop = document.createElement("div");
    pop.className = "pra-pop";
    pop.innerHTML = `<div class="pra-pop-h">${esc(LIST_TITLE[a.dataset.d] || a.dataset.l)} <span>${people.length}</span><button class="pra-x" data-act="close">×</button></div>
      <div class="pra-pop-b">${people.map(p => `<a href="${esc(crmUrl)}/contact-detail.html?id=${encodeURIComponent(p.id)}" target="_blank" rel="noopener"><b>${esc(p.n)}</b><span>${esc(p.e || "")}${p.p ? " · " + esc(p.p) : ""}</span></a>`).join("") || "<div class='pra-empty'>No contacts</div>"}</div>
      <div class="pra-pop-f">${data?.model === "last" ? "Last click" : "First click"} · ${esc(data?.start)} to ${esc(data?.end)}</div>`;
    document.body.appendChild(pop);
    const r = a.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(window.innerWidth - 340, r.left - 150)) + "px";
    pop.style.top = Math.min(window.innerHeight - 340, r.bottom + 6) + "px";
    pop.addEventListener("click", ev => { if (ev.target.closest("[data-act=close]")) closePop(); ev.stopPropagation(); });
    setTimeout(() => document.addEventListener("click", closePop, { once: true }), 0);
  }
  function closePop() { document.querySelectorAll(".pra-pop").forEach(p => p.remove()); }
  document.addEventListener("keydown", e => { if (e.key === "Escape") { closePop(); closeConfig(); } });

  // ── Reorder by dragging header labels ──
  let dragFrom = null;
  function onDragStart(e) { const h = e.target.closest(".pra-h"); if (!h) return; dragFrom = Number(h.dataset.i); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", "pra"); }
  function onDragOver(e) { if (dragFrom != null && e.target.closest(".pra-h")) e.preventDefault(); }
  function onDrop(e) {
    const h = e.target.closest(".pra-h");
    if (!h || dragFrom == null) return;
    e.preventDefault();
    const to = Number(h.dataset.i), cols = activeCols().map(c => c.k);
    const [moved] = cols.splice(dragFrom, 1);
    cols.splice(to, 0, moved);
    dragFrom = null;
    saveViewCols(cols);
  }

  // ── Configure columns ──
  function closeConfig() { document.querySelectorAll(".pra-modal").forEach(m => m.remove()); }
  function openConfig() {
    closeConfig();
    if (!crmSettings) { toast("Column views haven't loaded from the CRM yet. Check you're logged in, then press refresh."); loadSettings(); return; }
    const auto = autoView();
    const m = document.createElement("div");
    m.className = "pra-modal";
    const label = (k) => BY_KEY[k]?.label || k;
    m.innerHTML = `<div class="pra-card">
      <div class="pra-card-h">CRM column view</div>
      <div class="pra-sub">Which columns to show here</div>
      <div class="pra-list">
        <label class="pra-view"><input type="radio" name="pra-view" value="auto" ${viewPick === "auto" ? "checked" : ""}><span class="pra-lbl">Auto, by campaign</span><span class="pra-tip">Now showing: ${esc(auto?.name || "")}</span></label>
        ${crmSettings.views.map(v => `<label class="pra-view"><input type="radio" name="pra-view" value="${esc(v.id)}" ${viewPick === v.id ? "checked" : ""}><span class="pra-lbl">${esc(v.name)}</span><span class="pra-tip">${esc(v.cols.map(label).join(" · "))}</span></label>`).join("")}
      </div>
      <div class="pra-card-f"><button class="pra-b2" data-act="edit">Edit columns in the CRM</button><span></span><button class="pra-b2" data-act="cancel">Close</button></div>
    </div>`;
    m.addEventListener("change", e => {
      if (e.target.name !== "pra-view") return;
      viewPick = e.target.value;
      try { chrome.storage.local.set({ praView: viewPick }); } catch { /* ignore */ }
      narrowWarned = false; ver++;
      closeConfig();
    });
    m.addEventListener("click", e => {
      if (e.target === m) return closeConfig();
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "cancel") closeConfig();
      if (act === "edit") { window.open(crmUrl + "/reporting.html#columns", "_blank"); closeConfig(); }
    });
    for (const ev of ["mousedown", "click", "keydown", "pointerdown"]) m.addEventListener(ev, e => e.stopPropagation());
    document.body.appendChild(m);
  }

  function toast(msg) {
    const t = document.createElement("div");
    t.className = "pra-toast";
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 7000);
  }

  setInterval(() => { try { render(); } catch (e) { console.warn("[PRA Ads Columns]", e); } }, 400);
})();

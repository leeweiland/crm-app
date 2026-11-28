// Schedule / reschedule a consult on a staff member's own Google Calendar
// (Lee, 2026-11-27). One shared popup: the Logs tab's Schedule + Reschedule
// buttons and the chat panel's green calendar button all open this.
//
//   SchedulePopup.open({ contactId, kind: 'online'|'gym', resched?, usage?, onDone? })
//     resched: { bookingId, eventTypeId, startAt, endAt, hostUserId }
//     usage:   { [eventTypeName]: count } -- most-used calendar first
//
// Day / week / month of the chosen person's calendar; tap an open time ->
// confirm -> a real booking (POST /api/scheduling/admin/bookings, or
// .../:id/reschedule), with confirmation, reminders and flows exactly like a
// public booking. Never leaves the page.
(function () {
  if (window.SchedulePopup) return;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toast = (m, err) => window.showToast?.(m, err);

  const CSS = `
  .mobile-select-menu { z-index: 2100 !important; }
  .sp-overlay { position: fixed; inset: 0; z-index: 1000; background: rgba(0,0,0,.6); display: none; align-items: center; justify-content: center; }
  .sp-overlay.show { display: flex; }
  .sp-sheet { width: calc(100vw - 100px); height: calc(100vh - 100px); height: calc(100dvh - 100px); background: var(--pra-panel); border: 1px solid var(--pra-border); border-radius: 14px; box-shadow: 0 20px 60px rgba(0,0,0,.6); display: flex; flex-direction: column; overflow: hidden; position: relative; color: var(--pra-white); font-family: var(--font-primary); }
  .sp-close { width: 34px; height: 34px; flex: none; border-radius: 50%; border: 1px solid var(--pra-border); background: var(--pra-panel-2); color: var(--pra-white); font-size: 1.1rem; cursor: pointer; }
  .sp-close:hover { border-color: var(--pra-blue); }
  .sp-bar { display: flex; align-items: center; gap: 10px; padding: 12px 14px 6px; }
  .sp-title { flex: 1; min-width: 0; font-weight: 700; font-size: 1.05rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sp-sub { display: block; font-size: .72rem; color: var(--pra-dim); font-weight: 500; }
  .sp-overlay .cal-bar { display: flex; align-items: center; gap: 8px; padding: 6px 14px 10px; border-bottom: 1px solid var(--pra-border); flex-wrap: wrap; }
  .sp-overlay .cal-bar select { width: auto; max-width: 230px; font-size: .78rem; padding: 6px 8px; }
  .sp-overlay .cal-nav { display: flex; gap: 4px; }
  .sp-overlay .cal-btn { background: var(--pra-panel-2); border: 1px solid var(--pra-border); color: var(--pra-white); border-radius: 8px; padding: 5px 10px; font: 700 .8rem var(--font-primary); cursor: pointer; min-width: 32px; }
  .sp-overlay .cal-btn:hover { border-color: var(--pra-blue); }
  .sp-overlay .cal-label { font-weight: 700; font-size: .95rem; flex: 1; min-width: 140px; }
  .sp-overlay .cal-views { display: flex; background: var(--pra-panel-2); border: 1px solid var(--pra-border); border-radius: 9px; padding: 2px; }
  .sp-overlay .cal-view { background: none; border: 0; color: var(--pra-dim); font: 700 .78rem var(--font-primary); padding: 5px 12px; border-radius: 7px; cursor: pointer; }
  .sp-overlay .cal-view.on { background: var(--pra-blue); color: #fff; }
  .sp-overlay .cal-body { flex: 1; min-height: 0; overflow: auto; position: relative; touch-action: pan-y; }
  .sp-overlay .cal-grid { display: grid; position: relative; }
  .sp-overlay .cal-head { position: sticky; top: 0; z-index: 4; background: var(--pra-panel); display: grid; border-bottom: 1px solid var(--pra-border); }
  .sp-overlay .cal-dayhead { text-align: center; padding: 8px 4px 6px; font-size: .7rem; color: var(--pra-dim); text-transform: uppercase; letter-spacing: .06em; font-weight: 700; }
  .sp-overlay .cal-dayhead b { display: block; margin: 3px auto 0; width: 32px; height: 32px; line-height: 32px; border-radius: 50%; font-size: 1rem; color: var(--pra-white); letter-spacing: 0; }
  .sp-overlay .cal-dayhead.today b { background: var(--pra-blue); color: #fff; }
  .sp-overlay .cal-allday { font-size: .66rem; background: rgba(0,155,255,.18); color: #cfe9ff; border-radius: 5px; padding: 2px 5px; margin: 3px 4px 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-transform: none; letter-spacing: 0; }
  .sp-overlay .cal-time { height: 96px; font-size: .66rem; color: var(--pra-dim); text-align: right; padding-right: 8px; transform: translateY(-7px); }
  .sp-overlay .cal-col { position: relative; border-left: 1px solid var(--pra-border); }
  .sp-overlay .cal-slot { height: 48px; border-bottom: 1px solid rgba(255,255,255,.035); cursor: pointer; }
  .sp-overlay .cal-slot:nth-child(2n) { border-bottom-color: rgba(255,255,255,.08); }
  .sp-overlay .cal-slot:hover { background: rgba(0,155,255,.14); }
  .sp-overlay .cal-slot.past { background: rgba(255,255,255,.025); cursor: default; }
  .sp-overlay .cal-ev { position: absolute; left: 3px; right: 3px; background: rgba(0,155,255,.22); border-left: 3px solid #009bff; border-radius: 6px; padding: 4px 7px; font-size: .76rem; line-height: 1.25; overflow: hidden; color: #e8f4ff; pointer-events: none; }
  .sp-overlay .cal-ev b { display: block; font-size: .64rem; color: #9fd3ff; font-weight: 700; }
  .sp-overlay .cal-ev.pick { background: rgba(57,255,20,.2); border-left-color: #39ff14; color: #fff; box-shadow: 0 0 10px rgba(57,255,20,.35); z-index: 3; }
  .sp-overlay .cal-ev.pick b { color: #b6ff9c; }
  .sp-overlay .cal-now { position: absolute; left: 0; right: 0; height: 2px; background: #ff4d3d; z-index: 2; pointer-events: none; }
  .sp-overlay .cal-month { display: grid; grid-template-columns: repeat(7, 1fr); }
  .sp-overlay .cal-mhead { text-align: center; padding: 8px 0; font-size: .7rem; color: var(--pra-dim); text-transform: uppercase; letter-spacing: .06em; font-weight: 700; border-bottom: 1px solid var(--pra-border); position: sticky; top: 0; background: var(--pra-panel); z-index: 2; }
  .sp-overlay .cal-mday { min-height: 96px; border-right: 1px solid var(--pra-border); border-bottom: 1px solid var(--pra-border); padding: 4px; cursor: pointer; overflow: hidden; }
  .sp-overlay .cal-mday:hover { background: rgba(0,155,255,.08); }
  .sp-overlay .cal-mday.other { opacity: .4; }
  .sp-overlay .cal-mnum { display: inline-block; width: 26px; height: 26px; line-height: 26px; text-align: center; border-radius: 50%; font-size: .8rem; font-weight: 700; }
  .sp-overlay .cal-mday.today .cal-mnum { background: var(--pra-blue); color: #fff; }
  .sp-overlay .cal-mev { font-size: .66rem; background: rgba(0,155,255,.18); border-radius: 4px; padding: 1px 5px; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sp-overlay .cal-mmore { font-size: .64rem; color: var(--pra-dim); margin-top: 2px; }
  .sp-overlay .cal-confirm { display: none; align-items: center; gap: 10px; padding: 10px 14px; border-top: 1px solid var(--pra-border); background: var(--pra-panel-2); }
  .sp-overlay .cal-confirm.show { display: flex; }
  .sp-overlay .cal-confirm span { flex: 1; min-width: 0; font-size: .86rem; }
  .sp-overlay .cal-confirm span b { color: #39ff14; }
  @media (max-width: 900px) {
    .sp-sheet { width: calc(100vw - 40px); height: calc(100vh - 40px); height: calc(100dvh - 40px); }
  }
  @media (max-width: 700px) {
    .sp-bar { padding: 10px 10px 4px; gap: 8px; }
    .sp-title { font-size: .95rem; }
    .sp-close { width: 28px; height: 28px; font-size: .95rem; }
    .sp-overlay .cal-bar { gap: 6px; padding: 6px 10px 8px; }
    .sp-overlay .cal-bar select { max-width: 32%; font-size: .72rem; padding: 5px 6px; }
    .sp-overlay .cal-label { order: 9; flex-basis: 100%; font-size: .85rem; }
    .sp-overlay .cal-mday { min-height: 64px; }
    .sp-overlay .cal-mev { display: none; }
  }
  /* Page mode (calendar.html): the same calendar, not a popup, with a lead
     search in the top bar. */
  .sp-overlay.sp-page { position: relative; inset: auto; z-index: auto; background: none; display: flex; height: 100%; }
  .sp-overlay.sp-page .sp-sheet { width: 100%; height: 100%; box-shadow: none; }
  .sp-page .sp-close { display: none; }
  .sp-search { position: relative; flex: 1; min-width: 0; max-width: 460px; display: none; }
  .sp-page .sp-search { display: block; }
  .sp-page .sp-title { font-size: .8rem; color: var(--pra-dim); font-weight: 500; }
  .sp-search input { width: 100%; padding: 8px 34px 8px 12px; font-size: .86rem; }
  .sp-search .sp-clear { position: absolute; right: 6px; top: 50%; transform: translateY(-50%); width: 24px; height: 24px; border-radius: 50%; border: 0; background: var(--pra-panel-2); color: var(--pra-white); cursor: pointer; display: none; }
  .sp-search.picked .sp-clear { display: block; }
  .sp-search.picked input { border-color: #39ff14; box-shadow: 0 0 8px rgba(57,255,20,.35); font-weight: 700; }
  .sp-results { position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 20; background: var(--pra-panel); border: 1px solid var(--pra-border); border-radius: 10px; box-shadow: 0 14px 40px rgba(0,0,0,.6); max-height: 360px; overflow: auto; display: none; }
  .sp-results.show { display: block; }
  .sp-res { padding: 8px 12px; cursor: pointer; border-bottom: 1px solid var(--pra-border); font-size: .84rem; }
  .sp-res:last-child { border-bottom: 0; }
  .sp-res:hover, .sp-res.on { background: rgba(0,155,255,.14); }
  .sp-res b { font-weight: 700; }
  .sp-res .sp-res-tag { font-size: .62rem; font-weight: 700; padding: 1px 6px; border-radius: 6px; margin-left: 6px; border: 1px solid var(--pra-border); color: var(--pra-dim); text-transform: uppercase; }
  .sp-res .sp-res-sub { display: block; font-size: .72rem; color: var(--pra-dim); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sp-res-empty { padding: 12px; font-size: .8rem; color: var(--pra-dim); }
  @media (max-width: 700px) {
    .sp-page .sp-bar { flex-wrap: wrap; }
    .sp-page .sp-title { flex-basis: 100%; order: 2; }
    .sp-search { max-width: none; }
  }`;

  const HTML = `
  <div class="sp-sheet">
    <div class="sp-bar">
      <div class="sp-search" id="spSearchWrap">
        <input class="pra-input" id="spSearch" placeholder="Search who you're booking: name, email or phone…" autocomplete="off"/>
        <button type="button" class="sp-clear" id="spClear" title="Clear">&times;</button>
        <div class="sp-results" id="spResults"></div>
      </div>
      <div class="sp-title"><span id="spTitle">Schedule</span><span class="sp-sub" id="spSub"></span></div>
      <button type="button" class="sp-close" id="spClose" title="Close">&times;</button>
    </div>
    <div class="cal-bar">
      <select class="pra-select" id="spWho" title="Whose calendar"></select>
      <select class="pra-select" id="spCal" title="Which booking calendar"></select>
      <select class="pra-select" id="spDur">
        <option value="15">15 min</option><option value="30">30 min</option><option value="45">45 min</option><option value="60">60 min</option><option value="90">90 min</option>
      </select>
      <div class="cal-nav">
        <button type="button" class="cal-btn" id="spPrev" title="Back">&#8249;</button>
        <button type="button" class="cal-btn" id="spToday">Today</button>
        <button type="button" class="cal-btn" id="spNext" title="Forward">&#8250;</button>
      </div>
      <span class="cal-label" id="spLabel"></span>
      <div class="cal-views">
        <button type="button" class="cal-view" data-view="day">Day</button><button type="button" class="cal-view" data-view="week">Week</button><button type="button" class="cal-view" data-view="month">Month</button>
      </div>
    </div>
    <div class="cal-body" id="spBody"></div>
    <div class="cal-confirm" id="spConfirm">
      <span id="spConfirmText"></span>
      <button type="button" class="pra-btn pra-btn-ghost pra-btn-sm" id="spConfirmCancel">Cancel</button>
      <button type="button" class="pra-btn pra-btn-sm" id="spConfirmBook">Book</button>
    </div>
  </div>`;

  let root = null;
  const $ = (id) => document.getElementById(id);
  const HOUR_FROM = 6, HOUR_TO = 22, SLOT_MIN = 30, SLOT_PX = 48;
  const s = { who: '', contact: null, kind: 'online', cals: [], view: 'week', anchor: new Date(), events: [], pick: null, calendarId: '', loadSeq: 0, resched: null, onDone: null, page: false };
  const dayStart = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
  const addD = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  const fmtT = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const contactName = () => `${s.contact?.first || ''} ${s.contact?.last || ''}`.trim();

  let eventTypesCache = null;
  async function consultCalendars(kind, usage) {
    if (!eventTypesCache) {
      const d = await fetch('/api/scheduling/admin/event-types').then(r => r.json()).catch(() => ({}));
      eventTypesCache = (d.eventTypes || []).filter(e => e.active);
    }
    const isGym = (e) => /gym/i.test(`${e.name || ''} ${e.slug || ''}`);
    const list = eventTypesCache.filter(e => kind === 'gym' ? isGym(e) : !isGym(e));
    const u = usage || {};
    return list.sort((a, b) => (u[b.name] || 0) - (u[a.name] || 0));
  }
  function visibleRange() {
    const a = dayStart(s.anchor);
    if (s.view === 'day') return [a, addD(a, 1)];
    if (s.view === 'week') { const s0 = addD(a, -a.getDay()); return [s0, addD(s0, 7)]; }
    const first = new Date(a.getFullYear(), a.getMonth(), 1);
    const s0 = addD(first, -first.getDay());
    return [s0, addD(s0, 42)];
  }

  function build(host) {
    if (root) return;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    root = document.createElement('div');
    root.className = 'pra-root sp-overlay' + (host ? ' sp-page show' : ''); root.id = 'spOverlay';
    root.innerHTML = HTML;
    (host || document.body).appendChild(root);
    root.addEventListener('mousedown', (e) => { if (e.target === root && !s.page) close(); });
    if (host) wireSearch();
    $('spClose').onclick = () => close();
    $('spBody').addEventListener('click', (e) => {
      const md = e.target.closest('[data-mday]');
      if (md) { s.anchor = new Date(md.dataset.mday); s.view = 'day'; loadCal(true); return; }
      const sl = e.target.closest('[data-slot]');
      if (!sl) return;
      if (sl.classList.contains('past')) { toast('That time has already passed', true); return; }
      if (!s.contact) { toast("Search for who you're booking first", true); $('spSearch').focus(); return; }
      s.pick = new Date(sl.dataset.slot);
      renderCal(false); showConfirm();
    });
    let swipe0 = null;
    $('spBody').addEventListener('touchstart', (e) => { const t = e.touches[0]; swipe0 = { x: t.clientX, y: t.clientY }; }, { passive: true });
    $('spBody').addEventListener('touchend', (e) => {
      if (!swipe0) return;
      const t = e.changedTouches[0], dx = t.clientX - swipe0.x, dy = t.clientY - swipe0.y;
      swipe0 = null;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      step(dx < 0 ? 1 : -1);
    }, { passive: true });
    root.querySelectorAll('.cal-view').forEach(b => b.onclick = () => { s.view = b.dataset.view; loadCal(true); });
    $('spPrev').onclick = () => step(-1);
    $('spNext').onclick = () => step(1);
    $('spToday').onclick = () => { s.anchor = new Date(); loadCal(true); };
    $('spDur').onchange = () => { renderCal(false); showConfirm(); };
    $('spConfirmCancel').onclick = () => { s.pick = null; renderCal(false); showConfirm(); };
    $('spConfirmBook').onclick = book;
  }
  function step(n) {
    s.anchor = s.view === 'month' ? new Date(s.anchor.getFullYear(), s.anchor.getMonth() + n, 1) : addD(s.anchor, (s.view === 'day' ? 1 : 7) * n);
    loadCal(false);
  }

  async function open(opts) {
    build();
    const { contactId, kind = 'online', resched = null, usage = null, onDone = null } = opts || {};
    if (!contactId) return toast('Match this conversation to a contact first', true);
    s.resched = resched; s.onDone = onDone;
    if (resched?.hostUserId) s.who = resched.hostUserId;
    const r = await fetch('/api/contacts/' + encodeURIComponent(contactId)).catch(() => null);
    if (!r || !r.ok) return toast('Could not open this contact', true);
    s.contact = (await r.json()).contact;
    s.kind = kind;
    s.cals = await consultCalendars(kind, usage);
    if (!s.cals.length) return toast(`No active ${kind === 'gym' ? 'gym' : 'online'} calendar found`, true);
    $('spTitle').textContent = `${resched ? 'Reschedule' : kind === 'gym' ? 'Gym consult' : 'Online call'} · ${contactName() || s.contact.email || ''}`;
    const sel = $('spCal');
    sel.innerHTML = s.cals.map(e => `<option value="${esc(e.id)}">${esc(e.name || e.slug)}</option>`).join('');
    sel.onchange = () => { setDurFromCal(); renderCal(false); showConfirm(); };
    await setupWho();
    if (resched && [...sel.options].some(o => o.value === resched.eventTypeId)) sel.value = resched.eventTypeId;
    setDurFromCal();
    sel.disabled = !!resched;
    if (resched) {
      const mins = resched.endAt ? Math.round((Date.parse(resched.endAt) - Date.parse(resched.startAt)) / 60000) : 0;
      const dur = $('spDur');
      if (mins > 0) { if (![...dur.options].some(o => o.value === String(mins))) dur.insertAdjacentHTML('beforeend', `<option value="${mins}">${mins} min</option>`); dur.value = String(mins); }
    }
    $('spConfirmBook').textContent = resched ? 'Reschedule' : 'Book';
    s.view = window.innerWidth < 700 ? 'day' : 'week';
    s.anchor = resched && Date.parse(resched.startAt) > Date.now() ? new Date(resched.startAt) : new Date();
    s.pick = null; showConfirm();
    root.classList.add('show');
    document.body.style.overflow = 'hidden';
    loadCal(true);
  }
  async function setupWho() {
    await window.crmNavReady;
    const me = window.crmMe || {};
    const team = (window.crmTeamUsers || []).filter(u => u.id !== me.id);
    const whoSel = $('spWho');
    whoSel.innerHTML = `<option value="${esc(me.id || '')}">My calendar</option>` + team.map(u => `<option value="${esc(u.id)}">${esc(`${u.first || ''} ${u.last || ''}`.trim())}'s calendar</option>`).join('');
    if (s.who && [...whoSel.options].some(o => o.value === s.who)) whoSel.value = s.who; else s.who = whoSel.value;
    whoSel.onchange = () => { s.who = whoSel.value; s.pick = null; showConfirm(); loadCal(false); };
  }

  // ── Page mode (calendar.html, Lee 2026-11-28) ─────────────────────────
  // The calendar is always showing; search a lead in the top bar, then tap
  // a time. Every active booking calendar is listed; the lead's program
  // (gym / online) picks the default.
  const isGymCal = (e) => /gym/i.test(`${e.name || ''} ${e.slug || ''}`);
  async function mountPage(host) {
    if (root) return;
    s.page = true;
    build(host);
    $('spTitle').textContent = '';
    if (!eventTypesCache) await consultCalendars('online');
    s.cals = [...eventTypesCache].sort((a, b) => isGymCal(a) - isGymCal(b));
    const sel = $('spCal');
    sel.innerHTML = s.cals.map(e => `<option value="${esc(e.id)}">${esc(e.name || e.slug)}</option>`).join('');
    sel.onchange = () => { setDurFromCal(); renderCal(false); showConfirm(); };
    setDurFromCal();
    await setupWho();
    s.view = window.innerWidth < 700 ? 'day' : 'week';
    s.anchor = new Date();
    loadCal(true);
  }
  let searchTimer = null, searchSeq = 0, results = [], resIdx = -1;
  function wireSearch() {
    const inp = $('spSearch'), box = $('spResults');
    inp.addEventListener('input', () => {
      if (s.contact) setContact(null, true);
      clearTimeout(searchTimer);
      searchTimer = setTimeout(runSearch, 220);
    });
    inp.addEventListener('focus', () => { if (!s.contact && inp.value.trim()) runSearch(); });
    inp.addEventListener('keydown', (e) => {
      if (!box.classList.contains('show')) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); resIdx = Math.max(0, Math.min(results.length - 1, resIdx + (e.key === 'ArrowDown' ? 1 : -1))); paintResults(); }
      else if (e.key === 'Enter' && results[resIdx]) { e.preventDefault(); pickResult(results[resIdx]); }
      else if (e.key === 'Escape') box.classList.remove('show');
    });
    box.addEventListener('mousedown', (e) => { const el = e.target.closest('[data-res]'); if (el) { e.preventDefault(); pickResult(results[+el.dataset.res]); } });
    document.addEventListener('mousedown', (e) => { if (!e.target.closest('#spSearchWrap')) box.classList.remove('show'); });
    $('spClear').onclick = () => { setContact(null); inp.focus(); };
  }
  async function runSearch() {
    const q = $('spSearch').value.trim(), box = $('spResults');
    if (!q) { box.classList.remove('show'); return; }
    const seq = ++searchSeq;
    box.innerHTML = '<div class="sp-res-empty">Searching…</div>'; box.classList.add('show');
    try {
      const d = await (await fetch('/api/inbox/conversations?' + new URLSearchParams({ filter: 'everyContact', search: q, limit: 12, offset: 0 }))).json();
      if (seq !== searchSeq) return;
      const seen = new Set();
      results = (d.conversations || []).filter(c => c.contactId && !seen.has(c.contactId) && seen.add(c.contactId));
      resIdx = results.length ? 0 : -1;
      paintResults();
    } catch { if (seq === searchSeq) box.innerHTML = '<div class="sp-res-empty">Could not search.</div>'; }
  }
  function paintResults() {
    const box = $('spResults');
    if (!results.length) { box.innerHTML = '<div class="sp-res-empty">No matches.</div>'; return; }
    box.innerHTML = results.map((c, i) => {
      const ct = c.contact || {};
      const name = `${ct.first || ''} ${ct.last || ''}`.trim() || c.displayName || '(no name)';
      return `<div class="sp-res${i === resIdx ? ' on' : ''}" data-res="${i}"><b>${esc(name)}</b>${ct.programType ? `<span class="sp-res-tag">${esc(ct.programType)}</span>` : ''}${ct.status ? `<span class="sp-res-tag">${esc(ct.status)}</span>` : ''}<span class="sp-res-sub">${esc([ct.email, ct.phone].filter(Boolean).join(' · ') || 'No email or phone')}</span></div>`;
    }).join('');
    box.querySelector('.sp-res.on')?.scrollIntoView({ block: 'nearest' });
  }
  async function pickResult(c) {
    $('spResults').classList.remove('show');
    const r = await fetch('/api/contacts/' + encodeURIComponent(c.contactId)).catch(() => null);
    if (!r || !r.ok) return toast('Could not open this contact', true);
    setContact((await r.json()).contact);
  }
  function setContact(ct, keepText) {
    s.contact = ct || null;
    const wrap = $('spSearchWrap'), inp = $('spSearch');
    wrap.classList.toggle('picked', !!ct);
    if (ct) {
      inp.value = contactName() || ct.email || ct.phone || '';
      inp.blur();
      const want = /gym/i.test(ct.programType || '');
      const et = s.cals.find(e => isGymCal(e) === want);
      if (et) { $('spCal').value = et.id; setDurFromCal(); }
      $('spTitle').textContent = [ct.email, ct.phone].filter(Boolean).join(' · ');
      toast(`Tap an open time for ${contactName() || 'them'}`);
    } else {
      if (!keepText) inp.value = '';
      $('spTitle').textContent = '';
    }
    s.pick = null; showConfirm(); renderCal(false);
  }

  function setDurFromCal() {
    const et = s.cals.find(e => e.id === $('spCal').value);
    const dur = $('spDur');
    const m = String(et?.durationMinutes || 30);
    if (![...dur.options].some(o => o.value === m)) dur.insertAdjacentHTML('beforeend', `<option value="${m}">${m} min</option>`);
    dur.value = m;
  }
  async function loadCal(scrollToMorning) {
    const [a, b] = visibleRange();
    const seq = ++s.loadSeq;
    renderCal(scrollToMorning);
    try {
      const res = await fetch(`/api/scheduling/admin/my-calendar?start=${encodeURIComponent(a.toISOString())}&end=${encodeURIComponent(b.toISOString())}${s.who ? `&userId=${encodeURIComponent(s.who)}` : ''}`);
      const d = await res.json();
      if (seq !== s.loadSeq) return;
      if (!res.ok) throw new Error(d.error || 'Could not load the calendar');
      s.events = (d.events || []).map(e => ({ ...e, s: new Date(e.start), e: new Date(e.end) }));
      s.calendarId = d.calendarId || '';
      const whoName = $('spWho').selectedOptions[0]?.textContent || 'Calendar';
      $('spSub').textContent = `${whoName}: ${s.calendarId}${d.mode === 'busy' ? ' (busy times only)' : ''}`;
    } catch (e) {
      if (seq !== s.loadSeq) return;
      s.events = [];
      $('spSub').textContent = e.message;
    }
    renderCal(false);
  }
  function renderCal(scrollToMorning) {
    root.querySelectorAll('.cal-view').forEach(b => b.classList.toggle('on', b.dataset.view === s.view));
    const [a, b] = visibleRange();
    const lbl = $('spLabel');
    if (s.view === 'month') lbl.textContent = s.anchor.toLocaleDateString([], { month: 'long', year: 'numeric' });
    else if (s.view === 'day') lbl.textContent = a.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
    else lbl.textContent = `${a.toLocaleDateString([], { month: 'short', day: 'numeric' })} – ${addD(b, -1).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`;
    const body = $('spBody');
    const today = new Date();
    if (s.view === 'month') {
      let html = '<div class="cal-month">' + ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => `<div class="cal-mhead">${d}</div>`).join('');
      for (let i = 0; i < 42; i++) {
        const day = addD(a, i);
        const evs = s.events.filter(e => e.s < addD(day, 1) && e.e > day);
        html += `<div class="cal-mday${day.getMonth() !== s.anchor.getMonth() ? ' other' : ''}${sameDay(day, today) ? ' today' : ''}" data-mday="${day.toISOString()}">
          <span class="cal-mnum">${day.getDate()}</span>
          ${evs.slice(0, 3).map(e => `<div class="cal-mev">${e.allDay ? '' : fmtT(e.s) + ' '}${esc(e.title)}</div>`).join('')}
          ${evs.length > 3 ? `<div class="cal-mmore">+${evs.length - 3} more</div>` : ''}
        </div>`;
      }
      body.innerHTML = html + '</div>';
      return;
    }
    const days = s.view === 'day' ? [a] : Array.from({ length: 7 }, (_, i) => addD(a, i));
    const cols = `56px repeat(${days.length}, minmax(0, 1fr))`;
    const slotsPerDay = (HOUR_TO - HOUR_FROM) * 60 / SLOT_MIN;
    const head = `<div class="cal-head" style="grid-template-columns:${cols}"><div></div>` + days.map(d => {
      const all = s.events.filter(e => e.allDay && e.s < addD(d, 1) && e.e > d);
      return `<div class="cal-dayhead${sameDay(d, today) ? ' today' : ''}">${d.toLocaleDateString([], { weekday: 'short' })}<b>${d.getDate()}</b>${all.map(e => `<div class="cal-allday">${esc(e.title)}</div>`).join('')}</div>`;
    }).join('') + '</div>';
    let grid = `<div class="cal-grid" style="grid-template-columns:${cols}"><div>`;
    for (let h = HOUR_FROM; h < HOUR_TO; h++) grid += `<div class="cal-time">${h === HOUR_FROM ? '' : new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' })}</div>`;
    grid += '</div>';
    const pxPerMin = SLOT_PX / SLOT_MIN;
    for (const d of days) {
      grid += '<div class="cal-col">';
      for (let i = 0; i < slotsPerDay; i++) {
        const t = new Date(d); t.setHours(HOUR_FROM, i * SLOT_MIN, 0, 0);
        grid += `<div class="cal-slot${t < today ? ' past' : ''}" data-slot="${t.toISOString()}"></div>`;
      }
      const dayFrom = new Date(d); dayFrom.setHours(HOUR_FROM, 0, 0, 0);
      const dayTo = new Date(d); dayTo.setHours(HOUR_TO, 0, 0, 0);
      for (const e of s.events.filter(e => !e.allDay && e.s < dayTo && e.e > dayFrom)) {
        const s0 = e.s < dayFrom ? dayFrom : e.s, e0 = e.e > dayTo ? dayTo : e.e;
        const top = (s0 - dayFrom) / 60000 * pxPerMin, h = Math.max(18, (e0 - s0) / 60000 * pxPerMin - 2);
        grid += `<div class="cal-ev" style="top:${top}px;height:${h}px"><b>${fmtT(e.s)} – ${fmtT(e.e)}</b>${esc(e.title)}</div>`;
      }
      if (s.pick && sameDay(s.pick, d)) {
        const mins = +$('spDur').value;
        const top = (s.pick - dayFrom) / 60000 * pxPerMin, h = mins * pxPerMin - 2;
        grid += `<div class="cal-ev pick" style="top:${top}px;height:${h}px"><b>${fmtT(s.pick)} – ${fmtT(new Date(+s.pick + mins * 60000))}</b>${esc(contactName())}</div>`;
      }
      if (sameDay(d, today) && today > dayFrom && today < dayTo) grid += `<div class="cal-now" style="top:${(today - dayFrom) / 60000 * pxPerMin}px"></div>`;
      grid += '</div>';
    }
    body.innerHTML = head + grid + '</div>';
    if (scrollToMorning) body.scrollTop = (8 - HOUR_FROM) * 2 * SLOT_PX;
  }
  function showConfirm() {
    const box = $('spConfirm');
    if (!s.pick) { box.classList.remove('show'); return; }
    const mins = +$('spDur').value;
    const et = s.cals.find(e => e.id === $('spCal').value);
    $('spConfirmText').innerHTML = `${s.resched ? 'Move' : 'Book'} <b>${esc(et?.name || 'consult')}</b> with ${esc(contactName())} · ${s.pick.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}, ${fmtT(s.pick)} – ${fmtT(new Date(+s.pick + mins * 60000))}`;
    box.classList.add('show');
  }
  async function book() {
    const btn = $('spConfirmBook');
    btn.disabled = true; btn.textContent = s.resched ? 'Rescheduling…' : 'Booking…';
    const url = s.resched ? `/api/scheduling/admin/bookings/${encodeURIComponent(s.resched.bookingId)}/reschedule` : '/api/scheduling/admin/bookings';
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      contactId: s.contact.id, eventTypeId: $('spCal').value,
      startAt: s.pick.toISOString(), durationMinutes: +$('spDur').value, calendarUserId: s.who || undefined,
    }) }).catch(() => null);
    btn.disabled = false; btn.textContent = s.resched ? 'Reschedule' : 'Book';
    const d = r ? await r.json().catch(() => ({})) : {};
    if (!r || !r.ok) return toast(d.error || 'Could not book', true);
    toast(s.resched ? 'Rescheduled' : 'Booked');
    if (s.page) { setContact(null); loadCal(false); setTimeout(() => loadCal(false), 4000); return; }
    close(true);
  }
  function close(changed) {
    if (!root) return;
    root.classList.remove('show');
    $('spConfirm').classList.remove('show');
    s.pick = null;
    document.body.style.overflow = '';
    const cb = s.onDone; s.onDone = null;
    cb?.(!!changed);
  }

  window.SchedulePopup = { open, close, mountPage };
})();

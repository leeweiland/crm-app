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
  const toast = (m, err) => window.showToast ? window.showToast(m, err) : fallbackToast(m, err);
  function fallbackToast(m, err) {
    const el = document.createElement('div');
    el.textContent = m;
    el.style.cssText = `position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:3000;padding:10px 16px;border-radius:10px;font:600 .86rem system-ui,sans-serif;color:#fff;background:${err ? '#b3261e' : '#1f7a3a'};box-shadow:0 8px 30px rgba(0,0,0,.5)`;
    document.body.appendChild(el); setTimeout(() => el.remove(), 2600);
  }
  // The PRA app (staff Calendar) sets window.SchedulePopupApi to route these
  // CRM paths through its own proxy; the CRM uses them as-is.
  const apiFetch = (u, o) => fetch(window.SchedulePopupApi ? window.SchedulePopupApi(u) : u, o);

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
  /* Two rows (Lee, 2026-12-14): every option on one row, then the date centered between its arrows. */
  .sp-overlay .cal-bar { display: flex; flex-direction: column; gap: 6px; padding: 6px 14px 6px; border-bottom: 1px solid var(--pra-border); }
  .sp-overlay .cal-row1 { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .sp-overlay:not(.sp-page) .cal-row1 { flex-wrap: wrap; }
  .sp-overlay .cal-bar select { width: auto; max-width: 230px; font-size: .78rem; padding: 6px 8px; }
  .sp-overlay .cal-nav { display: flex; gap: 4px; }
  .sp-overlay .cal-btn { background: var(--pra-panel-2); border: 1px solid var(--pra-border); color: var(--pra-white); border-radius: 8px; padding: 5px 10px; font: 700 .8rem var(--font-primary); cursor: pointer; min-width: 32px; }
  .sp-overlay .cal-btn:hover { border-color: var(--pra-blue); }
  .sp-overlay .cal-label { font-weight: 700; font-size: .95rem; min-width: 0; text-align: center; }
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
  .sp-overlay .cal-time { height: calc(var(--sp-slot, 48px) * 2); font-size: .66rem; color: var(--pra-dim); text-align: right; padding-right: 8px; transform: translateY(-7px); }
  /* isolation: stacked events (z-index 1+depth*10) stay inside their column,
     under the sticky date bar (Lee, 2026-12-02: events showed through it). */
  .sp-overlay .cal-col { position: relative; isolation: isolate; border-left: 1px solid var(--pra-border); }
  .sp-overlay .cal-slot { height: var(--sp-slot, 48px); border-bottom: 1px solid rgba(255,255,255,.035); cursor: pointer; }
  .sp-overlay .cal-slot:nth-child(2n) { border-bottom-color: rgba(255,255,255,.08); }
  .sp-overlay .cal-slot:hover { background: rgba(0,155,255,.14); }
  .sp-overlay .cal-slot.past { background: rgba(255,255,255,.025); cursor: default; }
  .sp-overlay .cal-ev { position: absolute; left: 3px; right: 3px; background: #0d3a5c; border: 1px solid var(--pra-panel); border-left: 3px solid #009bff; border-radius: 6px; padding: 3px 6px; font-size: .76rem; line-height: 1.25; overflow: hidden; color: #e8f4ff; cursor: pointer; box-sizing: border-box; }
  .sp-overlay .cal-ev:hover { filter: brightness(1.2); z-index: 5; }
  .sp-overlay .cal-ev { container-type: inline-size; }
  .sp-overlay .cal-ev-in { min-width: 0; overflow: hidden; }
  .sp-overlay .cal-ev-in.has-acts { padding-right: 52px; }
  .sp-overlay .cal-ev.one .cal-ev-in { white-space: nowrap; text-overflow: ellipsis; }
  .sp-overlay .cal-ev .tt { display: block; font-weight: 700; overflow-wrap: anywhere; }
  .sp-overlay .cal-ev .tm2 { display: block; font-size: .64rem; font-weight: 600; color: rgba(255,255,255,.72); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sp-overlay .cal-ev.one .tm { font-size: .66rem; color: rgba(255,255,255,.7); font-weight: 600; }
  @container (max-width: 170px) { .sp-overlay .cal-ev-acts { display: none; } .sp-overlay .cal-ev-in.has-acts { padding-right: 0; } }
  .sp-overlay .cal-whohead { text-align: center; padding: 10px 4px 8px; font-size: .74rem; font-weight: 700; color: var(--pra-white); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sp-overlay .cal-whohead i { display: inline-block; width: 9px; height: 9px; border-radius: 3px; margin-right: 6px; vertical-align: 0; }
  .sp-overlay .cal-ev.bk { background: #11425f; border-left-color: #39ff14; }
  .sp-overlay .cal-ev.bk.gym { border-left-color: #ff4fa3; }
  .sp-who { position: relative; }
  .sp-who-btn { max-width: 230px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600 !important; }
  .sp-who-menu { display: none; position: absolute; top: calc(100% + 4px); left: 0; z-index: 25; min-width: 220px; background: var(--pra-panel); border: 1px solid var(--pra-border); border-radius: 10px; box-shadow: 0 14px 40px rgba(0,0,0,.6); padding: 6px; }
  .sp-who-menu.show { display: block; }
  .sp-who-item { display: flex; align-items: center; gap: 9px; padding: 8px 10px; border-radius: 7px; cursor: pointer; font-size: .84rem; user-select: none; }
  .sp-who-item:hover { background: rgba(0,155,255,.12); }
  .sp-who-item input { width: 16px; height: 16px; margin: 0; accent-color: var(--pra-blue); }
  .sp-who-item i { width: 11px; height: 11px; border-radius: 3px; flex: none; }
  .sp-overlay .cal-ev-acts { position: absolute; top: 3px; right: 3px; display: flex; gap: 3px; }
  .sp-overlay .cal-ev-acts button { width: 22px; height: 22px; border-radius: 6px; border: 1px solid rgba(255,255,255,.25); background: rgba(0,0,0,.45); color: #fff; cursor: pointer; padding: 0; display: flex; align-items: center; justify-content: center; font-size: .8rem; line-height: 1; }
  .sp-overlay .cal-ev-acts button:hover { border-color: #009bff; }
  .sp-overlay .cal-ev-acts button.del:hover { border-color: #ff4d3d; color: #ff4d3d; }
  .sp-overlay .cal-ev-acts svg { width: 13px; height: 13px; }
  .sp-overlay .cal-ev b { display: block; font-size: .64rem; color: rgba(255,255,255,.72); font-weight: 700; }
  .sp-overlay .cal-ev.pick { pointer-events: none; background: rgba(57,255,20,.2); border-left-color: #39ff14; color: #fff; box-shadow: 0 0 10px rgba(57,255,20,.35); z-index: 3; }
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
  .sp-overlay .sp-modal { position: absolute; inset: 0; z-index: 30; background: rgba(0,0,0,.6); display: none; align-items: center; justify-content: center; padding: 16px; }
  .sp-overlay .sp-modal.show { display: flex; }
  .sp-overlay .sp-modal-box { width: 100%; max-width: 500px; max-height: 100%; overflow: auto; background: var(--pra-panel); border: 1px solid #009bff; box-shadow: 0 0 18px rgba(0,155,255,.45); border-radius: 14px; padding: 18px; box-sizing: border-box; }
  .sp-overlay .sp-modal-h { display: flex; align-items: flex-start; gap: 10px; font-weight: 700; font-size: 1.02rem; margin-bottom: 10px; }
  .sp-overlay .sp-modal-h span { flex: 1; min-width: 0; }
  .sp-overlay .sp-modal-row { font-size: .86rem; margin: 6px 0; line-height: 1.4; word-break: break-word; }
  .sp-overlay .sp-modal-row .k { color: var(--pra-dim); font-size: .72rem; text-transform: uppercase; letter-spacing: .06em; font-weight: 700; display: block; }
  .sp-overlay .sp-modal-row b.g { color: #39ff14; }
  .sp-overlay .sp-modal-row b.t, .sp-overlay .sp-field b.t { color: #5ec8ff; }
  .sp-overlay .sp-tzsrc { color: var(--pra-dim); font-size: .7rem; font-weight: 500; }
  .sp-overlay .sp-modal-btns { display: flex; gap: 8px; justify-content: flex-end; margin-top: 16px; flex-wrap: wrap; }
  .sp-overlay .sp-modal-btns .danger { border-color: #ff4d3d !important; color: #ff4d3d !important; background: transparent !important; }
  .sp-overlay .sp-app { margin-top: 12px; border-top: 1px solid var(--pra-border); padding-top: 10px; }
  .sp-overlay .sp-app .q { font-weight: 700; font-size: .88rem; margin-top: 16px; line-height: 1.35; color: var(--pra-white); }
  .sp-overlay .sp-app .q:first-of-type { margin-top: 10px; }
  .sp-overlay .sp-app .a { font-weight: 400; font-size: .88rem; margin-top: 4px; line-height: 1.45; white-space: pre-wrap; color: #d6d8de; }
  .sp-overlay .sp-modal-btns.top { justify-content: flex-start; margin: 0 0 14px; }
  .sp-overlay .sp-modal-btns.one-line { flex-wrap: nowrap; }
  .sp-overlay .sp-modal-btns.one-line .pra-btn { flex: 0 1 auto; min-width: 0; white-space: nowrap; }
  .sp-overlay .sp-done { text-align: center; padding: 8px 0 2px; }
  .sp-overlay .sp-done .tick { width: 54px; height: 54px; border-radius: 50%; margin: 0 auto 10px; border: 2px solid #39ff14; color: #39ff14; display: flex; align-items: center; justify-content: center; font-size: 1.6rem; box-shadow: 0 0 14px rgba(57,255,20,.45); }
  @media (max-width: 900px) {
    .sp-sheet { width: calc(100vw - 40px); height: calc(100vh - 40px); height: calc(100dvh - 40px); }
  }
  @media (max-width: 700px) {
    .sp-bar { padding: 10px 10px 4px; gap: 8px; }
    .sp-title { font-size: .95rem; }
    .sp-close { width: 28px; height: 28px; font-size: .95rem; }
    .sp-overlay .cal-bar { gap: 6px; padding: 6px 10px 6px; }
    .sp-overlay .cal-row1 { gap: 6px; }
    .sp-overlay .cal-bar select { max-width: 32%; font-size: .72rem; padding: 5px 6px; }
    .sp-who { max-width: 32%; } .sp-who-btn { max-width: 100%; font-size: .72rem !important; }
    .sp-overlay .cal-label { font-size: .9rem; }
    .sp-overlay .cal-mday { min-height: 64px; }
    .sp-overlay .cal-mev { display: none; }
  }
  /* Search on the right of the date row (Lee, 2026-12-09): the magnifier
     opens a box that finds bookings / sessions by name, email or phone. */
  .sp-overlay .cal-daterow { display: flex; align-items: center; justify-content: center; gap: 14px; }
  .sp-overlay .cal-arrow { flex: none; border: 0; background: none; font-size: 1.3rem; line-height: 1; padding: 2px 10px; color: var(--pra-white); }
  .sp-overlay .cal-arrow:hover { color: var(--pra-blue); }
  .sp-overlay .cal-daterow .cal-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sp-find { position: relative; display: flex; align-items: center; gap: 6px; margin-left: auto; }
  .sp-find-btn { display: flex; align-items: center; justify-content: center; padding: 5px 8px !important; }
  .sp-find-btn svg { width: 16px; height: 16px; }
  .sp-find.open .sp-find-btn { border-color: var(--pra-blue); }
  .sp-find input { display: none; width: 240px; padding: 6px 10px; font-size: .82rem; }
  .sp-find.open input { display: block; }
  .sp-find .sp-results { left: auto; right: 0; width: 380px; max-width: calc(100vw - 24px); max-height: 420px; }
  .sp-find .sp-res-sec { padding: 6px 12px 4px; font-size: .64rem; font-weight: 700; color: var(--pra-dim); text-transform: uppercase; letter-spacing: .06em; border-bottom: 1px solid var(--pra-border); }
  .sp-find .sp-res i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 6px; }
  /* Phones: an open search takes the options row's room. */
  @media (max-width: 700px) { .sp-overlay .cal-row1:has(.sp-find.open) > :not(.sp-find) { display: none; } .sp-find.open { flex: 1; } .sp-find.open input { flex: 1; width: auto; min-width: 0; } }
  /* Page mode (calendar.html): the same calendar, not a popup, with a lead
     search in the top bar. */
  .sp-overlay.sp-page { position: relative; inset: auto; z-index: auto; background: none; display: flex; height: 100%; }
  .sp-overlay.sp-page .sp-sheet { width: 100%; height: 100%; box-shadow: none; }
  .sp-page .sp-close { display: none; }
  .sp-search { position: relative; flex: 1; min-width: 0; max-width: 460px; display: none; }
  .sp-page.resched .sp-search { display: block; }
  .sp-page #spCal, .sp-page #spDur { display: none; }
  .sp-page .sp-bar { padding-top: 10px; }
  .sp-page:not(.resched) .sp-bar:has(#spTitle:empty):has(#spSub:empty) { display: none; }
  .sp-overlay .cal-label { cursor: pointer; }
  .sp-overlay .sp-field { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; min-width: 0; flex: 1; }
  .sp-overlay .sp-field .k { color: var(--pra-dim); font-size: .7rem; text-transform: uppercase; letter-spacing: .06em; font-weight: 700; }
  .sp-overlay .sp-field input, .sp-overlay .sp-field select, .sp-overlay .sp-field textarea { width: 100%; box-sizing: border-box; font-size: .88rem; }
  .sp-overlay .sp-field-row { display: flex; gap: 8px; }
  @media (max-width: 700px) { .sp-overlay .sp-field-row { flex-wrap: wrap; } .sp-overlay .sp-field-row .sp-field:first-child { flex-basis: 100%; } }
  .sp-overlay .sp-field .sp-search { display: block; max-width: none; }
  .sp-overlay #spNewBox { overflow: auto; max-width: 580px; }
  .sp-overlay #spDetailBox { max-width: 660px; }
  .sp-overlay .sp-contact { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .sp-overlay .sp-contact a { color: var(--pra-blue); text-decoration: none; font-weight: 700; }
  .sp-overlay .sp-contact a:hover { text-decoration: underline; }
  .sp-overlay .sp-sms { display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; border-radius: 8px; border: 1px solid var(--pra-border); background: var(--pra-panel-2); color: var(--pra-white); font: 700 .78rem var(--font-primary); cursor: pointer; }
  .sp-overlay .sp-sms:hover { border-color: var(--pra-blue); }
  .sp-overlay .sp-fs { display: flex; gap: 8px; margin-top: 10px; }
  .sp-overlay .sp-fs .zoom-pill { font-size: .85rem; padding: 4px 12px; }
  .sp-overlay .sp-enroll { border-color: #39b2ff !important; color: #fff !important; background: #009bff !important; box-shadow: 0 0 10px rgba(0,155,255,.75) !important; }
  .sp-overlay .sp-enroll:hover { background: #18a6ff !important; box-shadow: 0 0 12px 2px rgba(0,155,255,.75) !important; }
  /* Phones: chips show just the name (time is on the grid already), and the
     reschedule / cancel buttons sit bottom right. */
  @media (max-width: 700px) {
    .sp-overlay .cal-ev .tm2, .sp-overlay .cal-ev.one .tm { display: none; }
    .sp-overlay .cal-ev-acts { top: auto; bottom: 3px; right: 3px; }
    .sp-overlay .cal-ev-in.has-acts { padding-right: 0; }
    /* More room for events on phones (Lee, 2026-12-14, vs Google Calendar):
       slim time column, chips run to the column edges, no scrollbar. */
    .sp-overlay { --sp-gutter: 40px; }
    .sp-overlay .cal-time { font-size: .6rem; padding-right: 5px; white-space: nowrap; }
    .sp-overlay .cal-ev { left: 1px; right: 2px; padding: 3px 5px; }
    .sp-overlay .cal-body { scrollbar-width: none; }
    .sp-overlay .cal-body::-webkit-scrollbar { display: none; }
  }
  /* Canceled bookings stay, dimmed and crossed out (Lee, 2026-12-28). */
  .sp-overlay .cal-ev.canceled, .sp-overlay .cal-mev.canceled { opacity: .45; text-decoration: line-through; }
  .sp-overlay .cal-ev.canceled * { text-decoration: line-through; }
  .sp-overlay .sp-res.canceled b { text-decoration: line-through; opacity: .6; }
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
      <div class="cal-row1">
      <div class="sp-who" id="spWhoWrap"><button type="button" class="cal-btn sp-who-btn" id="spWhoBtn" title="Which calendars to show">My calendar &#9662;</button><div class="sp-who-menu" id="spWhoMenu"></div></div>
      <select class="pra-select" id="spCal" title="Which booking calendar"></select>
      <select class="pra-select" id="spDur">
        <option value="15">15 min</option><option value="30">30 min</option><option value="45">45 min</option><option value="60">60 min</option><option value="90">90 min</option>
      </select>
      <div class="cal-views">
        <button type="button" class="cal-view" data-view="day">Day</button><button type="button" class="cal-view" data-view="week">Week</button><button type="button" class="cal-view" data-view="month">Month</button>
      </div>
      <div class="sp-find" id="spFind">
        <input class="pra-input" id="spFindInput" placeholder="Search name, email, phone…" autocomplete="off"/>
        <button type="button" class="cal-btn sp-find-btn" id="spFindBtn" title="Search bookings and sessions"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg></button>
        <div class="sp-results" id="spFindResults"></div>
      </div>
      </div>
      <div class="cal-daterow">
        <button type="button" class="cal-btn cal-arrow" id="spPrev" title="Back">&#8249;</button>
        <span class="cal-label" id="spLabel" title="Back to today"></span>
        <button type="button" class="cal-btn cal-arrow" id="spNext" title="Forward">&#8250;</button>
      </div>
    </div>
    <div class="cal-body" id="spBody"></div>
    <div class="sp-modal" id="spConfirm">
      <div class="sp-modal-box" id="spConfirmBox">
        <div class="sp-modal-h"><span id="spConfirmHead">Book this time?</span></div>
        <div id="spConfirmText"></div>
        <div class="sp-modal-btns">
          <button type="button" class="pra-btn pra-btn-ghost pra-btn-sm" id="spConfirmCancel">Cancel</button>
          <button type="button" class="pra-btn pra-btn-sm" id="spConfirmBook">Book</button>
        </div>
      </div>
    </div>
    <div class="sp-modal" id="spDetail"><div class="sp-modal-box" id="spDetailBox"></div></div>
    <div class="sp-modal" id="spNew"><div class="sp-modal-box" id="spNewBox"></div></div>
  </div>`;

  let root = null;
  const $ = (id) => document.getElementById(id);
  const HOUR_FROM = 6, HOUR_TO = 22, SLOT_MIN = 30;
  // Pinch (phone) / Ctrl+scroll (computer) zooms the half-hour row height,
  // like Google Calendar; saved per device.
  const ZOOM_KEY = 'spZoom', ZMIN = 22, ZMAX = 150;
  let slotPx = (() => { const v = +localStorage.getItem(ZOOM_KEY); return v >= ZMIN && v <= ZMAX ? v : 48; })();
  const s = { whos: [], forceWho: '', contact: null, kind: 'online', cals: [], view: 'week', anchor: new Date(), events: [], pick: null, calendarId: '', loadSeq: 0, resched: null, onDone: null, page: false };
  const dayStart = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
  const addD = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  const fmtT = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  // ── The student's timezone (Alexis, 2026-12-04): staff pick a time on
  // their own (Alaska) calendar; the lead's confirmation + reminders go out
  // in THEIR zone. Default = the zone they last chose on a booking page, else
  // their phone's area code; editable for travel. ──────────────────────────
  const TZ_COMMON = [
    ['Pacific/Honolulu', 'Hawaii'], ['America/Anchorage', 'Alaska'], ['America/Los_Angeles', 'Pacific (LA, Seattle, Vancouver)'],
    ['America/Phoenix', 'Arizona'], ['America/Denver', 'Mountain (Denver, Calgary)'], ['America/Chicago', 'Central (Chicago, Dallas)'],
    ['America/New_York', 'Eastern (New York, Toronto)'], ['America/Halifax', 'Atlantic (Halifax)'], ['America/Puerto_Rico', 'Puerto Rico'],
    ['America/Mexico_City', 'Mexico City'], ['America/Sao_Paulo', 'Brazil (Sao Paulo)'], ['Europe/London', 'UK / Ireland'],
    ['Europe/Paris', 'Central Europe (Paris, Berlin)'], ['Europe/Athens', 'Eastern Europe (Athens)'], ['Asia/Dubai', 'Dubai'],
    ['Asia/Kolkata', 'India'], ['Asia/Bangkok', 'Thailand'], ['Asia/Manila', 'Philippines'], ['Asia/Singapore', 'Singapore'],
    ['Asia/Tokyo', 'Japan'], ['Asia/Seoul', 'Korea'], ['Australia/Perth', 'Perth'], ['Australia/Sydney', 'Sydney / Melbourne'],
    ['Pacific/Auckland', 'New Zealand'],
  ];
  const tzAbbr = (tz, d = new Date()) => { try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(d).find(p => p.type === 'timeZoneName')?.value || ''; } catch { return ''; } };
  const tzName = (tz) => (TZ_COMMON.find(z => z[0] === tz)?.[1]) || String(tz || '').replace(/_/g, ' ');
  function tzOptions(sel) {
    let all = [];
    try { all = Intl.supportedValuesOf('timeZone'); } catch {}
    const common = new Set(TZ_COMMON.map(z => z[0]));
    const opt = (tz, label) => `<option value="${esc(tz)}"${tz === sel ? ' selected' : ''}>${esc(label)} · ${esc(tzAbbr(tz))}</option>`;
    const extra = sel && !common.has(sel) && !all.includes(sel) ? opt(sel, tzName(sel)) : '';
    return `<optgroup label="Common">${TZ_COMMON.map(([tz, l]) => opt(tz, l)).join('')}</optgroup><optgroup label="All timezones">${extra}${all.filter(tz => !common.has(tz)).map(tz => opt(tz, tz.replace(/_/g, ' '))).join('')}</optgroup>`;
  }
  const theirWhen = (a, b, tz) => {
    try {
      const day = a.toLocaleDateString('en-US', { timeZone: tz, weekday: 'long', month: 'short', day: 'numeric' });
      const t = (d) => d.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
      return `${day}, ${t(a)}${b ? ' – ' + t(b) : ''} ${tzAbbr(tz, a)}`;
    } catch { return ''; }
  };
  // Looks up the default once per contact/booking, then calls back to repaint.
  const tzState = { key: '', tz: '', source: '', seq: 0 };
  function ensureTz(key, q, repaint) {
    if (tzState.key === key) return;
    tzState.key = key; tzState.tz = ''; tzState.source = '';
    const seq = ++tzState.seq;
    apiFetch('/api/scheduling/admin/contact-timezone?' + new URLSearchParams(q)).then(r => r.ok ? r.json() : null).catch(() => null).then(d => {
      if (seq !== tzState.seq) return;
      tzState.tz = d?.timezone || 'America/Anchorage';
      tzState.source = d?.source === 'calendar' ? 'not known yet -- showing the calendar zone' : (d?.source ? 'from ' + d.source : '');
      repaint();
    });
  }
  const tzSrcHtml = () => tzState.source ? ` <span class="sp-tzsrc">${esc(tzState.source)}</span>` : '';
  const contactName = () => `${s.contact?.first || ''} ${s.contact?.last || ''}`.trim();

  let eventTypesCache = null;
  async function consultCalendars(kind, usage) {
    if (!eventTypesCache) {
      const d = await apiFetch('/api/scheduling/admin/event-types').then(r => r.json()).catch(() => ({}));
      // Live = active AND not switched off for the scheduler (inScheduler).
      eventTypesCache = (d.eventTypes || []).filter(e => e.active && e.inScheduler !== false);
    }
    const isGym = (e) => /gym/i.test(`${e.name || ''} ${e.slug || ''}`);
    const list = eventTypesCache.filter(e => kind === 'gym' ? isGym(e) : !isGym(e));
    const u = usage || {};
    // Staff calendars ("3 ... STAFF BOOKING", no questions) come first: a
    // call booked by staff goes on those (Lee, 2026-11-30).
    return list.sort((a, b) => isStaffCal(b) - isStaffCal(a) || (u[b.name] || 0) - (u[a.name] || 0));
  }
  const isStaffCal = (e) => /staff/i.test(`${e.name || ''} ${e.slug || ''}`);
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
      const act = e.target.closest('[data-ev-cancel],[data-ev-resched]');
      if (act) { e.stopPropagation(); const ev = s.events[+(act.dataset.evCancel ?? act.dataset.evResched)]; return act.dataset.evCancel != null ? cancelBooking(ev) : startResched(ev); }
      const evEl = e.target.closest('[data-ev]');
      if (evEl) return showDetail(s.events[+evEl.dataset.ev]);
      const md = e.target.closest('[data-mday]');
      if (md) { s.anchor = new Date(md.dataset.mday); s.view = 'day'; loadCal(true); return; }
      const sl = e.target.closest('[data-slot]');
      if (!sl) return;
      if (sl.classList.contains('past')) { toast('That time has already passed', true); return; }
      if (sl.dataset.who && (s.whos || []).includes(sl.dataset.who)) s.bookOn = sl.dataset.who;
      if (s.page && !s.resched) { openNew(new Date(sl.dataset.slot)); return; }
      if (!s.contact) { toast("Search for who you're booking first", true); $('spSearch').focus(); return; }
      s.pick = new Date(sl.dataset.slot);
      renderCal(false); showConfirm();
    });
    let swipe0 = null, pinch = null;
    const bodyEl = $('spBody');
    bodyEl.style.setProperty('--sp-slot', slotPx + 'px');
    const headH = () => bodyEl.querySelector('.cal-head')?.offsetHeight || 0;
    function zoomTo(px, focalClientY) {
      px = Math.max(ZMIN, Math.min(ZMAX, px));
      const rect = bodyEl.getBoundingClientRect(), midY = focalClientY - rect.top, H = headH();
      const slots = (bodyEl.scrollTop + midY - H) / slotPx;
      slotPx = px;
      bodyEl.style.setProperty('--sp-slot', px + 'px');
      bodyEl.scrollTop = slots * px + H - midY;
    }
    bodyEl.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        const [a, b] = e.touches;
        pinch = { d0: Math.max(20, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)), px0: slotPx };
        swipe0 = null;
        return;
      }
      if (e.touches.length === 1 && !pinch && !slideBusy) { const t = e.touches[0]; swipe0 = { x: t.clientX, y: t.clientY, t: Date.now(), lock: null, dx: 0 }; }
    }, { passive: true });
    // Swiping to the next / previous day (week, month) slides the calendar
    // under the finger, like the Inbox / Logs tabs (Lee, 2026-11-30).
    let slideBusy = false;
    const SLIDE_EASE = 'cubic-bezier(.2,.7,.2,1)';
    const slideSet = (x, op, ms) => { bodyEl.style.transition = ms ? `transform ${ms}ms ${SLIDE_EASE}, opacity ${ms}ms` : 'none'; bodyEl.style.transform = x ? `translateX(${x}px)` : ''; bodyEl.style.opacity = op == null ? '' : String(op); };
    bodyEl.addEventListener('touchmove', (e) => {
      if (!swipe0 || pinch || e.touches.length !== 1) return;
      const t = e.touches[0], dx = t.clientX - swipe0.x, dy = t.clientY - swipe0.y;
      if (swipe0.lock === null) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        swipe0.lock = Math.abs(dx) > Math.abs(dy) * 1.4 ? 'x' : 'y';
      }
      if (swipe0.lock !== 'x') return;
      if (e.cancelable) e.preventDefault();
      swipe0.dx = dx;
      slideSet(dx, 1 - Math.min(Math.abs(dx) / window.innerWidth, 1) * 0.4, 0);
    }, { passive: false });
    bodyEl.addEventListener('touchmove', (e) => {
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      const [a, b] = e.touches;
      zoomTo(pinch.px0 * Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / pinch.d0, (a.clientY + b.clientY) / 2);
    }, { passive: false });
    bodyEl.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomTo(slotPx * Math.exp(-e.deltaY * 0.004), e.clientY);
      clearTimeout(bodyEl._zt); bodyEl._zt = setTimeout(endZoom, 250);
    }, { passive: false });
    function endZoom() { try { localStorage.setItem(ZOOM_KEY, String(Math.round(slotPx))); } catch {} const st = bodyEl.scrollTop; renderCal(false); bodyEl.scrollTop = st; }
    bodyEl.addEventListener('touchend', (e) => {
      if (pinch) { if (e.touches.length < 2) { pinch = null; swipe0 = null; endZoom(); } return; }
      if (!swipe0) return;
      const sw = swipe0; swipe0 = null;
      if (sw.lock !== 'x') return;
      const dx = sw.dx, W = bodyEl.clientWidth || window.innerWidth, dir = dx < 0 ? 1 : -1;
      const speed = Math.abs(dx) / Math.max(1, Date.now() - sw.t);
      if (!(Math.abs(dx) > W * 0.22 || (Math.abs(dx) > 40 && speed > 0.5))) { slideSet(0, null, 200); setTimeout(() => { bodyEl.style.transition = ''; }, 220); return; }
      slideBusy = true;
      slideSet(-dir * W, 0, 160);
      setTimeout(() => {
        const st = bodyEl.scrollTop;
        step(dir);
        bodyEl.scrollTop = st;
        slideSet(dir * W * 0.5, 0, 0);
        void bodyEl.offsetWidth;
        requestAnimationFrame(() => { slideSet(0, 1, 220); setTimeout(() => { bodyEl.style.transition = ''; bodyEl.style.opacity = ''; slideBusy = false; }, 240); });
      }, 160);
    }, { passive: true });
    bodyEl.addEventListener('touchcancel', () => { if (swipe0?.lock === 'x') slideSet(0, null, 200); swipe0 = null; }, { passive: true });
    root.querySelectorAll('.cal-view').forEach(b => b.onclick = () => { s.view = b.dataset.view; loadCal(true); });
    $('spPrev').onclick = () => step(-1);
    $('spNext').onclick = () => step(1);
    // No Today button (Lee, 2026-12-14: the date is already there) -- tapping the date jumps back to today.
    $('spLabel').onclick = () => { s.anchor = new Date(); loadCal(true); };
    $('spDur').onchange = () => { renderCal(false); showConfirm(); };
    $('spConfirmCancel').onclick = () => { s.pick = null; renderCal(false); showConfirm(); };
    $('spConfirm').addEventListener('mousedown', (e) => { if (e.target.id === 'spConfirm') $('spConfirmCancel').click(); });
    $('spDetail').addEventListener('mousedown', (e) => { if (e.target.id === 'spDetail') hideDetail(); });
    $('spDetailBox').addEventListener('click', (e) => {
      const b = e.target.closest('[data-d]');
      if (!b) return;
      const ev = s.detail, bk = ev?.booking;
      // Email / SMS open the CRM chat panel and the phone the CRM caller when
      // the page provides them (CRM Calendar); otherwise mailto/sms/tel.
      if (b.dataset.d === 'email' && window.SchedulePopupOpenChat && bk?.contactId) { e.preventDefault(); hideDetail(); return window.SchedulePopupOpenChat(bk.contactId, 'email'); }
      if (b.dataset.d === 'sms') { hideDetail(); if (window.SchedulePopupOpenChat && bk?.contactId) return window.SchedulePopupOpenChat(bk.contactId, 'sms'); location.href = 'sms:' + String(bk?.phone || '').replace(/[^\d+]/g, ''); return; }
      if (b.dataset.d === 'call' && window.SchedulePopupCall && bk?.contactId) { e.preventDefault(); return window.SchedulePopupCall(bk.contactId, String(bk.phone || '').replace(/[^\d+]/g, ''), b, `${bk.first || ''} ${bk.last || ''}`.trim()); }
      if (b.dataset.d === 'fsopen') { e.preventDefault(); return window.FlipSideActions.open(b, bk.contactId); }
      if (b.dataset.d === 'fssend') { e.preventDefault(); return window.FlipSideActions.send(b, bk.contactId); }
      if (b.dataset.d === 'email' || b.dataset.d === 'call') return;
      if (b.dataset.d === 'enroll') { hideDetail(); return window.EnrollPopup.open(bk.contactId, { forceKind: 'new', onCommitted: () => toast('Saved') }); }
      hideDetail();
      if (b.dataset.d === 'resched') startResched(ev);
      else if (b.dataset.d === 'cancel') cancelBooking(ev);
      else if (b.dataset.d === 'delmanual') deleteManual(ev);
    });
    $('spConfirmBook').onclick = book;
    wireFind();
  }
  // ── Search bookings / sessions (Lee, 2026-12-09) ─────────────────────
  // Every calendar that's switched on, a year back and a year ahead, via
  // Google's own search (title, description, guests: names, emails, phones).
  let findTimer = null, findSeq = 0, findRes = [];
  function wireFind() {
    const wrap = $('spFind'), inp = $('spFindInput'), box = $('spFindResults');
    const closeFind = () => { wrap.classList.remove('open'); box.classList.remove('show'); inp.value = ''; };
    $('spFindBtn').onclick = () => {
      if (!wrap.classList.contains('open')) { wrap.classList.add('open'); inp.focus(); return; }
      if (inp.value.trim()) { runFind(); inp.focus(); } else closeFind();
    };
    inp.addEventListener('input', () => { clearTimeout(findTimer); findTimer = setTimeout(runFind, 350); });
    inp.addEventListener('focus', () => { if (inp.value.trim() && findRes.length) box.classList.add('show'); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeFind(); else if (e.key === 'Enter') { clearTimeout(findTimer); runFind(); } });
    box.addEventListener('mousedown', (e) => { const el = e.target.closest('[data-find]'); if (el) { e.preventDefault(); goFind(findRes[+el.dataset.find]); } });
    document.addEventListener('mousedown', (e) => { if (!e.target.closest('#spFind')) { box.classList.remove('show'); if (!inp.value.trim()) wrap.classList.remove('open'); } });
  }
  async function runFind() {
    const q = $('spFindInput').value.trim(), box = $('spFindResults');
    if (q.length < 2) { box.classList.remove('show'); return; }
    const seq = ++findSeq;
    box.innerHTML = '<div class="sp-res-empty">Searching…</div>'; box.classList.add('show');
    const a = new Date(Date.now() - 365 * 864e5).toISOString(), b = new Date(Date.now() + 365 * 864e5).toISOString();
    const lists = await Promise.all((s.whos || ['']).map(async (who) => {
      const whoQ = !who ? '' : who.startsWith('cal:') ? `&calendar=${encodeURIComponent(who.slice(4))}` : `&userId=${encodeURIComponent(who)}`;
      try {
        const d = await (await apiFetch(`/api/scheduling/admin/my-calendar?start=${encodeURIComponent(a)}&end=${encodeURIComponent(b)}&q=${encodeURIComponent(q)}${whoQ}`)).json();
        return (d.events || []).map(e => ({ ...e, owner: who, s: new Date(e.start), e: new Date(e.end) }));
      } catch { return []; }
    }));
    if (seq !== findSeq) return;
    const seen = new Set(), now = Date.now();
    const all = lists.flat().filter(e => !seen.has(e.id) && seen.add(e.id));
    const up = all.filter(e => +e.e >= now).sort((x, y) => x.s - y.s), past = all.filter(e => +e.e < now).sort((x, y) => y.s - x.s);
    findRes = [...up, ...past];
    if (!findRes.length) { box.innerHTML = '<div class="sp-res-empty">No bookings or sessions match.</div>'; return; }
    const row = (e, i) => {
      const p = person(e.owner);
      const when = e.allDay ? e.s.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) : `${e.s.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}, ${fmtT(e.s)}`;
      const what = e.booking ? (e.booking.eventName || '') : /^GYM 90 MINUTE/i.test(e.title || '') ? 'Gym session' : (evTitle(e) !== e.title ? e.title : '');
      return `<div class="sp-res${e.canceled ? ' canceled' : ''}" data-find="${i}"><b>${esc(evTitle(e))}</b><span class="sp-res-sub"><i style="background:${p.color}"></i>${esc(when)} · ${esc(p.name)}${what ? ' · ' + esc(what) : ''}</span></div>`;
    };
    box.innerHTML = (up.length ? '<div class="sp-res-sec">Upcoming</div>' + up.map((e, i) => row(e, i)).join('') : '')
      + (past.length ? '<div class="sp-res-sec">Past</div>' + past.map((e, i) => row(e, up.length + i)).join('') : '');
  }
  async function goFind(ev) {
    if (!ev) return;
    $('spFindResults').classList.remove('show');
    s.anchor = new Date(ev.s); s.view = 'day';
    await loadCal(false);
    const body = $('spBody');
    if (!ev.allDay) body.scrollTop = Math.max(0, (ev.s.getHours() + ev.s.getMinutes() / 60 - HOUR_FROM - 1)) * (60 / SLOT_MIN) * slotPx;
    const hit = s.events.find(e => e.id === ev.id);
    if (hit) showDetail(hit);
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
    s.forceWho = resched?.hostUserId || '';
    const r = await apiFetch('/api/contacts/' + encodeURIComponent(contactId)).catch(() => null);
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
  // Calendars shown = a multi-select of staff (My calendar + team), saved in
  // localStorage so it sticks across reloads (Lee, 2026-11-28). Each person
  // gets a color; Alexis's matches her Google Calendar teal.
  const PALETTE = ['#009bff', '#f08a4b', '#d9a93b', '#7986cb', '#e67c73', '#b264d6', '#5fae4e'];
  const WHO_KEY = 'spCalendars', SEEN_KEY = 'spCalendarsSeen';
  let staffCache = null;
  async function setupWho() {
    if (window.crmNavReady) await window.crmNavReady;
    if (!staffCache) staffCache = await apiFetch('/api/scheduling/admin/staff-calendars').then(r => r.json()).catch(() => ({ people: [] }));
    const all = staffCache.people || [];
    const myEmail = String(window.SchedulePopupMeEmail || window.crmMe?.email || '').toLowerCase();
    const me = all.find(x => x.id === (window.crmMe?.id || staffCache.meId)) || all.find(x => x.email && x.email.toLowerCase() === myEmail);
    const rest = all.filter(x => x !== me);
    s.people = [...(me ? [{ ...me, name: 'My calendar' }] : []), ...rest]
      // Alexis = aquamarine (goes with the gym-consult neon pink), Alfred =
      // purple (Lee, 2026-11-28 / 11-30).
      .map((p, i) => /alexis/i.test(`${p.name} ${p.email || ''}`) ? { ...p, color: '#3ec8f0', mix: .55 } : /alfred/i.test(`${p.name} ${p.email || ''}`) ? { ...p, color: '#7986cb' } : /^gym sessions$/i.test(p.name || '') ? { ...p, color: '#616161', mix: 1 } : { ...p, color: PALETTE[i % PALETTE.length] });
    if (!s.people.length) s.people = [{ id: window.crmMe?.id || '', name: 'My calendar', kind: 'user', color: PALETTE[0] }];
    let saved = null; try { saved = JSON.parse(localStorage.getItem(WHO_KEY) || 'null'); } catch {}
    let whos = (Array.isArray(saved) ? saved : []).filter(id => s.people.some(p => p.id === id));
    if (!whos.length) whos = [s.people[0].id];
    // A calendar that starts on (Gym Sessions) is switched on the first time
    // this device sees it; after that it's whatever was ticked.
    let seen = []; try { seen = JSON.parse(localStorage.getItem(SEEN_KEY) || '[]'); } catch {}
    const fresh = s.people.filter(p => p.defaultOn && !seen.includes(p.id));
    if (fresh.length) {
      whos = s.people.map(p => p.id).filter(id => whos.includes(id) || fresh.some(f => f.id === id));
      try { localStorage.setItem(SEEN_KEY, JSON.stringify([...seen, ...fresh.map(f => f.id)])); localStorage.setItem(WHO_KEY, JSON.stringify(whos)); } catch {}
    }
    if (s.forceWho && s.people.some(p => p.id === s.forceWho) && !whos.includes(s.forceWho)) whos = [...whos, s.forceWho];
    s.whos = whos;
    s.bookOn = s.forceWho && whos.includes(s.forceWho) ? s.forceWho : whos[0];
    paintWho();
    if (!s.whoWired) {
      s.whoWired = true;
      $('spWhoBtn').onclick = (e) => { e.stopPropagation(); $('spWhoMenu').classList.toggle('show'); };
      document.addEventListener('mousedown', (e) => { if (!e.target.closest('#spWhoWrap')) $('spWhoMenu').classList.remove('show'); });
      $('spWhoMenu').addEventListener('change', (e) => {
        const cb = e.target.closest('[data-who]');
        if (!cb) return;
        let next = cb.checked ? [...s.whos, cb.dataset.who] : s.whos.filter(id => id !== cb.dataset.who);
        if (!next.length) { cb.checked = true; return toast('Keep at least one calendar on', true); }
        s.whos = s.people.map(p => p.id).filter(id => next.includes(id));
        if (!s.whos.includes(s.bookOn)) s.bookOn = s.whos[0];
        try { localStorage.setItem(WHO_KEY, JSON.stringify(s.whos)); } catch {}
        paintWho(); s.pick = null; showConfirm(); loadCal(false);
      });
    }
  }
  const person = (id) => (s.people || []).find(p => p.id === id) || { id, name: 'Calendar', color: PALETTE[0] };
  function paintWho() {
    const on = s.whos.map(person);
    $('spWhoBtn').innerHTML = `${esc(on.length === 1 ? on[0].name : `${on.length} calendars`)} &#9662;`;
    $('spWhoMenu').innerHTML = s.people.map(p => `<label class="sp-who-item"><input type="checkbox" data-who="${esc(p.id)}"${s.whos.includes(p.id) ? ' checked' : ''}/><i style="background:${p.color}"></i>${esc(p.name)}</label>`).join('');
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
    $('spSearch').readOnly = true;
    if (!eventTypesCache) await consultCalendars('online');
    s.cals = [...eventTypesCache].sort((a, b) => isGymCal(a) - isGymCal(b) || isStaffCal(b) - isStaffCal(a));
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
      const d = await (await apiFetch('/api/inbox/conversations?' + new URLSearchParams({ filter: 'everyContact', search: q, limit: 12, offset: 0 }))).json();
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
    const r = await apiFetch('/api/contacts/' + encodeURIComponent(c.contactId)).catch(() => null);
    if (!r || !r.ok) return toast('Could not open this contact', true);
    setContact((await r.json()).contact);
  }
  function setContact(ct, keepText) {
    s.contact = ct || null;
    if (s.resched) { s.resched = null; $('spCal').disabled = false; setDurFromCal(); }
    root?.classList.remove('resched');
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
    const whos = [...(s.whos || [''])];
    const results = await Promise.all(whos.map(async (who) => {
      try {
        const whoQ = !who ? '' : who.startsWith('cal:') ? `&calendar=${encodeURIComponent(who.slice(4))}` : `&userId=${encodeURIComponent(who)}`;
        const res = await apiFetch(`/api/scheduling/admin/my-calendar?start=${encodeURIComponent(a.toISOString())}&end=${encodeURIComponent(b.toISOString())}${whoQ}`);
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || 'Could not load the calendar');
        return { who, d };
      } catch (e) { return { who, err: e.message }; }
    }));
    if (seq !== s.loadSeq) return;
    const seen = new Map(), notes = [];
    s.events = [];
    for (const r of results) {
      const p = person(r.who);
      if (r.err) { notes.push(`${p.name}: ${r.err}`); continue; }
      if (r.d.mode === 'busy') notes.push(`${p.name}: busy times only`);
      for (const e of r.d.events || []) {
        const ex = seen.get(e.id);
        if (ex) { (ex.also = ex.also || []).push(r.who); continue; }
        const ev = { ...e, owner: r.who, ownerColor: p.color, ownerMix: p.mix, s: new Date(e.start), e: new Date(e.end) };
        seen.set(e.id, ev);
        s.events.push(ev);
      }
    }
    $('spSub').textContent = notes.join(' · ');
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
          ${evs.slice(0, 3).map(e => `<div class="cal-mev${e.canceled ? ' canceled' : ''}">${e.allDay ? '' : fmtT(e.s) + ' '}${esc(evTitle(e))}</div>`).join('')}
          ${evs.length > 3 ? `<div class="cal-mmore">+${evs.length - 3} more</div>` : ''}
        </div>`;
      }
      body.innerHTML = html + '</div>';
      return;
    }
    const days = s.view === 'day' ? [a] : Array.from({ length: 7 }, (_, i) => addD(a, i));
    // Several calendars share one column per day, overlapping Google-style,
    // each person in their own color (Lee, 2026-11-30 -- was one column per person).
    const perPerson = false;
    const colsList = perPerson ? s.whos.map(w => ({ d: a, who: w })) : days.map(d => ({ d, who: null }));
    const onCol = (e, c) => !c.who || e.owner === c.who || (e.also || []).includes(c.who);
    const cols = `var(--sp-gutter, 56px) repeat(${colsList.length}, minmax(0, 1fr))`;
    const slotsPerDay = (HOUR_TO - HOUR_FROM) * 60 / SLOT_MIN;
    const allDayHtml = (c) => s.events.filter(e => e.allDay && e.s < addD(c.d, 1) && e.e > c.d && onCol(e, c)).map(e => `<div class="cal-allday" data-ev="${s.events.indexOf(e)}" style="cursor:pointer">${esc(e.title)}</div>`).join('');
    const head = `<div class="cal-head" style="grid-template-columns:${cols}"><div></div>` + colsList.map(c => {
      if (c.who) { const pp = person(c.who); return `<div class="cal-whohead" title="${esc(pp.name)}"><i style="background:${pp.color}"></i>${esc(pp.name)}${allDayHtml(c)}</div>`; }
      if (s.view === 'day') return `<div class="cal-dayhead">${allDayHtml(c)}</div>`;
      return `<div class="cal-dayhead${sameDay(c.d, today) ? ' today' : ''}">${c.d.toLocaleDateString([], { weekday: 'short' })}<b>${c.d.getDate()}</b>${allDayHtml(c)}</div>`;
    }).join('') + '</div>';
    // Day view: the date row already says "Tuesday, December 8", so the
    // sticky head only shows when there are all-day events.
    const headOut = s.view === 'day' && !/cal-allday/.test(head) ? '' : head;
    let grid = `<div class="cal-grid" style="grid-template-columns:${cols}"><div>`;
    for (let h = HOUR_FROM; h < HOUR_TO; h++) grid += `<div class="cal-time">${h === HOUR_FROM ? '' : new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' })}</div>`;
    grid += '</div>';
    // Positions in half-hour units x var(--sp-slot), so pinch zoom only
    // changes one CSS variable.
    const U = (ms) => ms / 60000 / SLOT_MIN;
    const topCss = (ms) => `calc(var(--sp-slot) * ${U(ms).toFixed(4)})`;
    const hCss = (ms) => `max(18px, calc(var(--sp-slot) * ${U(ms).toFixed(4)} - 2px))`;
    for (const c of colsList) {
      const d = c.d;
      grid += '<div class="cal-col">';
      for (let i = 0; i < slotsPerDay; i++) {
        const t = new Date(d); t.setHours(HOUR_FROM, i * SLOT_MIN, 0, 0);
        grid += `<div class="cal-slot${t < today ? ' past' : ''}" data-slot="${t.toISOString()}"${c.who ? ` data-who="${esc(c.who)}"` : ''}></div>`;
      }
      const dayFrom = new Date(d); dayFrom.setHours(HOUR_FROM, 0, 0, 0);
      const dayTo = new Date(d); dayTo.setHours(HOUR_TO, 0, 0, 0);
      const dayEvs = s.events.filter(e => !e.allDay && e.s < dayTo && e.e > dayFrom && onCol(e, c)).map(e => ({ e, s0: +(e.s < dayFrom ? dayFrom : e.s), e0: +(e.e > dayTo ? dayTo : e.e) }));
      layoutOverlaps(dayEvs);
      // Google Calendar style: events that start together share the width;
      // one that starts later inside another sits on top of it, indented,
      // with a thin outline. A strip on the right stays open so a time under
      // a long block can still be tapped.
      const SPAN = 100, INDENT = 12; // full column width (Lee, 2026-11-30)
      for (const x of dayEvs) {
        const e = x.e, i = s.events.indexOf(e);
        const hPx = U(x.e0 - x.s0) * slotPx;
        const D = x.depth * INDENT;
        const left = `calc(${D}px + (${SPAN}% - ${D}px) * ${x.col / x.n} + 1px)`, width = `calc((${e.canceled && x.n === 1 ? SPAN - 25 : SPAN}% - ${D}px) / ${x.n} - 2px)`; // a canceled one leaves a strip open: the time can be booked again
        const acts = e.booking && !e.canceled && hPx >= (window.innerWidth < 700 ? 46 : 26) ? `<span class="cal-ev-acts"><button type="button" data-ev-resched="${i}" title="Reschedule">${RESCHED_SVG}</button><button type="button" class="del" data-ev-cancel="${i}" title="Cancel booking">&times;</button></span>` : '';
        // Short events: title first on one line ("Neils, 8:30 AM") so the
        // name is what shows, like Google; taller ones: time, then title.
        const one = hPx < 40;
        const inner = one ? `${esc(evTitle(e))}<span class="tm">, ${fmtT(e.s)}</span>` : `<span class="tt">${esc(evTitle(e))}</span><span class="tm2">${fmtT(e.s)} – ${fmtT(e.e)}</span>`;
        grid += `<div class="cal-ev${one ? ' one' : ''}${e.booking ? ' bk' : ''}${e.booking?.kind === 'gym' ? ' gym' : ''}${e.canceled ? ' canceled' : ''}" data-ev="${i}" style="top:${topCss(x.s0 - dayFrom)};height:${hCss(x.e0 - x.s0)};left:${left};right:auto;width:${width};z-index:${1 + x.depth * 10 + x.col}${evStyle(e)}"><div class="cal-ev-in${acts ? ' has-acts' : ''}">${inner}</div>${acts}</div>`;
      }
      if (s.pick && sameDay(s.pick, d) && (!c.who || c.who === s.bookOn)) {
        const mins = +$('spDur').value;
        grid += `<div class="cal-ev pick" style="top:${topCss(s.pick - dayFrom)};height:${hCss(mins * 60000)}"><b>${fmtT(s.pick)} – ${fmtT(new Date(+s.pick + mins * 60000))}</b>${esc(contactName())}</div>`;
      }
      if (sameDay(d, today) && today > dayFrom && today < dayTo) grid += `<div class="cal-now" style="top:${topCss(today - dayFrom)}"></div>`;
      grid += '</div>';
    }
    body.innerHTML = headOut + grid + '</div>';
    // Opening on a range that holds today lands on the current time (an hour
    // of context above it) instead of 8am; other weeks/days still open at 8am.
    if (scrollToMorning) {
      const nowH = today.getHours() + today.getMinutes() / 60;
      const showsToday = days.some(d => sameDay(d, today));
      const startH = showsToday ? Math.max(HOUR_FROM, Math.min(HOUR_TO - 1, nowH - 1)) : 8;
      body.scrollTop = (startH - HOUR_FROM) * (60 / SLOT_MIN) * slotPx;
    }
  }
  function showConfirm() {
    const box = $('spConfirm');
    if (!s.pick) { box.classList.remove('show'); return; }
    const mins = +$('spDur').value;
    const et = s.cals.find(e => e.id === $('spCal').value);
    const onList = (s.whos || []).map(person).filter(x => x.kind !== 'extra');
    if (onList.length && !onList.some(x => x.id === s.bookOn)) s.bookOn = onList[0].id;
    const onHtml = onList.length > 1
      ? `<select class="pra-select" id="spOn" style="margin-top:4px;max-width:100%">${onList.map(p => `<option value="${esc(p.id)}"${p.id === s.bookOn ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>`
      : onList.length ? esc(onList[0].name) : '<span style="color:#ff4d3d">Turn on a team member\'s calendar to book</span>';
    const when = `${s.pick.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}, ${fmtT(s.pick)} – ${fmtT(new Date(+s.pick + mins * 60000))}`;
    $('spConfirmHead').textContent = s.resched ? 'Move this booking?' : 'Book this time?';
    $('spConfirmText').innerHTML = `
      <div class="sp-modal-row"><span class="k">Who</span><b>${esc(contactName() || s.contact?.email || '')}</b></div>
      <div class="sp-modal-row"><span class="k">${s.resched ? 'New time' : 'When'}</span><b class="g">${esc(when)}</b></div>
      ${s.resched ? `<div class="sp-modal-row"><span class="k">Was</span>${esc(fmtWhen(new Date(s.resched.startAt), s.resched.endAt ? new Date(s.resched.endAt) : null))}</div>` : ''}
      <div class="sp-modal-row"><span class="k">Calendar</span>${esc(et?.name || 'consult')}</div>
      <div class="sp-modal-row"><span class="k">On whose calendar</span>${onHtml}</div>
      <div class="sp-modal-row"><span class="k">Their timezone${tzSrcHtml()}</span>${tzState.tz ? esc(tzName(tzState.tz) + ' · ' + tzAbbr(tzState.tz)) : 'Looking up…'}</div>
      <div class="sp-modal-row"><span class="k">Their time</span><b class="t" id="spTheirTime">${tzState.tz ? esc(theirWhen(s.pick, new Date(+s.pick + mins * 60000), tzState.tz)) : '…'}</b></div>`;
    const onSel = $('spOn'); if (onSel) onSel.onchange = () => { s.bookOn = onSel.value; };
    ensureTz(s.resched ? 'b:' + s.resched.bookingId : 'c:' + (s.contact?.id || ''), s.resched ? { bookingId: s.resched.bookingId } : { contactId: s.contact?.id || '', eventTypeId: $('spCal').value }, () => { if (s.pick) showConfirm(); });
    $('spConfirmBook').disabled = false;
    $('spConfirmBook').onclick = book;
    $('spConfirmCancel').style.display = '';
    $('spConfirmBook').textContent = s.resched ? 'Reschedule' : 'Book';
    box.classList.add('show');
  }
  const fmtWhen = (a, b) => `${a.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}, ${fmtT(a)}${b ? ' – ' + fmtT(b) : ''}`;
  const evTitle = (e) => e.booking ? (`${e.booking.first} ${e.booking.last}`.trim() || e.booking.email || 'Booking') : String(e.title || '').replace(/^GYM 90 MINUTE TRAINING BLOCK\s*[—–-]\s*/i, '') || e.title;
  // Google's own event color when one is set (border = gym pink / online green for CRM bookings).
  const mixHex = (hex, t) => { const n = parseInt(String(hex).slice(1), 16); if (isNaN(n)) return hex; const base = [17, 19, 24]; const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v, k) => Math.round(base[k] + (v - base[k]) * t)); return '#' + c.map(v => v.toString(16).padStart(2, '0')).join(''); };
  // Pink edge = gym consults only (gym bookings, or a Google event called
  // "Gym consult..."), not personal gym stuff.
  const isGymEv = (e) => e.booking ? e.booking.kind === 'gym' : /gym\s*consult/i.test(e.title || '');
  // Person color fill; CRM bookings keep their green (online call) / pink
  // (gym consult) left edge from the .bk class.
  const evStyle = (e) => { const c = e.color || e.ownerColor; return c ? `;background:${mixHex(c, e.color ? .42 : (e.ownerMix || .42))}${e.booking ? '' : `;border-left-color:${isGymEv(e) ? '#ff4fa3' : c}`}` : ''; };
  const RESCHED_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.6-4.5L4 8"/><path d="M4 3v5h5"/><path d="M4 13a8 8 0 0 0 14.6 4.5L20 16"/><path d="M20 21v-5h-5"/></svg>';
  // Google-style layout. Overlapping events that start within 30 min of
  // each other form a group and share the width (col / n). An event that
  // starts 30+ min into another one opens a new group one level deeper
  // (depth -> indent), drawn on top.
  const NEST_MS = 30 * 60000;
  function layoutOverlaps(evs) {
    evs.sort((a, b) => a.s0 - b.s0 || b.e0 - a.e0);
    const groups = [];
    for (const x of evs) {
      let g = null;
      for (let k = groups.length - 1; k >= 0; k--) {
        const G = groups[k];
        if (x.s0 - G.start >= NEST_MS) break;
        if (G.items.some(y => y.e0 > x.s0)) { g = G; break; }
      }
      if (!g) {
        let d = -1;
        for (const G of groups) for (const y of G.items) if (y.e0 > x.s0) d = Math.max(d, y.depth);
        g = { start: x.s0, depth: d + 1, items: [] };
        groups.push(g);
      }
      x.depth = g.depth; g.items.push(x);
    }
    for (const G of groups) {
      const colsEnd = [];
      for (const x of G.items) {
        let c = colsEnd.findIndex(end => end <= x.s0);
        if (c < 0) { c = colsEnd.length; colsEnd.push(0); }
        colsEnd[c] = x.e0; x.col = c;
      }
      for (const x of G.items) x.n = colsEnd.length;
    }
  }

  // ── Event details: tap any event ──────────────────────────────────────
  function hideDetail() { $('spDetail').classList.remove('show'); s.detail = null; }
  function showDetail(ev) {
    if (!ev) return;
    s.detail = ev;
    const b = ev.booking;
    const when = ev.allDay ? ev.s.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' }) + ' · all day' : fmtWhen(ev.s, ev.e);
    const strip = (h) => String(h || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
    let html = `<div class="sp-modal-h"><span>${esc(b ? (`${b.first} ${b.last}`.trim() || ev.title) : ev.title)}</span><button type="button" class="sp-close" data-d="x" title="Close" style="display:block">&times;</button></div>
      <div class="sp-modal-row"><span class="k">When</span><b class="g">${esc(when)}</b></div>${ev.canceled ? `<div class="sp-modal-row"><span class="k">Canceled</span>${esc(ev.canceledAt ? new Date(ev.canceledAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Yes')}</div>` : ''}`;
    if (b) {
      const canEnroll = !!window.EnrollPopup && b.contactId;
      html = html.replace('</div>', `</div><div class="sp-modal-btns top one-line">${canEnroll ? '<button type="button" class="pra-btn pra-btn-ghost pra-btn-sm sp-enroll" data-d="enroll">Enroll</button>' : ''}${ev.canceled ? '' : '<button type="button" class="pra-btn pra-btn-sm" data-d="resched">Reschedule</button><button type="button" class="pra-btn pra-btn-ghost pra-btn-sm danger" data-d="cancel">Cancel</button>'}</div>`);
      html += `<div class="sp-modal-row"><span class="k">Calendar</span>${esc(b.eventName || ev.title)}${b.source === 'staff' ? ' · booked by staff' : ''}</div>
        ${b.email || b.phone ? `<div class="sp-modal-row"><span class="k">Contact</span><div class="sp-contact">${b.email ? `<a href="mailto:${esc(b.email)}" data-d="email">${esc(b.email)}</a>` : ''}${b.phone ? `<button type="button" class="sp-sms" data-d="sms"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>SMS</button><a href="tel:${esc(String(b.phone).replace(/[^\d+]/g, ''))}" data-d="call">${esc(b.phone)}</a>` : ''}</div>${window.FlipSideActions && b.contactId ? `<div class="sp-fs fs-pills"><button type="button" class="zoom-pill" data-d="fsopen">FlipSide</button><button type="button" class="zoom-pill" data-d="fssend">Send FlipSide</button></div>` : ''}</div>` : ''}
        ${b.contactStatus ? `<div class="sp-modal-row"><span class="k">Status</span>${esc(b.contactStatus)}</div>` : ''}
        ${b.notes ? `<div class="sp-modal-row"><span class="k">Notes</span><span style="white-space:pre-wrap;font-weight:400">${esc(b.notes)}</span></div>` : ''}
        <div class="sp-app"><span class="k" style="color:var(--pra-dim);font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;font-weight:700">Application</span>
          ${b.application?.length ? b.application.map(x => `<div class="q">${esc(String(x.q).trim())}</div><div class="a">${esc(String(x.a).trim())}</div>`).join('') : '<div class="pra-muted" style="font-size:.82rem;margin-top:6px">No application on file.</div>'}
        </div>`;
    } else {
      if (ev.location) html += `<div class="sp-modal-row"><span class="k">Where</span>${esc(ev.location)}</div>`;
      if (ev.description) html += `<div class="sp-modal-row"><span class="k">Details</span><span style="white-space:pre-wrap">${esc(strip(ev.description))}</span></div>`;
      if (ev.crmManual) html = html.replace('</div>', `</div><div class="sp-modal-btns top"><button type="button" class="pra-btn pra-btn-ghost pra-btn-sm danger" data-d="delmanual">Delete event</button></div>`);
      html += `<div class="pra-muted" style="font-size:.76rem;margin-top:12px">${ev.crmManual ? 'Manual event made in the CRM' : 'Google Calendar event (not a CRM booking)'} · ${esc(person(ev.owner).name)}</div>`;
    }
    $('spDetailBox').innerHTML = html;
    $('spDetail').classList.add('show');
  }
  async function deleteManual(ev) {
    if (!confirm(`Delete "${ev.title}" on ${fmtWhen(ev.s, ev.e)}?`)) return;
    const r = await apiFetch('/api/scheduling/admin/manual-event/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ calendarUserId: ev.owner, eventId: ev.id }) }).catch(() => null);
    const d = r ? await r.json().catch(() => ({})) : {};
    if (!r || !r.ok) return toast(d.error || 'Could not delete the event', true);
    toast('Event deleted');
    s.events = s.events.filter(x => x !== ev); renderCal(false); loadCal(false);
  }

  // ── New event (Calendar page, 2026-11-28): tap a spot -> pick a booking
  // calendar + lead, or a manual event; time and length editable. ─────────
  const pad2 = (n) => String(n).padStart(2, '0');
  const nw = { contact: null, results: [], idx: -1, seq: 0, timer: null };
  function openNew(start) {
    nw.contact = null; nw.results = [];
    const box = $('spNewBox');
    const durs = [15, 30, 45, 60, 90, 120];
    box.innerHTML = `
      <div class="sp-modal-h"><span>New event</span><button type="button" class="sp-close" data-n="x" title="Close" style="display:block">&times;</button></div>
      <div class="sp-field"><span class="k">Type</span><select class="pra-select" id="spNType">${s.cals.map(e => `<option value="${esc(e.id)}">${esc(e.name || e.slug)}</option>`).join('')}<option value="manual">Manual event</option></select></div>
      <div class="sp-field" id="spNLeadRow"><span class="k">Who</span>
        <div class="sp-search" id="spNWrap"><input class="pra-input" id="spNSearch" placeholder="Search name, email or phone…" autocomplete="off"/><button type="button" class="sp-clear" id="spNClear" title="Clear">&times;</button><div class="sp-results" id="spNResults"></div></div></div>
      <div class="sp-field" id="spNTitleRow"><span class="k">Title</span><input class="pra-input" id="spNTitle" placeholder="What is it?" maxlength="200"/></div>
      <div class="sp-field" id="spNNotesRow"><span class="k">Notes</span><textarea class="pra-input" id="spNNotes" rows="2" placeholder="Optional"></textarea></div>
      <div class="sp-field-row">
        <div class="sp-field"><span class="k">Date</span><input type="date" class="pra-input" id="spNDate" value="${start.getFullYear()}-${pad2(start.getMonth() + 1)}-${pad2(start.getDate())}"/></div>
        <div class="sp-field"><span class="k">Time</span><input type="time" step="300" class="pra-input" id="spNTime" value="${pad2(start.getHours())}:${pad2(start.getMinutes())}"/></div>
        <div class="sp-field" style="flex:.8"><span class="k">Length</span><select class="pra-select" id="spNDur">${durs.map(m => `<option value="${m}">${m} min</option>`).join('')}</select></div>
      </div>
      <div class="sp-field-row" id="spNTzRow" style="display:none">
        <div class="sp-field"><span class="k">Their timezone<span id="spNTzSrc"></span></span><div id="spNTz" style="font-size:.88rem;padding-top:6px"></div></div>
        <div class="sp-field"><span class="k">Their time</span><b class="t" id="spNTheirTime" style="font-size:.88rem;padding-top:6px"></b></div>
      </div>
      <div class="sp-field"><span class="k">On whose calendar</span><select class="pra-select" id="spNOn"></select></div>
      <div class="sp-field"><span class="k">Invite</span><input class="pra-input" id="spNInvite" type="text" inputmode="email" autocomplete="off" placeholder="Email addresses, comma separated (optional)"/></div>
      <div class="sp-modal-btns"><button type="button" class="pra-btn pra-btn-ghost pra-btn-sm" data-n="x">Cancel</button><button type="button" class="pra-btn pra-btn-sm" id="spNGo">Book</button></div>`;
    $('spNType').onchange = () => { syncNew(true); paintNewTz(); };
    $('spNDate').onchange = $('spNDate').oninput = paintNewTz;
    $('spNTime').onchange = $('spNTime').oninput = paintNewTz;
    $('spNDur').addEventListener('change', paintNewTz);
    $('spNOn').onchange = () => { s.bookOn = $('spNOn').value; };
    const inp = $('spNSearch'), res = $('spNResults');
    inp.oninput = () => { if (nw.contact) { nw.contact = null; $('spNWrap').classList.remove('picked'); } clearTimeout(nw.timer); nw.timer = setTimeout(newSearch, 220); };
    inp.onkeydown = (e) => {
      if (!res.classList.contains('show')) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); nw.idx = Math.max(0, Math.min(nw.results.length - 1, nw.idx + (e.key === 'ArrowDown' ? 1 : -1))); paintNew(); }
      else if (e.key === 'Enter' && nw.results[nw.idx]) { e.preventDefault(); pickNew(nw.results[nw.idx]); }
    };
    res.onmousedown = (e) => { const el = e.target.closest('[data-res]'); if (el) { e.preventDefault(); pickNew(nw.results[+el.dataset.res]); } };
    $('spNClear').onclick = () => { nw.contact = null; inp.value = ''; $('spNWrap').classList.remove('picked'); paintNewTz(); inp.focus(); };
    box.onclick = (e) => { if (e.target.closest('[data-n="x"]')) closeNew(); if (!e.target.closest('#spNWrap')) res.classList.remove('show'); };
    $('spNGo').onclick = createNew;
    $('spNew').onmousedown = (e) => { if (e.target.id === 'spNew') closeNew(); };
    syncNew(true);
    $('spNew').classList.add('show');
    setTimeout(() => inp.focus(), 30);
  }
  function closeNew() { $('spNew').classList.remove('show'); }
  function paintNewTz(keepSelect) {
    const row = $('spNTzRow'); if (!row) return;
    const show = $('spNType').value !== 'manual' && !!nw.contact;
    row.style.display = show ? '' : 'none';
    if (!show) return;
    $('spNTzSrc').innerHTML = tzSrcHtml();
    if (!tzState.tz) { $('spNTz').textContent = 'Looking up…'; $('spNTheirTime').textContent = '…'; return; }
    $('spNTz').textContent = tzName(tzState.tz) + ' · ' + tzAbbr(tzState.tz);
    const start = new Date(`${$('spNDate').value}T${$('spNTime').value}`);
    $('spNTheirTime').textContent = isNaN(start) ? '' : theirWhen(start, new Date(+start + (+$('spNDur').value) * 60000), tzState.tz);
  }
  function syncNew(setDur) {
    const manual = $('spNType').value === 'manual';
    $('spNLeadRow').style.display = manual ? 'none' : '';
    $('spNTitleRow').style.display = manual ? '' : 'none';
    $('spNNotesRow').style.display = manual ? '' : 'none';
    $('spNGo').textContent = manual ? 'Create' : 'Book';
    if (setDur) {
      const et = s.cals.find(e => e.id === $('spNType').value);
      const m = String(manual ? 30 : (et?.durationMinutes || 30)), dur = $('spNDur');
      if (![...dur.options].some(o => o.value === m)) dur.insertAdjacentHTML('beforeend', `<option value="${m}">${m} min</option>`);
      dur.value = m;
    }
    // Bookings go on CRM users only; manual events on any calendar shown.
    const list = (s.whos || []).map(person).filter(x => manual || x.kind !== 'extra');
    const on = $('spNOn');
    on.innerHTML = list.length ? list.map(x => `<option value="${esc(x.id)}"${x.id === s.bookOn ? ' selected' : ''}>${esc(x.name)}</option>`).join('') : '<option value="">Turn on a team member\'s calendar</option>';
  }
  async function newSearch() {
    const q = $('spNSearch').value.trim(), box = $('spNResults');
    if (!q) { box.classList.remove('show'); return; }
    const seq = ++nw.seq;
    box.innerHTML = '<div class="sp-res-empty">Searching…</div>'; box.classList.add('show');
    try {
      const d = await (await apiFetch('/api/inbox/conversations?' + new URLSearchParams({ filter: 'everyContact', search: q, limit: 12, offset: 0 }))).json();
      if (seq !== nw.seq) return;
      const seen = new Set();
      nw.results = (d.conversations || []).filter(c => c.contactId && !seen.has(c.contactId) && seen.add(c.contactId));
      nw.idx = nw.results.length ? 0 : -1;
      paintNew();
    } catch { if (seq === nw.seq) box.innerHTML = '<div class="sp-res-empty">Could not search.</div>'; }
  }
  function paintNew() {
    const box = $('spNResults');
    if (!nw.results.length) { box.innerHTML = '<div class="sp-res-empty">No matches.</div>'; return; }
    box.innerHTML = nw.results.map((c, i) => {
      const ct = c.contact || {};
      const name = `${ct.first || ''} ${ct.last || ''}`.trim() || c.displayName || '(no name)';
      return `<div class="sp-res${i === nw.idx ? ' on' : ''}" data-res="${i}"><b>${esc(name)}</b>${ct.programType ? `<span class="sp-res-tag">${esc(ct.programType)}</span>` : ''}${ct.status ? `<span class="sp-res-tag">${esc(ct.status)}</span>` : ''}<span class="sp-res-sub">${esc([ct.email, ct.phone].filter(Boolean).join(' · ') || 'No email or phone')}</span></div>`;
    }).join('');
  }
  function pickNew(c) {
    const ct = { ...(c.contact || {}), id: c.contactId };
    nw.contact = ct;
    $('spNResults').classList.remove('show');
    $('spNSearch').value = `${ct.first || ''} ${ct.last || ''}`.trim() || ct.email || '';
    $('spNWrap').classList.add('picked');
    // A gym lead defaults to the gym calendar, an online lead to online.
    const want = /gym/i.test(ct.programType || ''), cur = s.cals.find(e => e.id === $('spNType').value);
    if (ct.programType && cur && isGymCal(cur) !== want) { const et = s.cals.find(e => isGymCal(e) === want); if (et) { $('spNType').value = et.id; syncNew(true); } }
    tzState.key = '';
    ensureTz('c:' + ct.id, { contactId: ct.id, eventTypeId: $('spNType').value }, () => paintNewTz());
    paintNewTz();
  }
  async function createNew() {
    const manual = $('spNType').value === 'manual';
    const start = new Date(`${$('spNDate').value}T${$('spNTime').value}`);
    const mins = +$('spNDur').value, on = $('spNOn').value;
    if (isNaN(start)) return toast('Pick a date and time', true);
    if (start < new Date(Date.now() - 60000)) return toast('That time has already passed', true);
    if (!on) return toast("Turn on a team member's calendar first", true);
    if (!manual && !nw.contact) { $('spNSearch').focus(); return toast("Search for who you're booking", true); }
    const title = $('spNTitle').value.trim();
    if (manual && !title) { $('spNTitle').focus(); return toast('Give the event a title', true); }
    // Invitees get a Google Calendar invite (any event type).
    const invites = $('spNInvite').value.split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);
    const bad = invites.find(x => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x));
    if (bad) { $('spNInvite').focus(); return toast(`"${bad}" isn't an email address`, true); }
    const btn = $('spNGo'); btn.disabled = true; btn.textContent = manual ? 'Creating…' : 'Booking…';
    const r = await apiFetch(manual ? '/api/scheduling/admin/manual-event' : '/api/scheduling/admin/bookings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(manual
      ? { calendarUserId: on, title, startAt: start.toISOString(), durationMinutes: mins, description: $('spNNotes').value, inviteEmails: invites }
      : { contactId: nw.contact.id, eventTypeId: $('spNType').value, startAt: start.toISOString(), durationMinutes: mins, calendarUserId: on, inviteEmails: invites }) }).catch(() => null);
    const d = r ? await r.json().catch(() => ({})) : {};
    btn.disabled = false;
    if (!r || !r.ok) { syncNew(false); return toast(d.error || (manual ? 'Could not create the event' : 'Could not book'), true); }
    s.bookOn = on;
    const who = manual ? title : (`${nw.contact.first || ''} ${nw.contact.last || ''}`.trim() || nw.contact.email || '');
    $('spNewBox').innerHTML = `<div class="sp-done"><div class="tick">&#10003;</div><b>${manual ? 'Event created' : 'Booked'}</b><div class="sp-modal-row">${esc(who)} · ${esc(fmtWhen(start, new Date(+start + mins * 60000)))}</div><div class="pra-muted" style="font-size:.78rem">${manual ? 'On ' + esc(person(on).name) : 'Confirmation and reminders go out like a normal booking.'}${invites.length ? `<br>Invited: ${esc(invites.join(', '))}` : ''}</div></div><div class="sp-modal-btns" style="justify-content:center"><button type="button" class="pra-btn pra-btn-sm" data-n="x">Done</button></div>`;
    loadCal(false); setTimeout(() => loadCal(false), 4000); setTimeout(() => loadCal(false), 12000);
  }

  async function cancelBooking(ev) {
    const b = ev?.booking;
    if (!b) return;
    const name = `${b.first} ${b.last}`.trim() || 'this';
    if (!confirm(`Cancel ${name}'s ${b.eventName || 'consult'} on ${fmtWhen(ev.s, ev.e)}? It stays on the calendar crossed out, the time opens up again, and they are notified per that calendar's cancellation settings.`)) return;
    const r = await apiFetch(`/api/scheduling/admin/bookings/${encodeURIComponent(b.bookingId)}/cancel`, { method: 'POST' }).catch(() => null);
    if (!r || !r.ok) return toast('Could not cancel the booking', true);
    toast('Booking canceled');
    ev.canceled = true; ev.canceledAt = new Date().toISOString(); renderCal(false);
    loadCal(false);
    if (!s.page) s.onDone?.(true);
  }
  async function startResched(ev) {
    const b = ev?.booking;
    if (!b) return;
    let ct = null;
    if (b.contactId) { const r = await apiFetch('/api/contacts/' + encodeURIComponent(b.contactId)).catch(() => null); if (r && r.ok) ct = (await r.json()).contact; }
    s.contact = ct || { id: b.contactId, first: b.first, last: b.last, email: b.email, phone: b.phone };
    s.resched = { bookingId: b.bookingId, eventTypeId: b.eventTypeId, startAt: b.startAt, endAt: b.endAt, hostUserId: b.hostUserId };
    if (b.hostUserId && s.whos.includes(b.hostUserId)) s.bookOn = b.hostUserId;
    const sel = $('spCal');
    if ([...sel.options].some(o => o.value === b.eventTypeId)) sel.value = b.eventTypeId;
    sel.disabled = true;
    const mins = b.endAt ? Math.round((Date.parse(b.endAt) - Date.parse(b.startAt)) / 60000) : 0;
    const dur = $('spDur');
    if (mins > 0) { if (![...dur.options].some(o => o.value === String(mins))) dur.insertAdjacentHTML('beforeend', `<option value="${mins}">${mins} min</option>`); dur.value = String(mins); }
    if (s.page) {
      root.classList.add('resched');
      $('spSearchWrap').classList.add('picked');
      $('spSearch').value = `Moving: ${contactName()}`;
      $('spTitle').textContent = `Was ${fmtWhen(ev.s, ev.e)} · tap the new time`;
    }
    toast(`Tap the new time for ${contactName() || 'them'}`);
    s.pick = null; showConfirm(); renderCal(false);
  }
  async function book() {
    const btn = $('spConfirmBook');
    btn.disabled = true; btn.textContent = s.resched ? 'Rescheduling…' : 'Booking…';
    const url = s.resched ? `/api/scheduling/admin/bookings/${encodeURIComponent(s.resched.bookingId)}/reschedule` : '/api/scheduling/admin/bookings';
    const r = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      contactId: s.contact.id, eventTypeId: $('spCal').value,
      startAt: s.pick.toISOString(), durationMinutes: +$('spDur').value, calendarUserId: s.bookOn || s.whos?.[0] || undefined,
    }) }).catch(() => null);
    btn.disabled = false; btn.textContent = s.resched ? 'Reschedule' : 'Book';
    const d = r ? await r.json().catch(() => ({})) : {};
    if (!r || !r.ok) { $('spConfirmBook').textContent = s.resched ? 'Reschedule' : 'Book'; return toast(d.error || 'Could not book', true); }
    toast(s.resched ? 'Rescheduled' : 'Booked');
    if (s.page) {
      // Clear "it saved" moment: a check + what was booked, then the real
      // event loads into the calendar (the Google event lands a few seconds later).
      const mins = +$('spDur').value;
      $('spConfirmHead').textContent = '';
      $('spConfirmText').innerHTML = `<div class="sp-done"><div class="tick">&#10003;</div><b>${s.resched ? 'Rescheduled' : 'Booked'}</b><div class="sp-modal-row">${esc(contactName())} · ${esc(fmtWhen(s.pick, new Date(+s.pick + mins * 60000)))}</div><div class="pra-muted" style="font-size:.78rem">Confirmation and reminders go out like a normal booking.</div></div>`;
      $('spConfirmCancel').style.display = 'none';
      $('spConfirmBook').textContent = 'Done';
      $('spConfirmBook').onclick = () => { $('spConfirmBook').onclick = book; setContact(null); };
      loadCal(false); setTimeout(() => loadCal(false), 4000); setTimeout(() => loadCal(false), 12000);
      return;
    }
    close(true);
  }
  function close(changed) {
    if (!root) return;
    root.classList.remove('show');
    $('spConfirm').classList.remove('show');
    hideDetail(); $('spNew')?.classList.remove('show');
    s.pick = null;
    document.body.style.overflow = '';
    const cb = s.onDone; s.onDone = null;
    cb?.(!!changed);
  }

  window.SchedulePopup = { open, close, mountPage };
})();

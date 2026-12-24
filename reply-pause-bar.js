// "Pause when they reply" switch at the top of Email Automations and SMS
// Sequences (Lee, 2026-12-24: "a visual setting at the top of the entire
// email automations area (not per automation) and same for sms sequences
// that's clear and easy to see"). One switch per page, for every automation
// / sequence on it. Backend: reply_pause.js + /api/integrations/compliance.
(function () {
  const el = document.getElementById('replyPauseBar');
  if (!el) return;
  const kind = el.dataset.kind === 'sequences' ? 'Sequences' : 'Automations';
  const what = kind === 'Sequences' ? 'their sequence texts' : 'their automation emails';
  const css = document.createElement('style');
  css.textContent = `
    .rp-bar { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; margin: 0 0 14px; padding: 12px 16px; border-radius: 12px; border: 1px solid rgba(255,181,71,.45); background: rgba(255,181,71,.07); }
    .rp-bar.off { border-color: var(--pra-border); background: var(--pra-panel); }
    .rp-switch { width: 44px; height: 24px; border-radius: 14px; background: var(--pra-border); position: relative; cursor: pointer; border: none; flex-shrink: 0; padding: 0; }
    .rp-switch.on { background: #ffb547; }
    .rp-switch::after { content: ''; position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%; background: #fff; transition: transform .15s; }
    .rp-switch.on::after { transform: translateX(20px); }
    .rp-text { flex: 1; min-width: 220px; }
    .rp-title { font-weight: 700; font-size: .95rem; }
    .rp-title b { color: #ffb547; }
    .rp-bar.off .rp-title b { color: var(--pra-dim); }
    .rp-sub { font-size: .78rem; color: var(--pra-dim); margin-top: 2px; line-height: 1.35; }
    .rp-wait { display: flex; align-items: center; gap: 6px; font-size: .82rem; color: var(--pra-dim); white-space: nowrap; }
    .rp-wait input { width: 62px; padding: 6px 8px; }
    .rp-wait select { padding: 6px 8px; }
    .rp-bar.off .rp-wait { opacity: .45; }
    .rp-msg { font-size: .74rem; color: var(--pra-dim); min-width: 40px; }`;
  document.head.appendChild(css);
  el.innerHTML = `<div class="rp-bar off">
    <button type="button" class="rp-switch" aria-label="Pause when they reply"></button>
    <div class="rp-text">
      <div class="rp-title">Pause when they reply: <b>OFF</b></div>
      <div class="rp-sub">When someone texts or emails in, ${what} stop so you can answer them yourself. Every reply you send them restarts the wait. Then they pick up right where they left off. Booking reminders and "If they reply" branches keep going.</div>
    </div>
    <div class="rp-wait">Start again after <input class="pra-input" type="number" min="1" step="1"/> <select class="pra-select"><option value="hours">hours</option><option value="days">days</option></select></div>
    <span class="rp-msg"></span>
  </div>`;
  const bar = el.querySelector('.rp-bar'), sw = el.querySelector('.rp-switch'), num = el.querySelector('input'), unit = el.querySelector('select'), msg = el.querySelector('.rp-msg'), state = el.querySelector('.rp-title b');
  function show(on) { sw.classList.toggle('on', on); bar.classList.toggle('off', !on); state.textContent = on ? 'ON' : 'OFF'; }
  async function save(body) {
    msg.textContent = 'Saving…';
    try {
      const r = await fetch('/api/integrations/compliance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      msg.textContent = r.ok ? 'Saved' : (d.error || 'Could not save');
    } catch { msg.textContent = 'Could not save'; }
    setTimeout(() => { if (msg.textContent === 'Saved') msg.textContent = ''; }, 1800);
  }
  fetch('/api/integrations/compliance').then(r => r.ok ? r.json() : null).then(c => {
    if (!c) return;
    show(!!c['replyPause' + kind + 'Enabled']);
    const h = Number(c['replyPause' + kind + 'Hours']) || 48, days = h % 24 === 0;
    num.value = days ? h / 24 : h; unit.value = days ? 'days' : 'hours';
  });
  sw.onclick = () => { const on = !sw.classList.contains('on'); show(on); save({ ['replyPause' + kind + 'Enabled']: on }); };
  let t = null;
  const saveWait = () => {
    clearTimeout(t);
    t = setTimeout(() => {
      const n = Math.max(1, Math.round(Number(num.value) || 0));
      save({ ['replyPause' + kind + 'Hours']: unit.value === 'days' ? n * 24 : n });
    }, 600);
  };
  num.addEventListener('input', saveWait); unit.addEventListener('change', saveWait);
})();

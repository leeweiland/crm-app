// The "$ = bought low ticket" switch for booking / application notices. Same
// switch in the flow's email step, the calendar editor and the form builder:
// LowTicketToggle.mount(el, { flowId } | { eventTypeId } | { formId }).
(function () {
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const css = `
    .lt-card { background: rgba(57,255,20,.05); border: 1px solid rgba(57,255,20,.35); border-radius: 10px; padding: 14px 16px; }
    .lt-title { font-family: var(--font-primary); font-weight: 700; font-size: .84rem; color: var(--pra-white, #fff); }
    .lt-dollar { color: #39ff14; font-weight: 700; text-shadow: 0 0 6px rgba(57,255,20,.9), 0 0 12px rgba(57,255,20,.5); }
    .lt-row { display: flex; align-items: center; gap: 10px; margin-top: 10px; cursor: pointer; }
    .lt-row > div { min-width: 0; }
    .lt-name { font-size: .8rem; color: var(--pra-white, #fff); }
    .lt-ex { font-size: .74rem; color: var(--pra-dim); overflow-wrap: anywhere; }
    .lt-sw { flex: 0 0 34px; height: 20px; box-sizing: border-box; border-radius: 12px; background: var(--pra-panel-2); border: 1px solid var(--pra-border); position: relative; padding: 0; cursor: pointer; }
    .lt-sw::after { content: ''; position: absolute; width: 14px; height: 14px; border-radius: 50%; background: var(--pra-dim); top: 2px; left: 2px; transition: left .15s, background .15s; }
    .lt-sw.on { border-color: #39ff14; box-shadow: 0 0 8px rgba(57,255,20,.4); }
    .lt-sw.on::after { left: 16px; background: #39ff14; }`;
  const FIRST = /\{\{\s*(?:contact\.)?first\s*\}\}|\{\{\s*payload\.(?:first[ _]?name|first)\s*\}\}/i;
  const LAST = /\{\{\s*(?:contact\.)?last\s*\}\}|\{\{\s*payload\.last[ _]?name\s*\}\}/ig;
  const example = (subject, on) => esc(subject)
    .replace(FIRST, () => (on ? '<span class="lt-dollar">$</span> ' : '') + 'John')
    .replace(LAST, 'Smith').replace(/\s*\{\{[^}]*\}\}/g, '').trim();

  async function mount(el, where) {
    if (!el) return;
    el.innerHTML = '';
    const [key, id] = Object.entries(where)[0] || [];
    if (!id) return;
    const r = await fetch(`/api/flows/low-ticket-mark?${key}=${encodeURIComponent(id)}`).catch(() => null);
    const flows = r?.ok ? (await r.json()).flows : [];
    if (!flows.length) return;
    if (!document.getElementById('ltCss')) {
      const st = document.createElement('style');
      st.id = 'ltCss'; st.textContent = css;
      document.head.appendChild(st);
    }
    const rowHtml = (f, i) => `<div class="lt-row" data-lt="${i}">
      <button type="button" class="lt-sw${f.on ? ' on' : ''}" role="switch" aria-checked="${f.on}" aria-label="Low ticket $ for ${esc(f.name)}"></button>
      <div>${key !== 'flowId' ? `<div class="lt-name">${esc(f.name)}</div>` : ''}<div class="lt-ex">${example(f.subject, f.on)}</div></div>
    </div>`;
    const draw = () => {
      el.innerHTML = `<div class="lt-card">
        <div class="lt-title"><span class="lt-dollar">$</span> next to their name if they bought low ticket</div>
        <div class="lt-ex" style="margin-top:3px">In the subject of the email to you, and the phone notification.</div>
        ${flows.map(rowHtml).join('')}</div>`;
      el.querySelectorAll('[data-lt]').forEach(row => { row.onclick = () => flip(flows[Number(row.dataset.lt)]); });
    };
    const flip = async (f) => {
      f.on = !f.on; draw();
      const res = await fetch('/api/flows/low-ticket-mark', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ flowId: f.id, on: f.on }) }).catch(() => null);
      if (!res?.ok) { f.on = !f.on; draw(); alert('That switch did not save. Try again.'); }
    };
    draw();
  }
  window.LowTicketToggle = { mount };
})();

// Additional emails and phones on a contact (Lee, 2026-12-28): the rows under
// the Email / Phone box in the Inbox contact popup and on the contact page,
// with "+ Add", "Make main" and remove. Emails and texts go to the main one;
// the additional ones still match them (replies, purchases, bookings).
//   const x = ExtraContacts.create({ email: input, phone: input, getContact, saver, onMain, toast });
//   x.render() after the form is filled for a contact.
(function () {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const css = document.createElement('style');
  css.textContent = `
    .xc { margin-top: 6px; display: flex; flex-direction: column; gap: 6px; }
    .xc-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .xc-val { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .86rem; color: var(--pra-white); }
    .xc button { font: 700 .74rem var(--font-primary); border-radius: 8px; border: 1px solid var(--pra-border); background: var(--pra-panel-2); color: var(--pra-white); padding: 5px 9px; cursor: pointer; flex-shrink: 0; }
    .xc button:hover { border-color: var(--pra-blue); }
    .xc button:disabled { opacity: .5; cursor: default; }
    .xc .xc-add { align-self: flex-start; color: var(--pra-blue); }
    .xc input { flex: 1; min-width: 0; }`;
  document.head.appendChild(css);
  const KINDS = { email: { list: 'altEmails', add: 'Add email', type: 'email', ph: 'name@email.com' }, phone: { list: 'altPhones', add: 'Add phone', type: 'tel', ph: '+1 907 555 0100' } };
  function create(o) {
    const boxes = {}, was = {}, open = {};
    const toast = o.toast || (() => {});
    for (const kind of Object.keys(KINDS)) {
      const input = o[kind], field = input.closest('.field');
      boxes[kind] = document.createElement('div'); boxes[kind].className = 'xc';
      field.appendChild(boxes[kind]);
      // Typing over the main one keeps the one it replaced.
      input.addEventListener('change', async () => {
        const c = o.getContact(), old = was[kind], now = input.value.trim();
        was[kind] = now;
        if (!c || !old || !now || old.toLowerCase() === now.toLowerCase()) return;
        await o.saver.flush();
        call(c.id, kind, 'add', old);
      });
      boxes[kind].addEventListener('click', e => {
        const b = e.target.closest('button'), c = o.getContact();
        if (!b || !c) return;
        if (b.dataset.x === 'open') { open[kind] = true; draw(kind); boxes[kind].querySelector('input').focus(); }
        else if (b.dataset.x === 'save') save(kind);
        else run(b, kind, b.dataset.x, b.dataset.v);
      });
      boxes[kind].addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); save(kind); }
        if (e.key === 'Escape') { e.stopPropagation(); open[kind] = false; draw(kind); }
      });
    }
    async function run(btn, kind, action, value) {
      btn.disabled = true;
      const id = o.getContact().id;
      if (action === 'main') await o.saver.flush(); // an unsaved edit must not land on top of the swap
      if (await call(id, kind, action, value)) return;
      btn.disabled = false;
    }
    async function save(kind) {
      const inp = boxes[kind].querySelector('input'), v = inp?.value.trim(), c = o.getContact();
      if (!v || !c) return;
      if (await call(c.id, kind, 'add', v)) { toast('Added'); open[kind] = false; draw(kind); }
    }
    async function call(id, kind, action, value) {
      let r, d = {};
      try { r = await fetch(`/api/contacts/${encodeURIComponent(id)}/identities`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, action, value }) }); d = await r.json(); } catch { /* offline */ }
      if (!r || !r.ok) { toast(d.error || 'Could not save', true); return false; }
      const c = o.getContact();
      if (!c || c.id !== id) return true; // another contact is open by now
      c.altEmails = d.contact.altEmails || []; c.altPhones = d.contact.altPhones || [];
      if (action === 'main') {
        c[kind] = d.contact[kind]; o[kind].value = c[kind] || ''; was[kind] = o[kind].value;
        o.saver.reset(id);
        o.onMain?.(kind);
        toast(kind === 'email' ? 'Main email changed' : 'Main phone changed');
      }
      draw(kind);
      return true;
    }
    function draw(kind) {
      const k = KINDS[kind], c = o.getContact() || {};
      boxes[kind].innerHTML = (c[k.list] || []).map(v => `<div class="xc-row"><span class="xc-val" title="${esc(v)}">${esc(v)}</span><button type="button" data-x="main" data-v="${esc(v)}">Make main</button><button type="button" data-x="remove" data-v="${esc(v)}" title="Remove" aria-label="Remove ${esc(v)}">&times;</button></div>`).join('')
        + (open[kind] ? `<div class="xc-row"><input class="pra-input" type="${k.type}" placeholder="${k.ph}" aria-label="${k.add}"/><button type="button" data-x="save">Save</button></div>`
          : `<button type="button" class="xc-add" data-x="open">+ ${k.add}</button>`);
    }
    return { render() { for (const kind of Object.keys(KINDS)) { open[kind] = false; was[kind] = o[kind].value.trim(); draw(kind); } } };
  }
  window.ExtraContacts = { create };
})();

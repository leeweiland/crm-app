// Settings > Refunds: the words that hand a message to Coach Michael (stored on
// his agent record, same list as his tab) and what gets archived from Lee's
// Gmail. The Gmail part is a picture of two things that live outside the CRM:
// a filter in Gmail and the Apps Script in Desktop/claude/gmail-stop-archiver.
// Change GMAIL below whenever that script's isRefund() / isOptOut() changes.
(function () {
  const panel = document.getElementById('tab-refundwords');
  if (!panel) return;
  const SCRIPT = 'https://script.google.com/home/projects/1JsVOI2wrwwmcFxuy1DOajQkpugzImddhojhga9JSkePb2roWwEAzw6uV/edit';
  const FILTERS = 'https://mail.google.com/mail/u/0/#settings/filters';
  const GMAIL = [
    ['Refund', 'refund, refunds, refunded, refunding. The Gmail filter also catches "refund" in the copied text underneath and in receipts.'],
    ['Money back', '"my money", or claim / use / honor just before "money back" or "guarantee"'],
    ['Return or cancel', '"return it", "cancel it", or return / cancel + the, this, that, my, your + plan, subscription, account, program, protocol, course, product, purchase, order, membership, bundle, add-on'],
    ['Word before cancel', '"Program cancelation", "order canceled"'],
    ['Stop', 'The subject or first line is only "stop"'],
    ['Unsubscribe', '"unsubscribe" in the subject or the first 60 words they typed'],
  ];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const api = (o) => fetch('/api/refund-agent', o).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); return j; });
  const link = (href, text) => `<a href="${href}" target="_blank" rel="noopener" style="color:var(--pra-blue)">${text}</a>`;
  const card = (title, html, id = '') => `<div class="pra-panel optout-card"><div class="optout-card-head"><div class="optout-card-title">${title}</div><div class="pra-muted optout-msg"${id ? ` id="${id}"` : ''} role="status"></div></div>${html}</div>`;
  const cell = (on, t) => `<div class="oo-cell ${on ? 'on' : 'off'}">${t}</div>`;
  const what = (b, t) => `<div class="oo-what"><b>${b}</b>${t}</div>`;
  let words = [], canEdit = false, active = false;

  const chips = () => words.map((w, i) => `<span class="rw-word">${esc(w)}${canEdit ? `<button type="button" data-rw="${i}" aria-label="Remove ${esc(w)}">&times;</button>` : ''}</span>`).join('')
    + (canEdit ? '<input class="pra-input" id="rwNew" placeholder="Add a word" aria-label="Add a word"/>' : '');

  function render() {
    panel.innerHTML = `
      <style>
        .rw-words { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
        .rw-word { display:inline-flex; align-items:center; gap:6px; background:var(--pra-panel-2); border:1px solid var(--pra-border); border-radius:8px; padding:6px 10px; font-size:.84rem; }
        .rw-word button { background:none; border:0; color:var(--pra-dim); font-size:1.05rem; line-height:1; cursor:pointer; padding:2px 4px; }
        .rw-word button:hover { color:var(--pra-red); }
        #rwNew { width:150px; padding:6px 10px; }
        .rw-gmail { display:grid; gap:6px; margin-bottom:12px; }
      </style>
      <div class="pra-h2" style="margin-bottom:6px">Refunds</div>
      <div class="pra-muted" style="font-size:.82rem;margin-bottom:16px">Which messages go to Coach Michael, and which emails leave your Gmail inbox.</div>
      ${card('Where Messages Go', `<div class="oo-map" style="margin:0">
        <div class="oo-head">What comes in</div><div class="oo-head">Michael</div><div class="oo-head">Your Gmail</div>
        ${what('Refund, return or cancel the program', 'From a low-ticket buyer')}${cell(active, active ? 'Answers' : 'Switched off')}${cell(false, 'Archived')}
        ${what('The same words', 'From someone with no low-ticket order')}${cell(false, 'No answer')}${cell(false, 'Archived')}
        ${what('Login or access problem', 'From a low-ticket buyer')}${cell(active, active ? 'Answers' : 'Switched off')}${cell(true, 'Stays')}
        ${what('"Cancel my call"', 'About a call or appointment')}${cell(false, 'Drops it')}${cell(true, 'Stays')}
      </div>`)}
      ${card('Words That Wake Michael Up', `<div class="pra-muted optout-desc">Anywhere in a text, an email or its subject. "refund" also catches refunds and refunded. Same list as ${link('/ai-agent-refunds.html', "Michael's tab")}.</div>
        <div class="rw-words" id="rwWords">${chips()}</div>
        <div class="pra-muted" style="font-size:.78rem;margin-top:12px">Only low-ticket buyers waiting on a reply. Skipped: ENROLLED, BLACKLIST, and anyone already refunded who hasn't bought again.</div>`, 'rwMsg')}
      ${card('What Leaves Your Gmail Inbox', `<div class="pra-muted optout-desc">The whole conversation is archived within about a minute, never deleted. Apart from the "refund" filter, only what they typed counts, not the copy of your email underneath, newsletters or team emails.</div>
        <div class="rw-gmail">${GMAIL.map(([b, t]) => what(b, esc(t))).join('')}</div>
        <div class="pra-muted" style="font-size:.78rem">These can't be changed here, and a word added above doesn't change them. They live in ${link(SCRIPT, 'a Google script')} and ${link(FILTERS, 'your Gmail filter on "refund"')}.</div>`)}`;
  }
  // Saves against the list as it is right now, so a change made in his tab isn't lost.
  async function change(fn) {
    const msg = document.getElementById('rwMsg');
    msg.textContent = 'Saving...';
    try {
      const next = fn([...(await api()).agent.refundConfig.triggerWords]);
      const r = await api({ method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refundConfig: { triggerWords: next } }) });
      words = r.agent.refundConfig.triggerWords;
      document.getElementById('rwWords').innerHTML = chips();
      msg.textContent = 'Saved';
      return true;
    } catch (e) { msg.textContent = e.message; return false; }
  }
  panel.addEventListener('click', e => {
    const b = e.target.closest('[data-rw]'); if (!b) return;
    const w = words[+b.dataset.rw];
    change(list => list.filter(x => x !== w));
  });
  panel.addEventListener('keydown', async e => {
    if (e.target.id !== 'rwNew' || e.key !== 'Enter') return;
    const w = e.target.value.trim(); if (!w) return;
    if (await change(list => list.some(x => x.toLowerCase() === w.toLowerCase()) ? list : [...list, w])) document.getElementById('rwNew').focus();
  });
  document.querySelector('[data-tab="refundwords"]').addEventListener('click', async () => {
    try { const d = await api(); words = d.agent.refundConfig.triggerWords; canEdit = d.canEdit; active = d.agent.active; render(); }
    catch (e) { panel.textContent = e.message; }
  });
})();

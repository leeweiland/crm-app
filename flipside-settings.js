// Settings > FlipSide (Lee, 2026-12-06): what "Send FlipSide" texts and
// emails (the FlipSide link, or the staff member's own Zoom link -- also what
// the student app's Video Call > Zoom > SMS / Email sends), and which email
// footer goes on them. Stored by zoome_backend.js (/api/flipside/settings).
(function () {
  const panel = document.getElementById('tab-flipside');
  if (!panel) return;
  const esc = (s) => { const d = document.createElement('div'); d.textContent = String(s ?? ''); return d.innerHTML; };
  const api = (p, o) => fetch(p, o).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); return j; });
  let data = null, footers = [], loaded = false;

  const field = (label, html, hint) => `<div class="field" style="margin-bottom:12px"><label class="pra-label">${label}</label>${html}${hint ? `<div class="pra-muted" style="font-size:.74rem;margin-top:4px">${hint}</div>` : ''}</div>`;
  const input = (k, v) => `<input class="pra-input" data-k="${k}" type="text" value="${esc(v)}" autocomplete="off" data-1p-ignore data-lpignore="true">`;
  const area = (k, v) => `<textarea class="pra-input" data-k="${k}" rows="4" style="resize:vertical;font-family:inherit">${esc(v)}</textarea>`;

  function render() {
    const s = data.settings, ro = !data.canEdit;
    panel.innerHTML = `
      <div class="pra-h2" style="margin-bottom:6px">FlipSide</div>
      <div class="pra-muted" style="font-size:.82rem;margin-bottom:6px">PRA's own video calls at <a href="https://${esc(data.host)}" target="_blank" rel="noopener" style="color:var(--pra-blue)">${esc(data.host)}</a>. These are the texts and emails the <b>Send FlipSide</b> button sends, and the student app's Video Call &gt; Zoom &gt; SMS / Email.</div>
      <div class="pra-muted" style="font-size:.82rem;margin-bottom:18px">Emails always go out from the staff member who sends them, from their own address (their connected Gmail, otherwise SES as them). Recordings go to the sales call folder set on the Twilio tab.</div>
      ${ro ? '<div class="pra-muted" style="font-size:.82rem;margin-bottom:14px">Only admins can change these.</div>' : ''}
      <div style="max-width:620px">
        <div class="pra-muted" style="font-size:.78rem;margin-bottom:12px">{first} = the lead's first name, {me} = your first name, {link} = the meeting link.</div>
        <div class="pra-label" style="margin-bottom:10px;color:var(--pra-white)">FlipSide link</div>
        ${field('Text', area('flipsideSms', s.flipsideSms))}
        ${field('Email subject', input('flipsideEmailSubject', s.flipsideEmailSubject))}
        ${field('Email', area('flipsideEmailBody', s.flipsideEmailBody))}
        <div class="pra-label" style="margin:22px 0 10px;color:var(--pra-white)">Zoom link</div>
        ${field('Text', area('zoomSms', s.zoomSms))}
        ${field('Email subject', input('zoomEmailSubject', s.zoomEmailSubject))}
        ${field('Email', area('zoomEmailBody', s.zoomEmailBody))}
        <div class="pra-label" style="margin:22px 0 10px;color:var(--pra-white)">Email footer</div>
        ${field('Footer', `<select class="pra-select" data-k="footerTemplateId"><option value="">The sender's own footer</option>${footers.map(f => `<option value="${esc(f.id)}"${f.id === s.footerTemplateId ? ' selected' : ''}>${esc(f.name)}</option>`).join('')}</select>`, 'Footers are made on the Email Theme tab.')}
        ${ro ? '' : `<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px">
          <button class="pra-btn" data-a="save">Save</button>
          <button class="pra-btn pra-btn-ghost" data-a="reset">Reset wording to default</button>
        </div>`}
        <div class="pra-muted" id="fsMsg" style="font-size:.8rem;margin-top:8px;min-height:1em"></div>
      </div>`;
    if (ro) panel.querySelectorAll('[data-k]').forEach(el => { el.disabled = true; });
    const msg = (t, bad) => { const m = panel.querySelector('#fsMsg'); m.textContent = t; m.style.color = bad ? 'var(--pra-red)' : ''; };
    const save = panel.querySelector('[data-a="save"]');
    if (save) save.onclick = async () => {
      const body = {};
      panel.querySelectorAll('[data-k]').forEach(el => { body[el.dataset.k] = el.value; });
      save.disabled = true; msg('Saving...');
      try { data.settings = (await api('/api/flipside/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).settings; msg('Saved'); }
      catch (e) { msg(e.message, true); }
      save.disabled = false;
    };
    const reset = panel.querySelector('[data-a="reset"]');
    if (reset) reset.onclick = () => {
      for (const [k, v] of Object.entries(data.defaults)) { const el = panel.querySelector(`[data-k="${k}"]`); if (el && k !== 'footerTemplateId') el.value = v; }
      msg('Default wording filled in. Save to keep it.');
    };
  }

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const [d, f] = await Promise.all([api('/api/flipside/settings'), api('/api/footer-templates').catch(() => ({ templates: [] }))]);
      data = d; footers = f.templates || [];
      render();
    } catch (e) { loaded = false; panel.innerHTML = `<div style="color:var(--pra-red)">${esc(e.message)}</div>`; }
  }
  const btn = document.querySelector('.tab-btn[data-tab="flipside"]');
  if (btn) btn.addEventListener('click', load);
  if (panel.classList.contains('active') || /[?&#]tab=flipside\b/.test(location.href)) load();
})();

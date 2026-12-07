// Settings > SigNet: SigNet's email + agreement settings (PRA's own
// e-signature app, signet.pacificrimathletics.com), stored in SigNet and
// edited here through signet_backend.js. Left: the settings. Right: a live
// preview of each email SigNet sends (invite / viewed / completed).
(function () {
  const panel = document.getElementById('tab-signet');
  if (!panel) return;
  const esc = (s) => { const d = document.createElement('div'); d.textContent = String(s ?? ''); return d.innerHTML; };
  const api = (p, o) => fetch(p, o).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); return j; });
  let data = null, previewKind = 'invite', loaded = false;

  const field = (label, html, hint) => `<div class="field" style="margin-bottom:12px"><label class="pra-label">${label}</label>${html}${hint ? `<div class="pra-muted" style="font-size:.74rem;margin-top:4px">${hint}</div>` : ''}</div>`;
  const input = (k, v, ph, type = 'text') => `<input class="pra-input" data-k="${k}" type="${type}" value="${esc(v)}" placeholder="${esc(ph || '')}" autocomplete="${type === 'password' ? 'new-password' : 'off'}" data-1p-ignore data-lpignore="true">`;
  const check = (k, v, label) => `<label style="display:flex;gap:8px;align-items:flex-start;font-weight:400;font-size:.86rem;margin:8px 0;cursor:pointer"><input type="checkbox" data-k="${k}"${v ? ' checked' : ''} style="margin-top:3px">${label}</label>`;
  const tplSelect = (k, v) => `<select class="pra-select" data-def="${k}"><option value="">No agreement</option>${data.templates.map(t => `<option value="${esc(t.id)}"${t.id === v ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select>`;

  function render() {
    const s = data.settings, ro = !data.canEdit;
    const d = s.defaults || {};
    panel.innerHTML = `
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:6px">
        <div class="pra-h2">SigNet</div>
        <button class="pra-btn pra-btn-outline pra-btn-sm" data-a="open">Open SigNet</button>
      </div>
      <div class="pra-muted" style="font-size:.82rem;margin-bottom:6px">PRA's own e-signature app at <a href="${esc(data.url)}" target="_blank" rel="noopener" style="color:var(--pra-blue)">${esc(data.url.replace(/^https?:\/\//, ''))}</a>. Agreements go out from Step 3 of the Enroll popup.</div>
      <div style="font-size:.82rem;margin-bottom:18px;color:${s.emailOn ? '#39ff14' : 'var(--pra-red)'}">${s.emailOn ? 'Connected. Email is on.' : 'Connected, but email is off on SigNet (SES keys missing).'}</div>
      ${ro ? '<div class="pra-muted" style="font-size:.82rem;margin-bottom:14px">Only admins can change these.</div>' : ''}
      <div style="display:grid;grid-template-columns:minmax(300px,420px) minmax(0,1fr);gap:28px;align-items:start" id="sgGrid">
        <div>
          <div class="pra-label" style="margin-bottom:10px;color:var(--pra-white)">Email</div>
          ${field('From name', input('fromName', s.fromName, 'Pacific Rim Athletics via SigNet'))}
          ${field('From address', input('fromAddress', s.fromAddress, 'lee@pacificrimathletics.com', 'email'), 'Has to be an address verified in Amazon SES.')}
          ${field('Reply-to (optional)', input('replyTo', s.replyTo, 'same as From', 'email'))}
          ${field('Copies to us', input('copyTo', s.copyTo, 'lee@pacificrimathletics.com, ...'), 'Comma-separated. These get the "viewed" emails and the completed copy.')}
          ${check('copyStaffSigner', s.copyStaffSigner, 'Also copy the PRA staff member who signed')}
          ${check('notifyViewed', s.notifyViewed, 'Email us when the client opens the agreement')}
          ${check('usCopy', s.usCopy, 'Email us the completed copy (PDF attached)')}
          ${check('clientCopy', s.clientCopy, 'Email the client their completed copy (PDF attached)')}
          <div style="height:10px"></div>
          ${field('Invite subject', input('inviteSubject', s.inviteSubject), '{agreement} = the agreement name, {first} / {client} = the client.')}
          ${field('Invite message', `<textarea class="pra-input" data-k="inviteMessage" rows="4" style="resize:vertical;font-family:inherit">${esc(s.inviteMessage)}</textarea>`, 'Shown under PRA staff\'s name in the invite.')}

          <div class="pra-label" style="margin:22px 0 10px;color:var(--pra-white)">Agreements</div>
          <div class="pra-muted" style="font-size:.78rem;margin-bottom:10px">Which agreement the Enroll popup picks.</div>
          ${field('New - Online', tplSelect('new_online', d.new_online))}
          ${field('New - Gym', tplSelect('new_gym', d.new_gym))}
          ${field('Renewal - Online', tplSelect('renewal_online', d.renewal_online))}
          ${field('Renewal - Gym', tplSelect('renewal_gym', d.renewal_gym))}

          <div class="pra-label" style="margin:22px 0 10px;color:var(--pra-white)">SigNet dashboard login</div>
          ${field('New staff password', input('password', '', s.passwordSet ? 'leave blank to keep the current one' : 'set a password', 'password'), 'The password for signing in at ' + esc(data.url.replace(/^https?:\/\//, '')) + '. At least 8 characters.')}

          ${ro ? '' : `<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px">
            <button class="pra-btn" data-a="save">Save</button>
            <button class="pra-btn pra-btn-ghost" data-a="test">Send me a test email</button>
          </div>`}
          <div class="pra-muted" id="sgMsg" style="font-size:.8rem;margin-top:8px;min-height:1em"></div>
        </div>
        <div style="position:sticky;top:10px">
          <div style="display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap">
            ${[['invite', 'Invite to client'], ['viewed', 'Viewed (to us)'], ['completed', 'Completed (to both)']].map(([k, l]) => `<button class="pra-btn pra-btn-sm ${k === previewKind ? '' : 'pra-btn-ghost'}" data-prev="${k}">${l}</button>`).join('')}
          </div>
          <div class="pra-muted" id="sgSubj" style="font-size:.8rem;margin-bottom:6px"></div>
          <iframe id="sgPrev" title="Email preview" style="width:100%;height:720px;border:1px solid var(--pra-border);border-radius:10px;background:#fff"></iframe>
          <div class="pra-muted" style="font-size:.74rem;margin-top:6px">Preview with sample names. Save first to see changes.</div>
        </div>
      </div>`;
    if (window.matchMedia('(max-width: 900px)').matches) panel.querySelector('#sgGrid').style.gridTemplateColumns = '1fr';
    if (ro) panel.querySelectorAll('[data-k],[data-def]').forEach(el => { el.disabled = true; });
    panel.querySelectorAll('[data-prev]').forEach(b => b.onclick = () => { previewKind = b.dataset.prev; panel.querySelectorAll('[data-prev]').forEach(x => x.classList.toggle('pra-btn-ghost', x !== b)); preview(); });
    panel.querySelector('[data-a="open"]').onclick = () => { const go = () => window.SignetPanel.open("/", { title: "SigNet" }); if (window.SignetPanel) return go(); const sc = document.createElement("script"); sc.src = "/signet-panel.js?v=1"; sc.onload = go; document.head.appendChild(sc); };
    const save = panel.querySelector('[data-a="save"]'); if (save) save.onclick = doSave;
    const test = panel.querySelector('[data-a="test"]'); if (test) test.onclick = doTest;
    preview();
  }
  const msg = (t, ok) => { const el = panel.querySelector('#sgMsg'); if (el) { el.textContent = t; el.style.color = ok === false ? 'var(--pra-red)' : ok ? '#39ff14' : ''; } };
  async function preview() {
    try {
      const m = await api('/api/signet/email-preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: previewKind }) });
      panel.querySelector('#sgSubj').innerHTML = `Subject: <b style="color:var(--pra-white)">${esc(m.subject)}</b>`;
      panel.querySelector('#sgPrev').srcdoc = m.html;
    } catch (e) { panel.querySelector('#sgSubj').textContent = e.message; }
  }
  async function doSave() {
    const body = { defaults: {} };
    panel.querySelectorAll('[data-k]').forEach(el => { body[el.dataset.k] = el.type === 'checkbox' ? el.checked : el.value; });
    panel.querySelectorAll('[data-def]').forEach(el => { body.defaults[el.dataset.def] = el.value; });
    if (!body.password) delete body.password;
    msg('Saving...');
    try { data = await api('/api/signet/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); render(); msg('Saved.', true); }
    catch (e) { msg(e.message, false); }
  }
  async function doTest() {
    msg('Sending...');
    try { const j = await api('/api/signet/test-email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: previewKind }) }); msg(`Sent the "${previewKind}" email to ${j.to}.`, true); }
    catch (e) { msg(e.message, false); }
  }
  async function load() {
    if (loaded) return; loaded = true;
    try { data = await api('/api/signet/settings'); render(); }
    catch (e) { loaded = false; panel.innerHTML = `<div class="pra-h2" style="margin-bottom:6px">SigNet</div><div style="color:var(--pra-red);font-size:.86rem">Couldn't reach SigNet: ${esc(e.message)}</div>`; }
  }
  const btn = document.querySelector('.tab-btn[data-tab="signet"]');
  if (btn) btn.addEventListener('click', load);
})();

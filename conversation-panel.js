// conversation-panel.js
// Shared "conversation panel" (message thread + compose bar) -- extracted
// out of inbox.html so contact-detail.html can carry the EXACT same
// functionality (Summary tab, sparkle AI-draft buttons, Reply-To-Email with
// quote preview, Mark Done, Task/Note/Schedule popovers, drag-resize)
// instead of maintaining its own independently-drifted copy. Plain global-
// defining script, same convention as crm-nav.js/inline-edit.js -- NOT an
// ES module, no bundler, loaded via a plain <script src> tag before each
// page's own inline <script>.
//
// window.ConversationPanel.init(container, config) returns an instance
// bound to ONE contactId at a time (see instance.switchContact for the
// inbox case where the same panel gets reused across many conversations).
// See inbox.html/contact-detail.html for the two callers' config objects.
(function () {
  'use strict';

  function escapeHtml(s) { const d = document.createElement('div'); d.textContent = String(s ?? ''); return d.innerHTML; }
  // Same endpoint + mapping reporting.html's Customer Journey view already
  // uses (openJourney()) -- ad/social/email/sms-attributed page visits only
  // (see attributionKeyForVisit in reporting_backend.js; a plain unattributed
  // pageview returns no `key` and is filtered out server-side, same as it
  // already is in Customer Journeys). Never throws on failure -- a contact
  // with no click history, or the request failing, just means no click
  // bubbles, not a broken thread load.
  async function fetchClickItems(contactId) {
    try {
      const r = await fetch('/api/reporting/contact-clicks/' + contactId);
      if (!r.ok) return [];
      const { clicks } = await r.json();
      // Ad clicks show the landing page only (no tracking query string).
      return (clicks || []).map(c => ({ itemType: 'click', at: c.at, title: c.label, path: c.category === 'ad' ? (c.path || c.fullUrl) : (c.fullUrl || c.path), category: c.category, ad: c.ad || null }));
    } catch { return []; }
  }
  function fmtDate(iso) { return iso ? new Date(iso).toLocaleString() : ''; }
  function fmtCreatedDate(iso) { return iso ? new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : ''; }
  // The date a contact FIRST appeared anywhere: the earlier of firstSeenAt (Hyros /
  // Close / ActiveCampaign, filled in by imports and syncs -- a contact created here
  // has none yet, sometimes for weeks) and createdAt (when THIS CRM got them -- for an
  // imported contact that's just the bulk-import day, so it can't be used alone).
  // Mirrors leadDateMs in segments_shared.js, including its Hyros correction: Hyros
  // stamps UTC clock digits with a wrong -09:00 offset.
  function leadDateMs(contact) {
    if (!contact) return null;
    const times = [];
    const fs = contact.firstSeenAt;
    if (fs) {
      const t = contact.source === 'hyros_import' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?-09:00$/.test(fs) ? Date.parse(fs.slice(0, 19) + 'Z') : new Date(fs).getTime();
      if (!isNaN(t)) times.push(t);
    }
    if (contact.createdAt) { const t = new Date(contact.createdAt).getTime(); if (!isNaN(t)) times.push(t); }
    return times.length ? Math.min(...times) : null;
  }
  // The "Since <date>" pill shown beside the owner in every contact header.
  function createdPillHtml(contact) {
    const ms = leadDateMs(contact);
    if (ms == null) return '';
    return `<span class="chat-panel-created" style="white-space:nowrap" title="Earliest date this person appeared in any connected system (Hyros, Close, ActiveCampaign or this CRM)">Since ${fmtCreatedDate(new Date(ms).toISOString())}</span>`;
  }
  // Compact date -- toLocaleString() always includes a time, which reads as
  // noise ("12:00:00 AM") for a task/note that was only ever given a date.
  // Only shows a time when one was actually set (non-midnight).
  function fmtDueCompact(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const dateStr = d.toLocaleDateString();
    return (d.getHours() || d.getMinutes()) ? `${dateStr} ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : dateStr;
  }

  // Four-point sparkle -- AI draft buttons next to Send Email/Send SMS.
  const SPARKLE_ICON = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2c.6 5.4 2.2 7 7.6 7.6-5.4.6-7 2.2-7.6 7.6-.6-5.4-2.2-7-7.6-7.6C9.8 9 11.4 7.4 12 2Z"/><path d="M19 17c.25 1.9.85 2.5 2.75 2.75C19.85 20 19.25 20.6 19 22.5c-.25-1.9-.85-2.5-2.75-2.75C18.15 19.5 18.75 18.9 19 17Z"/></svg>';
  const COPY_ICON = '<svg viewBox="0 0 24 24" fill="none"><rect x="8" y="8" width="12" height="12" rx="2" stroke="currentColor" stroke-width="1.8"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" stroke="currentColor" stroke-width="1.8"/></svg>';
  const COMPOSE_SEND_ICON = '<svg viewBox="0 0 24 24" fill="none" width="17" height="17"><path d="M3.4 20.4l17.45-8.4a.6.6 0 0 0 0-1.08L3.4 2.52a.6.6 0 0 0-.85.66l2.17 7.02a.6.6 0 0 0 .49.42l8.9 1.3-8.9 1.3a.6.6 0 0 0-.49.42l-2.17 7.1a.6.6 0 0 0 .85.66z" fill="currentColor"/></svg>';
  const SEND_ICON = '<svg viewBox="0 0 24 24" fill="none" width="16" height="16"><path d="M4 12 20 4l-4.5 16-3.5-6.5L4 12Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="m12 13.5 3.5-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const PAPERCLIP_ICON = '<svg viewBox="0 0 24 24" fill="none" width="16" height="16"><path d="M20 11.5 12.2 19.3a5 5 0 0 1-7.1-7.1l8.2-8.2a3.3 3.3 0 0 1 4.7 4.7l-8.1 8.1a1.7 1.7 0 0 1-2.4-2.4l7.4-7.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CALENDAR_ICON = '<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="5" width="17" height="15.5" rx="2.5" stroke="currentColor" stroke-width="1.8"/><path d="M3.5 9.5h17M8 3v4M16 3v4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

  // Same category set chat-app's own emoji picker uses (chat.html's
  // EMOJI_CATEGORIES) -- borrowed as-is so the picker here is familiar
  // rather than a second, differently-curated one.
  const EMOJI_CATEGORIES = {
    Popular: ['🥷','💪','🥋','😊','😆','🤣','😁','😄','❤️','🤯','😲','😎','🤙','✋','🦾','🧠','🔥','⚡','⭐','💯','✅','🏆','🥇','🤸‍♂️','🤸‍♀️','✈️'],
    Smileys: ['😀','😃','😄','😁','😆','😅','🤣','😂','🙂','🙃','😉','😊','😇','🥰','😍','🤩','😘','😗','☺️','😚','😙','🥲','😋','😛','😜','🤪','😝','🤑','🤗','🤭','🤫','🤔','🤐','🤨','😐','😑','😶','😏','😒','🙄','😬','🤥','😌','😔','😪','🤤','😴','😷','🤒','🤕','🤢','🤮','🤧','🥵','🥶','🥴','😵','🤯','🥳','🥸','😎','🤓','🧐','😕','😟','🙁','☹️','😮','😯','😲','😳','🥺','😦','😧','😨','😰','😥','😢','😭','😱','😖','😣','😞','😓','😩','😫','🥱','😤','😡','😠','🤬','😈','👿','💀','☠️','💩','🤡','👹','👺','👻','👽','👾','🤖'],
    Gestures: ['👋','🤚','🖐️','✋','🖖','👌','🤌','🤏','✌️','🤞','🤟','🤘','🤙','👈','👉','👆','🖕','👇','☝️','👍','👎','✊','👊','🤛','🤜','👏','🙌','👐','🤲','🙏','✍️','💅','🤳','💪','🦾','🦵','🦿','🦶','👣','👀','👁️','🧠','🦷','🦴'],
    Hearts: ['❤️','🧡','💛','💚','💙','💜','🖤','🤍','🤎','💔','❤️‍🔥','❤️‍🩹','💕','💞','💓','💗','💖','💘','💝','💟','☮️','✝️','☪️','🕉️','☸️','✡️','🔯','💯','✅','❌','⭐','🌟','✨','🔥','💦','💥','⚡'],
    Animals: ['🐶','🐱','🐭','🐹','🐰','🦊','🐻','🐼','🐻‍❄️','🐨','🐯','🦁','🐮','🐷','🐽','🐸','🐵','🙈','🙉','🙊','🐒','🐔','🐧','🐦','🐤','🐣','🐥','🦆','🦅','🦉','🦇','🐺','🐗','🐴','🦄','🐝','🐛','🦋','🐌','🐞','🐜','🦗','🕷️','🦂','🐢','🐍','🦎','🦖','🦕','🐙','🦑','🦐','🦞','🦀','🐡','🐠','🐟','🐬','🐳','🐋','🦈','🐊','🐅','🐆','🦓','🦍','🐘','🦛','🦏','🐪','🐫','🦒','🦘','🐃','🐂','🐄','🐎','🐖','🐏','🐑','🦙','🐐','🦌','🐕','🐩','🐈','🐓','🦃','🦚','🦜','🦢','🦩','🐇','🦝','🦨','🦡','🦦','🦥','🐁','🐀','🐿️','🦔','🐾'],
    Food: ['🍏','🍎','🍐','🍊','🍋','🍌','🍉','🍇','🍓','🫐','🍈','🍒','🍑','🥭','🍍','🥥','🥝','🍅','🍆','🥑','🥦','🥬','🥒','🌶️','🫑','🌽','🥕','🫒','🧄','🧅','🥔','🍠','🥐','🥯','🍞','🥖','🥨','🧀','🥚','🍳','🧈','🥞','🧇','🥓','🥩','🍗','🍖','🌭','🍔','🍟','🍕','🫓','🥪','🌮','🌯','🫔','🥙','🧆','🥘','🍝','🍜','🍲','🍛','🍣','🍱','🥟','🍤','🍙','🍚','🍘','🍥','🥠','🥮','🍢','🍡','🍧','🍨','🍦','🥧','🍰','🎂','🧁','🍮','🍭','🍬','🍫','🍿','🧂','🥜','🍩','🍪','☕','🍵','🧃','🥤','🧋','🍶','🍺','🍻','🥂','🍷','🥃','🍸','🍹','🧉','🍾'],
    Activities: ['⚽','🏀','🏈','⚾','🥎','🎾','🏐','🏉','🥏','🎱','🪀','🏓','🏸','🏒','🏑','🥍','🏏','🥅','⛳','🪁','🏹','🎣','🤿','🥊','🥋','🎽','🛹','🛼','🛷','⛸️','🥌','🎿','⛷️','🏂','🪂','🏋️','🏋️‍♀️','🏋️‍♂️','🤼','🤸','🤸‍♀️','🤸‍♂️','⛹️','🤺','🤾','🏌️','🏇','🧘','🏄','🏊','🤽','🚣','🧗','🚵','🚴','🏆','🥇','🥈','🥉','🏅','🎖️','🏵️','🎗️'],
    Objects: ['💪','🎯','🏆','🥇','⚡','🔥','💯','✅','❌','⭐','🌟','✨','💥','💦','💧','🎉','🎊','🎈','🎁','🏅','🎗️','🔔','🔕','📣','📢','💬','🗯️','💭','💤','🕐','📅','📌','📍','🔍','🔎','🔒','🔓','🔑','🛡️','⚔️','🏹','🎪','🎭','🎨','🎬','🎤','🎧','🎼','🎹','🥁','🎷','🎺','🎸','🪕','🎻'],
  };
  const QUICK_REACT_EMOJIS = ['👍','❤️','😂','😮','😢','🙏'];

  // Remembers which compose tab (email/sms) was last open, per contact, so a
  // real browser refresh (a fresh init() with no in-memory state) reopens
  // the same one instead of always landing back on email. Wrapped since
  // localStorage can throw (private browsing, blocked site data) and this
  // is a pure convenience, never worth breaking the panel over.
  function readStoredChannel(contactId) {
    if (!contactId) return null;
    try { return localStorage.getItem('chatComposeChannel:' + contactId); } catch { return null; }
  }
  function storeChannel(contactId, channel) {
    if (!contactId) return;
    try { localStorage.setItem('chatComposeChannel:' + contactId, channel); } catch {}
  }

  // Unsent drafts, per contact, kept on this device so they survive leaving
  // the conversation or restarting the app (Lee, 2026-12-27). Reads and writes
  // like a plain object; an empty value removes the draft. Memory is the
  // fallback when localStorage is blocked or full.
  function draftStore(kind) {
    const mem = {}, k = (id) => 'crmDraft:' + kind + ':' + id;
    return new Proxy(mem, {
      get(_, id) { if (id in mem) return mem[id]; try { return localStorage.getItem(k(id)) ?? undefined; } catch { return undefined; } },
      set(_, id, v) {
        delete mem[id];
        try { if (v) localStorage.setItem(k(id), v); else localStorage.removeItem(k(id)); } catch { mem[id] = v; }
        return true;
      },
      deleteProperty(_, id) { delete mem[id]; try { localStorage.removeItem(k(id)); } catch {} return true; },
    });
  }

  // "Coach Lee <lee@pacificrimathletics.com>" -> "lee@pacificrimathletics.com"
  // -- item.from is a raw header string for Gmail-captured sends but a plain
  // address for SES sends, same two shapes server-side extractEmailAddress
  // already handles.
  function extractEmailAddr(raw) {
    const m = String(raw || '').match(/<([^>]+)>/);
    return (m ? m[1] : raw || '').trim();
  }
  // Just the NEW text of an inbound email reply -- everything from the quoted
  // thread down ("On ... wrote:", Gmail/Outlook/Yahoo quote blocks, ">"
  // lines, "Sent from my iPhone") is cut. Shown as its own chat bubble under
  // the email card so you can read what they said without opening it.
  // Cached per message (DOMParser on every render would be wasteful).
  const _replyTextCache = new Map();
  // What staff typed in a 1:1 email (chat panel send), without the CRM's
  // signature block (the margin-top:24px div after the text) or a quote.
  function sentEmailText(item) {
    try {
      const doc = new DOMParser().parseFromString(String(item.body || ''), 'text/html');
      const box = doc.body.querySelector('div[style*="max-width:650px"]') || doc.body;
      let sig = [...box.children].find(el => /margin-top:\s*24px/.test(el.getAttribute('style') || ''));
      while (sig) { const nx = sig.nextElementSibling; sig.remove(); sig = nx; }
      return extractEmailReplyText({ from: item.from, id: (item.id || item.at) + ':sent', body: box.innerHTML });
    } catch { return String(item.bodyPreview || '').trim(); }
  }
  // The sign-off and signature under what they wrote: "Best," / "Thanks," on a
  // line of its own followed only by short name/title/phone lines, or a "--" line.
  // Anything that reads like a sentence below it means it wasn't the end.
  const SIGNOFF_RE = /^(?:(?:(?:kind|best|warm|warmest|kindest) )?regards|best(?: wishes)?|all the best|many thanks|thanks(?: (?:again|so much|a lot|very much|in advance))?|thank you(?: (?:again|so much|very much|in advance))?|sincerely|respectfully|cheers|warmly|yours(?: truly)?|take care|talk soon)(?: and (?:best |kind )?regards)?\s*[,.!–-]*$/i;
  // from ("Gabe Almanza <gabe@x.com>") also drops their bare name on the last line.
  function cutSignoff(t, from) {
    t = cutSignoffBlock(t);
    const names = String(from || '').replace(/<[^>]*>/g, '').replace(/["']/g, '').toLowerCase().split(/\s+/).filter(w => w.length > 1 && !w.includes('@'));
    const lines = t.split('\n'), last = (lines[lines.length - 1] || '').toLowerCase().replace(/^[-–—\s]+|[.,!\s]+$/g, '');
    if (names.length && lines.length > 1 && last && last.split(/\s+/).every(w => names.includes(w))) return lines.slice(0, -1).join('\n').trim() || t;
    return t;
  }
  function cutSignoffBlock(t) {
    const lines = t.split('\n');
    for (let i = 1; i < lines.length; i++) {
      const dashes = /^(--|—|__+)$/.test(lines[i]);
      if (!dashes && !SIGNOFF_RE.test(lines[i])) continue;
      const below = lines.slice(i + 1).filter(Boolean);
      if (!dashes && !below.length) continue; // a plain "Thank you!" at the end is theirs
      if (below.length > 12 || below.some(l => /\?/.test(l.replace(/https?:\S+/g, '')) || (l.split(' ').length > 9 && !/[|@]|https?:/.test(l)))) continue;
      const kept = lines.slice(0, i).join('\n').trim();
      if (kept) return kept;
    }
    return t;
  }
  function extractEmailReplyText(item) {
    const key = item.id || item.providerMessageId || item.at;
    if (_replyTextCache.has(key)) return _replyTextCache.get(key);
    let t = '';
    try {
      const html = String(item.body || '');
      const isHtml = /<[a-z][\s\S]*>/i.test(html);
      const doc = new DOMParser().parseFromString(isHtml ? html : '<pre>' + html.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])) + '</pre>', 'text/html');
      doc.querySelectorAll('style,script,head,title').forEach(e => e.remove());
      const cutFrom = (el) => { // drop el and everything after it in document order
        let n = el;
        while (n && n !== doc.body) { let sib = n.nextSibling; while (sib) { const nx = sib.nextSibling; sib.remove(); sib = nx; } n = n.parentNode; }
        el.remove();
      };
      doc.querySelectorAll('.gmail_signature, [data-smartmail="gmail_signature"], #Signature, #ms-outlook-mobile-signature').forEach(e => e.remove());
      ['.gmail_quote', '.gmail_attr', 'blockquote', '.yahoo_quoted', '#appendonsend', '#divRplyFwdMsg', '[id^="divRplyFwdMsg"]', '.moz-cite-prefix', '#mail-editor-reference-message-container', '.zmail_extra']
        .forEach(sel => { const el = doc.body && doc.body.querySelector(sel); if (el) cutFrom(el); });
      doc.querySelectorAll('br').forEach(b => b.replaceWith('\n'));
      doc.querySelectorAll('p,div,li,tr,h1,h2,h3,h4,pre').forEach(b => b.append('\n'));
      t = '\n' + (doc.body ? doc.body.textContent : '').replace(/\u00a0/g, ' ').replace(/\r/g, '');
      for (const re of [
        /\n[ \t]*On [^\n]{0,200}(\n[^\n]{0,120})?wrote:[ \t]*(\n|$)/i,
        /\n[ \t]*-{2,}[ \t]*(Original|Forwarded) Message[ \t]*-{2,}/i,
        /\n[ \t]*From:[^\n]*\n[ \t]*(Sent|Date):/i,
        /\n[ \t]*Sent from my [^\n]*/i,
        /\n[ \t]*Get Outlook for [^\n]*/i,
      ]) { const m = t.match(re); if (m) t = t.slice(0, m.index); }
      t = t.split('\n').filter(l => !/^\s*>/.test(l)).map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
      // The whole email, however long (Lee, 2026-12-28). Only calendar robots
      // (invites, Calendly) stay short: theirs is mostly footer.
      if (/^(Accepted|Declined|Tentative(ly Accepted)?|(Updated )?Invitation|Cancell?ed( event)?|New Event|New Appointment|Appointment (Rescheduled|Cancell?ed)):/i.test(item.subject || '')) { if (t.length > 700) t = t.slice(0, 700).trimEnd() + '…'; }
      else t = cutSignoff(t, item.from);
    } catch { t = ''; }
    _replyTextCache.set(key, t);
    return t;
  }
  // SigNet agreement on file: a page with a broad swooping S (signet_marks.js).
  const SIGNET_ICON = '<svg viewBox="0 0 20 24" aria-hidden="true"><path fill="#009bff" d="M3 0h11.500L20 5.500V21a3 3 0 0 1-3 3H3a3 3 0 0 1-3-3V3a3 3 0 0 1 3-3z"/><path fill="#fff" transform="translate(-8.040 -1.800) scale(.097)" d="M217 109C223 90 215 70 197 70C165 70 139 98 139 125C139 148 155 152 180 153C205 154 224 158 224 175C224 195 195 207 165 207C135 207 118 195 132 166C118 180 115 190 115 203C115 225 135 235 165 235C215 235 257 205 257 165C257 135 235 130 205 129C180 128 160 130 160 115C160 98 180 85 197 85C212 85 216 95 217 109Z"/></svg>';
  function signetMarkHtml(mark, cls, tag) {
    const tip = `SigNet: ${mark.name} ${mark.signed ? '(signed)' : '(waiting for signature)'}`;
    return `<${tag || 'span'}${tag === 'button' ? ' type="button"' : ''} class="signet-mark ${cls}${mark.signed ? ' signed' : ''}" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">${SIGNET_ICON}</${tag || 'span'}>`;
  }
  // Under every message, theirs and ours: how it was sent, then when (Lee, 2026-12-27).
  const sentVia = (item, via) => `<div class="bubble-time"><b class="bubble-via">${via}</b>${fmtDate(item.at)}</div>`;
  function emailBubbleHtml(item, idx) {
    const clicked = (item.statusHistory || []).find(h => h.status === 'clicked');
    const opened = (item.statusHistory || []).find(h => h.status === 'opened') || clicked;
    return `
      <div class="bubble-row ${item.direction}" data-mid="${escapeHtml(item.id || '')}">
        <div class="email-bubble" data-email-toggle="${idx}">
          <div class="email-bubble-head">
            <span class="email-bubble-icon">📧</span>
            <span class="email-bubble-subject">${escapeHtml(item.subject || '(no subject)')}</span>
            ${item.from ? `<span class="email-bubble-from">${escapeHtml(item.direction === 'outbound' ? 'From' : 'To')}: ${escapeHtml(extractEmailAddr(item.direction === 'outbound' ? item.from : item.to))}</span>` : ''}
            ${item.direction !== 'outbound' ? `<button type="button" class="email-bubble-reply-btn" data-reply-idx="${idx}" title="Reply">↩ Reply</button>` : ''}
          </div>
          <div class="email-bubble-preview">${escapeHtml((item.bodyPreview || '').replace(/<[^>]+>/g, ' ')).trim()}</div>
          <div class="email-bubble-body"></div>
          <div class="email-bubble-meta">
            <span><b class="bubble-via">Email</b>${fmtDate(item.at)}</span>
            <span>${item.status || ''}</span>
            ${item.direction === 'outbound' ? `<span class="track-badge${opened ? ' on' : ''}">${opened ? 'Opened' : 'Not opened'}</span><span class="track-badge${clicked ? ' on' : ''}">${clicked ? 'Clicked' : 'Not clicked'}</span>` : ''}
          </div>
        </div>
      </div>
      ${item.direction === 'inbound' ? (() => { const reply = extractEmailReplyText(item); return reply ? `
      <div class="bubble-row inbound email-reply-row">
        <div class="bubble-content"><div class="sms-bubble email-reply-text">${escapeHtml(reply)}</div>${sentVia(item, 'Email')}</div>
      </div>` : ''; })() : ''}
      ${item.direction === 'outbound' && item.sourceType === 'inbox' ? (() => { const sent = item.body ? sentEmailText(item) : String(item.bodyPreview || '').trim(); return sent ? `
      <div class="bubble-row outbound email-reply-row">
        <div class="bubble-content"><div class="sms-bubble email-reply-text">${escapeHtml(sent)}</div>${sentVia(item, 'Email')}</div>
      </div>` : ''; })() : ''}
    `;
  }
  const isVideoUrl = (u) => /\.(mp4|mov|webm|m4v)(\?|$)/i.test(String(u || ''));
  function smsBubbleHtml(item) {
    // mediaUrl (an MMS attachment -- this compose panel's GIF picker or the
    // AI agent's own [[GIF: url]] marker) used to have nowhere to render at
    // all: sms_backend.js sent it to Twilio but never saved it on the
    // logged row, so even a successfully-delivered MMS showed as a blank
    // bubble here.
    // A voice note (or any audio a contact sends) plays in our own player.
    // Several pictures/videos in one send (multi-attach, 2026-12-24):
    // item.mediaUrls. Pictures open the lightbox; videos play in the PRA
    // player, loaded only when scrolled to (CrmMedia.lazyVideos).
    const all = Array.isArray(item.mediaUrls) && item.mediaUrls.length ? item.mediaUrls : item.mediaUrl ? [item.mediaUrl] : [];
    const one = (u) => /\.(mp3|m4a|ogg|wav|amr)(\?|$)/i.test(u)
      ? (window.PRAVoicePlayer ? window.PRAVoicePlayer.html({ src: u, peaksUrl: /\/uploads\/[\w-]+\.mp3$/.test(u) ? u.replace(/^https?:\/\/[^/]+/, '').replace(/\.mp3$/, '.json') : '' }) : `<audio controls src="${escapeHtml(u)}"></audio>`)
      : isVideoUrl(u)
        ? `<div class="sms-bubble-vwrap"><video class="chat-media-video" data-pra-player playsinline muted loop preload="none" data-lazy-src="${escapeHtml(u)}"></video></div>`
        : `<img class="sms-bubble-media" src="${escapeHtml(u)}" alt="" loading="lazy"/>`;
    const mediaHtml = !all.length ? '' : all.length > 1 ? `<div class="sms-bubble-grid">${all.map(one).join('')}</div>` : one(all[0]);
    // A video went out as a link in the text: show the video, not its link.
    let text = item.body || item.bodyPreview || '';
    for (const u of all) if (isVideoUrl(u)) text = text.split(u).join('');
    text = text.replace(/\n{3,}/g, '\n\n').trim();
    const textHtml = text ? escapeHtml(text) : '';
    return `
      <div class="bubble-row ${item.direction}" data-mid="${escapeHtml(item.id || '')}">
        <div class="bubble-content">
          <div class="sms-bubble${mediaHtml && !textHtml ? ' media-only' : ''}">${mediaHtml}${textHtml}</div>
          ${sentVia(item, 'SMS')}
        </div>
      </div>
    `;
  }
  // Form submissions store one Q&A block per blank-line-separated
  // paragraph ("Label: answer\n\nNext label: next answer" -- see
  // forms_backend.js) so a multi-line textarea answer's own embedded "\n"s
  // can't be confused with the separator between different fields. Renders
  // each block's label bold, its answer in regular weight below it, with
  // visual space between blocks.
  function splitFormBlocks(body, separator) {
    return body.split(separator).filter(Boolean).map((block) => {
      const idx = block.indexOf(': ');
      return idx === -1 ? { label: null, answer: block } : { label: block.slice(0, idx), answer: block.slice(idx + 2) };
    });
  }
  function formAnswersHtml(body) {
    let pairs = splitFormBlocks(body, /\n{2,}/);
    // Older, already-logged submissions were stored with a single "\n"
    // between fields (no reliable way to tell a field separator from an
    // embedded newline within one multi-line answer in that format) --
    // and can incidentally contain a genuine blank line too, which would
    // otherwise false-positive as "this is the new double-newline format".
    // A real double-newline-separated block always starts with a short
    // field label; if splitting that way produced a "label" that runs on
    // for a full paragraph, that's old data, not new -- fall back to
    // single-"\n" splitting (still imperfect for old data, best-effort).
    if (pairs.some((p) => p.label && p.label.length > 100)) pairs = splitFormBlocks(body, '\n');
    return pairs.map((p) => p.label
      ? `<div class="note-qa"><div class="note-qa-label">${escapeHtml(p.label)}</div><div class="note-qa-answer">${escapeHtml(p.answer)}</div></div>`
      : `<div class="note-qa"><div class="note-qa-answer">${escapeHtml(p.answer)}</div></div>`
    ).join('');
  }
  // calls_backend.js's own body is either empty, "Recording is processing...",
  // or "Recording: <drive link>" -- the only one of those worth a real link.
  // Shared by the thread bubble and the Calls dropdown panel below.
  function callRecordingLink(item) {
    const m = item.channel === 'call' && item.body ? /^Recording:\s*(https?:\/\/\S+)/.exec(item.body) : null;
    return m ? m[1] : null;
  }
  // A logged phone call (calls_backend.js), drawn like a phone's call log:
  // centered row, green icon if they picked up / red if not, m:ss length,
  // who called, and the recording player. The audio only ever comes from
  // /api/calls/recording/:id, which needs a CRM (staff) login.
  const CALL_ICON_OUT = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z"/><path d="M15 3h6v6h-2V6.4l-4.3 4.3-1.4-1.4L17.6 5H15z"/></svg>';
  const CALL_ICON_MISSED = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z"/><path d="M14.4 3 17 5.6 19.6 3 21 4.4 18.4 7 21 9.6 19.6 11 17 8.4 14.4 11 13 9.6 15.6 7 13 4.4z"/></svg>';
  const CALL_ICON_VOICEMAIL = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18.5 6.5A5.5 5.5 0 0 0 14.3 15.5H9.7A5.5 5.5 0 1 0 5.5 17.5h13a5.5 5.5 0 0 0 0-11zm-13 9a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7zm13 0a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"/></svg>';
  function callInfo(item) {
    const status = item.callStatus || (item.status === 'sent' ? 'completed' : ({ 'No answer': 'no-answer', 'Line busy': 'busy', 'Call canceled': 'canceled' }[item.failReason] || 'failed'));
    const answered = status === 'completed';
    let secs = Number(item.callDuration);
    if (!Number.isFinite(secs)) { const m = /([\d.]+)\s*min call/.exec(item.bodyPreview || ''); secs = m ? Math.round(Number(m[1]) * 60) : 0; }
    const inbound = item.direction === 'inbound';
    const voicemail = answered && item.callAnsweredBy === 'voicemail';
    const title = item.callKind === 'zoome' ? 'FlipSide'
      : voicemail ? 'Voicemail'
      : answered ? (inbound ? 'Incoming call' : 'Outgoing call')
      : inbound ? 'Missed call'
      : ({ 'no-answer': 'No answer', busy: 'Line busy', canceled: 'Canceled call' }[status] || 'Call failed');
    return { answered, voicemail, inbound, secs, title, clock: `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`, icon: voicemail ? CALL_ICON_VOICEMAIL : answered ? CALL_ICON_OUT : CALL_ICON_MISSED };
  }
  // Summary still on its way (Lee, 2026-12-05): an answered, recorded CRM call
  // whose transcription/summary hasn't come back yet. callAnsweredBy is set
  // once analysis finishes (with or without a summary), so the note goes
  // away then; the 20-minute cap keeps old/failed calls from showing it forever.
  const CALL_SUMMARY_WAIT_MS = 20 * 60 * 1000;
  function callSummaryPending(item) {
    if (item.sourceType !== 'crm_call' || item.callSummary || item.callAnsweredBy) return false;
    const ci = callInfo(item);
    if (!ci.answered || ci.voicemail) return false;
    const recorded = !!(item.recordingDriveId || callRecordingLink(item)) || /^Recording is processing/.test(item.body || '');
    return recorded && Date.now() - new Date(item.at).getTime() < CALL_SUMMARY_WAIT_MS;
  }
  const CALL_SUMMARY_PENDING_HTML = '<div class="call-log-summary call-log-summary-pending">Summary loading… check back in about 2 minutes.</div>';
  function callBubbleHtml(item) {
    const status = item.callStatus || (item.status === 'sent' ? 'completed' : ({ 'No answer': 'no-answer', 'Line busy': 'busy', 'Call canceled': 'canceled' }[item.failReason] || 'failed'));
    const answered = status === 'completed';
    let secs = Number(item.callDuration);
    if (!Number.isFinite(secs)) { const m = /([\d.]+)\s*min call/.exec(item.bodyPreview || ''); secs = m ? Math.round(Number(m[1]) * 60) : 0; }
    const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    const inbound = item.direction === 'inbound';
    const voicemail = answered && item.callAnsweredBy === 'voicemail';
    const title = item.callKind === 'zoome' ? 'FlipSide' : voicemail ? 'Voicemail'
      : answered ? (inbound ? 'Incoming call' : 'Outgoing call')
      : inbound ? 'Missed call'
      : ({ 'no-answer': 'No answer', busy: 'Line busy', canceled: 'Canceled call' }[status] || 'Call failed');
    const who = (item.from || '').split(' ')[0];
    const sub = [answered ? clock : '', who, fmtDate(item.at)].filter(Boolean).join(' · ');
    const hasRec = !!(item.recordingDriveId || callRecordingLink(item));
    let rec = '';
    if (hasRec) {
      const src = '/api/calls/recording/' + encodeURIComponent(item.id);
      rec = String(item.recordingMime || '').startsWith('video/')
        ? `<div class="call-log-rec"><div class="call-log-rec-label">Recording · staff only</div><video class="call-log-video" controls preload="none" playsinline src="${escapeHtml(src)}"></video></div>`
        : `<div class="call-log-rec"><div class="call-log-rec-label">Recording · staff only</div>${window.PRAVoicePlayer ? window.PRAVoicePlayer.html({ src, duration: item.recordingDuration || secs }) : `<audio controls preload="none" src="${escapeHtml(src)}"></audio>`}</div>`;
    } else if (/^Recording is processing/.test(item.body || '')) {
      rec = '<div class="call-log-rec"><div class="call-log-rec-pending">Recording processing…</div></div>';
    } else if (/^Recording finished/.test(item.body || '')) {
      rec = `<div class="call-log-rec"><div class="call-log-rec-pending">${escapeHtml(item.body)}</div></div>`;
    }
    return `
      <div class="call-log-row ${inbound ? 'inbound' : 'outbound'}">
        <div class="call-log${voicemail ? ' voicemail' : answered ? '' : ' missed'}">
          <div class="call-log-main">
            <span class="call-log-ic">${voicemail ? CALL_ICON_VOICEMAIL : answered ? CALL_ICON_OUT : CALL_ICON_MISSED}</span>
            <span><div class="call-log-title">${escapeHtml(title)}</div><div class="call-log-sub">${escapeHtml(sub)}</div></span>
          </div>
          ${rec}
          ${item.callSummary ? `<div class="call-log-summary"><div class="call-log-rec-label">Summary · staff only</div>${escapeHtml(item.callSummary)}</div>` : callSummaryPending(item) ? CALL_SUMMARY_PENDING_HTML : ''}
        </div>
      </div>
    `;
  }
  function noteBubbleHtml(item) {
    if (item.channel === 'call' && item.sourceType === 'crm_call') return callBubbleHtml(item);
    const icon = item.channel === 'purchase' ? (item.sourceType === 'refund' ? '↩️' : item.sourceType === 'checkout_unfinished' ? '🛒' : '💳') : item.channel === 'booking' ? '📅' : item.channel === 'meeting' ? '📆' : item.channel === 'activity' ? '📈' : item.channel === 'call' ? '📞' : item.channel === 'task_due' ? '✅' : item.channel === 'buying_signal' ? '🔥' : '📝';
    const recordingLink = callRecordingLink(item);
    const bodyHtml = item.body
      ? (item.channel === 'form'
          ? `<div class="note-bubble-body note-bubble-qa">${formAnswersHtml(item.body)}</div>`
          : recordingLink
            ? `<div class="note-bubble-body"><a href="${escapeHtml(recordingLink)}" target="_blank" rel="noopener noreferrer">🎙️ Play recording</a></div>`
            : `<div class="note-bubble-body">${escapeHtml(item.body)}</div>`)
      : '';
    // Money in (checkouts, Enroll, PayPal/Wise) = green glowing box (Lee, 2026-12-23).
    const paid = item.channel === 'purchase' && !['refund', 'checkout_unfinished'].includes(item.sourceType);
    // A booking carries the same ad / click / low-ticket lines as its email.
    const ci = item.clickInfo;
    const bought = ci && ci.lowTicket !== 'No' && ci.lowTicket.split('\n').some(l => !/REFUNDED$/.test(l));
    const clickRows = ci ? `<div class="note-bubble-body click-ad-rows">${[['Meta ad', ci.meta], ['Google ad', ci.google], ['First click', ci.first], ['Last click', ci.last], ['Low ticket', ci.lowTicket]]
      .map(([k, v]) => `<div class="click-ad-row"><span class="click-ad-k">${k}</span><span class="click-ad-v${!v || v === 'No' || v === 'Unknown' ? ' none' : ''}">${escapeHtml(v || 'None')}</span></div>`).join('')}</div>` : '';
    return `
      <div class="bubble-row ${item.direction}" data-mid="${escapeHtml(item.id || '')}">
        <div class="bubble-content note-bubble${paid ? ' note-bubble-paid' : ''}">
          <div class="note-bubble-head"><span>${icon}</span>${bought ? '<span class="note-bubble-lt" title="Bought low ticket">$</span>' : ''}<span class="note-bubble-subject">${escapeHtml(item.subject || '')}</span></div>
          ${bodyHtml}
          ${clickRows}
          <div class="bubble-time">${fmtDate(item.at)}</div>
        </div>
      </div>
    `;
  }
  // Ad/social/email/sms-attributed page visits, merged in from
  // /api/reporting/contact-clicks/:contactId (same endpoint and shape
  // reporting.html's Customer Journey view already uses -- see its
  // openJourney()). Read-only merge done entirely client-side in
  // loadThread() below; this itemType never touches logMessage()/
  // message_index.js, so it structurally cannot affect unreadCount,
  // Unresponded, or the notification broadcast.
  function clickBubbleHtml(item) {
    return `
      <div class="bubble-row inbound">
        <div class="bubble-content note-bubble">
          <div class="note-bubble-head"><span>🖱️</span><span class="note-bubble-subject">Clicked: ${escapeHtml(item.title || '')}</span></div>
          ${item.ad ? `<div class="note-bubble-body click-ad-rows">${[['Campaign', item.ad.campaign], ['Ad set', item.ad.adSet], ['Ad', item.ad.name], ['Page', item.path]].filter(([, v]) => v).map(([k, v]) => `<div class="click-ad-row"><span class="click-ad-k">${k}</span><span class="click-ad-v">${escapeHtml(v)}</span></div>`).join('')}</div>`
            : item.path ? `<div class="note-bubble-body" style="overflow-wrap:anywhere">${escapeHtml(item.path)}</div>` : ''}
          <div class="bubble-time">${fmtDate(item.at)}</div>
        </div>
      </div>
    `;
  }
  function emailStatsHtml(items) {
    const sent = items.filter(i => i.itemType === 'email' && i.direction === 'outbound');
    if (!sent.length) return '';
    const opened = sent.filter(i => (i.statusHistory || []).some(h => h.status === 'opened' || h.status === 'clicked')).length;
    const clicked = sent.filter(i => (i.statusHistory || []).some(h => h.status === 'clicked')).length;
    const pct = (n) => Math.round((n / sent.length) * 100);
    return `
      <div class="track-summary">
        <span><b>${sent.length}</b> email${sent.length === 1 ? '' : 's'} sent</span>
        <span class="${opened ? 'on' : ''}"><b>${opened}</b> opened (${pct(opened)}%)</span>
        <span class="${clicked ? 'on' : ''}"><b>${clicked}</b> clicked (${pct(clicked)}%)</span>
      </div>
    `;
  }
  // Always-visible Email/SMS opt-out toggles for the header's sub-info line
  // (next to Zoom -- doesn't crowd the actions row below, which already has
  // Tasks/Notes/Calls/Schedule/status/Image). Red pill + "click to opt back
  // in" when opted out, a quiet ghost pill otherwise -- so the common case
  // (not opted out) stays low-key while the toggle is still one click away,
  // not buried in the full contact form.
  function optOutTogglesHtml(contact) {
    if (!contact) return '';
    // One line each, small enough that both fit beside Mark Done on a phone (Lee, 2026-11-24).
    const pill = (field, label, isOut) => `<span class="chat-optout-pill${isOut ? ' out' : ''}" data-optout-field="${field}" title="Click to ${isOut ? 'remove the' : 'set an'} opt-out">${label} ${isOut ? 'Opted' : 'Opt'} Out</span>`;
    return pill('emailOptOut', 'Email', !!contact.emailOptOut) + pill('smsOptOut', 'SMS', !!contact.smsOptOut);
  }
  // Pause When They Reply (reply_pause.js): they wrote in, so their
  // automations + sequences are held until this time. Tap to resume now.
  function replyPausePillHtml(pause) {
    if (!pause?.until || new Date(pause.until).getTime() <= Date.now()) return '';
    const d = new Date(pause.until);
    const day = d.toDateString() === new Date().toDateString() ? 'today' : d.toLocaleDateString([], { weekday: 'short' });
    const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(':00', '').replace(/\s/g, '').toLowerCase();
    return `<span class="chat-pause-pill" title="They wrote in, so their automations and sequences are on hold until ${escapeHtml(d.toLocaleString())}. Tap to start sending again now.">Auto paused till ${day} ${t}</span>`;
  }
  // Always the LOGGED-IN user's own Zoom link, never the assigned coach's or
  // the contact's -- whoever's actually in the conversation is who'd be
  // running the call. Full-layout only (part of the header sub-info line).
  function zoomLinkHtml(currentUser) {
    if (!currentUser) return '';
    // Two small outline pills beside the time (Lee, 2026-11-29): "Zoom" opens
    // a room, "Send Zoom" texts + emails the lead a link. Both ask first
    // (Lee, 2026-12-06): CRM Zoom (our own flipside.pacificrimathletics.com
    // room, recorded to the sales call folder -- zoome_backend.js) or Zoom
    // (this user's own Zoom link).
    return `<span class="chat-zoom-link"><button type="button" class="zoom-pill" id="chatZoomOpenBtn" title="Start a video call">FlipSide</button><button type="button" class="zoom-pill" id="chatZoomSendBtn" title="Text and email this lead a video call link">Send FlipSide</button></span>`;
  }
  // The CRM Zoom vs Zoom chooser under a pill. CRM Zoom is the bright,
  // glowing pick; Zoom is the darkened fallback.
  let zoomChoiceEl = null;
  function closeZoomChoice() {
    if (!zoomChoiceEl) return;
    zoomChoiceEl.remove(); zoomChoiceEl = null;
    document.removeEventListener('mousedown', onZoomChoiceOutside, true);
    document.removeEventListener('touchstart', onZoomChoiceOutside, true);
  }
  function onZoomChoiceOutside(e) { if (zoomChoiceEl && !zoomChoiceEl.contains(e.target) && !e.target.closest?.('.chat-zoom-link, .fs-pills')) closeZoomChoice(); }
  function openZoomChoice(anchor, { title, crmLabel, crmSub, zoomLabel, zoomSub, zoomLink, onCrm, onZoom, crmHref, zoomHref }) {
    closeZoomChoice();
    const el = document.createElement('div');
    el.className = 'call-popup zoom-choice';
    const r = anchor.getBoundingClientRect();
    el.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 270)) + 'px';
    el.style.top = Math.max(8, Math.min(r.bottom + 6, window.innerHeight - 170)) + 'px';
    const crmTag = crmHref ? 'a' : 'button', zTag = zoomHref ? 'a' : 'button';
    el.innerHTML = `
      <div class="call-popup-head">${escapeHtml(title)}</div>
      <${crmTag} class="zc-btn zc-crm"${crmHref ? ` href="${escapeHtml(crmHref)}" target="_blank" rel="noopener"` : ' type="button"'}><b>${escapeHtml(crmLabel)}</b><span>${escapeHtml(crmSub)}</span></${crmTag}>
      <${zTag} class="zc-btn zc-zoom"${zoomLink ? (zoomHref ? ` href="${escapeHtml(zoomHref)}" target="_blank" rel="noopener noreferrer"` : ' type="button"') : ' type="button" disabled'}><b>${escapeHtml(zoomLabel)}</b><span>${escapeHtml(zoomLink ? zoomSub : 'No Zoom link on your user (Settings > Team Users)')}</span></${zTag}>`;
    document.body.appendChild(el);
    zoomChoiceEl = el;
    const crmEl = el.querySelector('.zc-crm'), zEl = el.querySelector('.zc-zoom');
    crmEl.addEventListener('click', (e) => { if (!crmHref) e.preventDefault(); if (crmEl.getAttribute('aria-disabled') === 'true') { e.preventDefault(); return; } closeZoomChoice(); onCrm?.(); });
    if (zoomLink) zEl.addEventListener('click', (e) => { if (!zoomHref) e.preventDefault(); closeZoomChoice(); onZoom?.(); });
    setTimeout(() => { document.addEventListener('mousedown', onZoomChoiceOutside, true); document.addEventListener('touchstart', onZoomChoiceOutside, true); }, 0);
    return el;
  }

  // Delegated click handler for the Task/Note/Schedule popovers -- registered
  // once (not per instance/render), same reasoning as the original: the
  // popovers' own DOM is recreated on every render() call, so a direct
  // binding would go stale. Dispatches to whichever instance most recently
  // rendered, via a page-level "active instance" registry keyed by the
  // triggering element's closest panel root.
  const _instancesByRoot = new WeakMap();
  let _delegatedHandlerWired = false;
  function _wireDelegatedPopoverHandler() {
    if (_delegatedHandlerWired) return;
    _delegatedHandlerWired = true;
    document.addEventListener('click', (e) => {
      // Every popover here can render position:fixed well outside its own
      // panel root's own bounding box now (positionPanelAboveButton clamps
      // to the VIEWPORT, not to the root element's own layout box) -- a
      // click closest()-searching from the target alone only finds a root
      // when the click landed inside that root's actual box, so clicking
      // the empty space a floating panel visually covers (but the root
      // itself doesn't extend into) never reached any of the close-on-
      // outside-click checks below at all. Confirmed live: clicking well
      // below or to the right of an open Schedule/Task/Note panel did
      // nothing. Every currently-mounted root is checked when the direct
      // ancestor lookup fails, not just the closest one, so a click
      // anywhere else on the page still closes whatever's open (in
      // practice there's only ever one root mounted at a time anyway).
      const closestRoot = e.target.closest('[data-convo-panel-root]');
      const roots = closestRoot ? [closestRoot] : Array.from(document.querySelectorAll('[data-convo-panel-root]'));
      for (const root of roots) {
        const inst = _instancesByRoot.get(root);
        if (!inst) continue;
        if (e.target.id === 'taskPanelCancelBtn') { inst._toggleTaskPanel(false); continue; }
        if (e.target.id === 'taskPanelAddBtn') { inst._submitNewTask(); continue; }
        if (e.target.id === 'notePanelCancelBtn') { inst._toggleNotePanel(false); continue; }
        if (e.target.id === 'notePanelAddBtn') { inst._submitNewNote(); continue; }
        if (e.target.id === 'schedulePanelCancelBtn') { inst._toggleSchedulePanel(false); continue; }
        if (e.target.id === 'schedulePanelAddBtn') { inst._submitNewMeeting(); continue; }
        if (e.target.id === 'composeScheduleCancelBtn') { inst._toggleComposeSchedulePanel(false); continue; }
        if (e.target.id === 'composeScheduleConfirmBtn') { inst._submitScheduledSend(); continue; }
        // Tasks / Notes / Low Ticket / Calls / Application fill the chat area
        // and stay open until their own button is tapped again (Lee, 2026-11-27).
        const bookingPanel = root.querySelector('#bookingPanel');
        if (bookingPanel?.classList.contains('open') && !bookingPanel.contains(e.target) && e.target.id !== 'chatBookingBtn' && !e.target.closest('#chatBookingBtn')) inst._toggleBookingPanel(false);
        const composeSchedulePanel = root.querySelector('#composeSchedulePanel');
        if (composeSchedulePanel?.classList.contains('open') && !composeSchedulePanel.contains(e.target) && !e.target.closest('#composeSendBtn')) inst._toggleComposeSchedulePanel(false);
        // Emoji/GIF/videos/saved keyboard: taps inside it (or anywhere in the
        // reply bar while it's docked on a phone) keep it up. Re-rendered
        // rows are no longer in the page, so they don't count as "outside".
        const composeMkPanel = root.querySelector('#composeMkPanel');
        if (composeMkPanel?.classList.contains('open') && e.target.isConnected && !composeMkPanel.contains(e.target)
          && !e.target.closest('#composeMkBtn') && e.target.id !== 'msgReactMoreBtn' && !e.target.closest('#composeBar.mk-dock')) inst._closeComposeMk(false);
        const msgReactPanel = root.querySelector('#msgReactPanel');
        if (msgReactPanel?.classList.contains('open') && !msgReactPanel.contains(e.target)) inst._toggleMsgReactPanel(false);
        const composePasteMenu = root.querySelector('#composePasteMenu');
        if (composePasteMenu?.classList.contains('open') && !composePasteMenu.contains(e.target)) composePasteMenu.classList.remove('open');
      }
    });
  }

  function init(container, config) {
    _wireDelegatedPopoverHandler();
    container.classList.add('chat-panel');
    container.setAttribute('data-convo-panel-root', '');
    // The contact popup borrows this panel's header/actions row (and the
    // drawer they open) while it's up, so lookups fall back to the popup.
    const cq = (sel) => container.querySelector(sel) || config.detachedRoot?.()?.querySelector(sel) || null;

    // Phones: while typing in the compose bar, slide the contact info
    // (header, Tasks/Notes/status row, email stats) up out of the way so the
    // thread + reply box get the space above the keyboard (CSS:
    // .chat-panel.compose-focused in crm-design-system.css). Delegated on the
    // container, which survives render()'s innerHTML rebuilds. Closing the
    // keyboard with Android back keeps focus in the textarea, so a viewport
    // that grows back to full height also counts as "done typing".
    const isPhone = () => window.matchMedia('(max-width: 900px)').matches;
    let fullViewportH = 0, keyboardSeen = false;
    const viewportH = () => (window.visualViewport ? window.visualViewport.height : window.innerHeight);
    // Keyboard opening keeps your place in the thread: measured BEFORE the
    // keyboard/header animation, then held for ~1s while things resize. At
    // (or within a bubble of) the bottom -> stays pinned to the bottom, so the
    // last bubble rises above the keyboard. Scrolled up -> that same spot is
    // kept the same distance from the bottom, i.e. bumped up just enough not
    // to be covered. Same helper as chat-app's chat.html.
    let anchorRaf = 0;
    function holdThreadPosition() {
      const th = cq('#chatThread');
      if (!th) return;
      const dist = Math.max(0, th.scrollHeight - th.scrollTop - th.clientHeight);
      const fromBottom = dist < 60 ? 0 : dist;
      // Held up to 2.5s (a cold first keyboard can take over 1s to resize the
      // page), but let go the moment the person touches/scrolls the thread.
      const until = performance.now() + 2500;
      cancelAnimationFrame(anchorRaf);
      const release = () => { cancelAnimationFrame(anchorRaf); th.removeEventListener('touchstart', release); th.removeEventListener('wheel', release); };
      th.addEventListener('touchstart', release, { passive: true });
      th.addEventListener('wheel', release, { passive: true });
      setTimeout(release, 2600);
      const step = () => {
        const t = cq('#chatThread');
        if (t) t.scrollTop = Math.max(0, t.scrollHeight - t.clientHeight - fromBottom);
        if (performance.now() < until) anchorRaf = requestAnimationFrame(step);
      };
      anchorRaf = requestAnimationFrame(step);
    }
    // Opened from a booking notification: sit on their newest booking. Every
    // redraw (ad clicks landing late, a new message) goes to the bottom of the
    // thread, so the spot is kept until the person touches the panel.
    function scrollToBooking() {
      const booked = state.threadItems.filter(i => i.itemType === 'booking' && /^(Booked|Rescheduled):/.test(i.subject || '')).sort((a, b) => new Date(b.at) - new Date(a.at))[0];
      const cid = state.contactId;
      const go = () => {
        if (!booked || !state.focusBooking || state.contactId !== cid) return;
        const th = cq('#chatThread'), row = th?.querySelector(`[data-mid="${CSS.escape(booked.id)}"]`);
        if (!row) return;
        const r = row.getBoundingClientRect(), t = th.getBoundingClientRect();
        th.scrollTop += r.top - t.top - Math.max(8, (th.clientHeight - r.height) / 2);
        if (!state.bookingFlashed) { state.bookingFlashed = true; row.classList.add('search-hit'); setTimeout(() => row.classList.remove('search-hit'), 2600); }
      };
      go();
      [250, 900, 2000].forEach(ms => setTimeout(go, ms)); // pictures above it still loading
    }
    ['touchstart', 'pointerdown', 'wheel', 'keydown'].forEach(ev => container.addEventListener(ev, () => { state.focusBooking = false; }, { passive: true, capture: true }));
    container.addEventListener('focusin', (e) => {
      if (e.target.id === 'composeBody' && mkWhich && cq('#composeBar.mk-dock')) closeComposeMk(false);
      if (!isPhone() || !e.target.closest('.compose-bar')) return;
      if (!container.classList.contains('compose-focused')) { fullViewportH = viewportH(); keyboardSeen = false; holdThreadPosition(); }
      container.classList.add('compose-focused');
    });
    // Tapping a box that's still focused after the keyboard was dismissed
    // doesn't fire focusin again -- the native keyboard event covers that.
    window.Capacitor?.Plugins?.Keyboard?.addListener?.('keyboardWillShow', (info) => {
      mkRememberKeyboard(info && info.keyboardHeight);
      const a = document.activeElement;
      if (isPhone() && a && container.contains(a) && a.closest('.compose-bar')) { holdThreadPosition(); container.classList.add('compose-focused'); }
    });
    container.addEventListener('focusout', () => {
      setTimeout(() => {
        if (cq('#composeBar.mk-dock')) return; // emoji/GIF keyboard is up in the keyboard's place
        if (!container.contains(document.activeElement) || !document.activeElement.closest('.compose-bar')) container.classList.remove('compose-focused');
      }, 0);
    });
    // Reply box: ONE line when empty, grows line by line with what's typed
    // and shrinks back -- same as the student chat app's composer. CSS
    // max-height (var --compose-max-h, set by the drag handle) is where it
    // stops growing and scrolls inside. Re-fit after every render() too, so
    // a restored draft or a cleared box after Send gets the right height.
    const COMPOSE_MAX_KEY = 'crm-compose-max-h';
    const composeMaxH = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--compose-max-h')) || 120;
    const setComposeMaxH = (px) => document.documentElement.style.setProperty('--compose-max-h', Math.max(120, Math.min(360, Math.round(px))) + 'px');
    try { const saved = Number(localStorage.getItem(COMPOSE_MAX_KEY)); if (saved) setComposeMaxH(saved); } catch {}
    // ── Staged pictures/videos (multi-attach, Lee 2026-12-24) ───────────
    // composePendingMediaByContact[cid] is a list of { id, url, kind,
    // preview, uploading, pct } (an old single URL string still reads fine).
    // Nothing sends until Send; tap a picture to draw on it, ✕ removes.
    const mediaKindOf = (u) => /\.(mp4|mov|webm|m4v)(\?|$)/i.test(u) ? 'video' : /\.(mp3|m4a|ogg|wav|amr)(\?|$)/i.test(u) ? 'audio' : /\.gif(\?|$)|giphy\.com/i.test(u) ? 'gif' : 'image';
    function pendingMedia(cid) {
      const v = cid && state.composePendingMediaByContact[cid];
      if (!v) return [];
      return typeof v === 'string' ? [{ id: 'm0', url: v, kind: mediaKindOf(v) }] : v;
    }
    function setPendingMedia(cid, arr) { if (!cid) return; if (arr.length) state.composePendingMediaByContact[cid] = arr; else delete state.composePendingMediaByContact[cid]; }
    function addPendingMedia(cid, item) {
      const it = { id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), kind: item.url ? mediaKindOf(item.url) : 'image', ...item };
      setPendingMedia(cid, [...pendingMedia(cid), it]);
      return it;
    }
    const patchPendingMedia = (cid, id, patch) => setPendingMedia(cid, pendingMedia(cid).map(m => m.id === id ? { ...m, ...patch } : m));
    const readyMediaUrls = (cid) => pendingMedia(cid).filter(m => m.url && !m.uploading).map(m => m.url);
    const mediaUploading = (cid) => pendingMedia(cid).some(m => m.uploading);
    async function ensureMmsMedia() {
      if (!window.MmsMedia) await new Promise((resolve, reject) => { const sc = document.createElement('script'); sc.src = '/mms-media.js'; sc.onload = resolve; sc.onerror = reject; document.head.appendChild(sc); });
    }
    function mediaStripHtml(cid) {
      const items = pendingMedia(cid);
      if (!items.length) return '';
      return `<div class="compose-media-strip" id="composeMediaStrip">${items.map(m => {
        const src = escapeHtml(m.preview || m.url || '');
        const inner = m.kind === 'video' ? `<video src="${src}#t=0.1" muted playsinline preload="metadata"></video><span class="cmi-tag">VIDEO</span>`
          : m.kind === 'audio' ? '<span class="cmi-tag">AUDIO</span>'
          : `<img src="${src}" alt=""/>${m.kind === 'image' && !m.uploading ? `<span class="cmi-draw">${MK_PENCIL_SVG.replace('width="15" height="15"', 'width="12" height="12"').replace(/currentColor/g, '#fff')}</span>` : ''}`;
        return `<div class="compose-media-item${m.uploading ? ' uploading' : ''}" data-mi="${m.id}" data-pct="${m.uploading ? (m.pct ? m.pct + '%' : '…') : ''}" title="${m.kind === 'image' ? 'Tap to draw on it' : m.kind === 'video' ? 'Tap to watch' : ''}">${inner}<button type="button" class="cmi-x" data-mi-x="${m.id}" title="Remove">✕</button></div>`;
      }).join('')}<button type="button" class="compose-media-add" id="composeMediaAddBtn" title="Add more pictures or videos">+</button></div>`;
    }
    // Redraw just the strip (upload progress) -- a full render per tick would
    // rebuild the whole reply bar.
    function refreshMediaStrip() {
      const cid = state.contactId;
      const el = cq('#composeMediaStrip');
      if (!el) { render(); return; }
      const html = mediaStripHtml(cid);
      if (!html) { el.remove(); updateSmsCounter(); return; }
      el.outerHTML = html;
      wireMediaStrip();
    }
    function wireMediaStrip() {
      const strip = cq('#composeMediaStrip');
      if (!strip) return;
      strip.onclick = async (e) => {
        const cid = state.contactId;
        if (e.target.closest('#composeMediaAddBtn')) { pickComposeFiles(); return; }
        const x = e.target.closest('[data-mi-x]');
        if (x) { const gone = pendingMedia(cid).find(m => m.id === x.dataset.miX); if (gone?.preview) try { URL.revokeObjectURL(gone.preview); } catch {} setPendingMedia(cid, pendingMedia(cid).filter(m => m.id !== x.dataset.miX)); refreshMediaStrip(); return; }
        const cell = e.target.closest('[data-mi]');
        const m = cell && pendingMedia(cid).find(it => it.id === cell.dataset.mi);
        if (!m || m.uploading) return;
        if (m.kind === 'video') { window.CrmLightbox?.open(m.preview || m.url, { video: true }); return; }
        if (m.kind !== 'image') { window.CrmLightbox?.open(m.preview || m.url); return; }
        if (!window.CrmMarkup) return;
        const blob = await window.CrmMarkup.edit(m.preview || m.url);
        if (!blob) return;
        const preview = URL.createObjectURL(blob);
        patchPendingMedia(cid, m.id, { preview, uploading: true, pct: 0 });
        refreshMediaStrip();
        try { await ensureMmsMedia(); const url = await window.MmsMedia.upload(blob); patchPendingMedia(cid, m.id, { url, uploading: false }); }
        catch (err) { patchPendingMedia(cid, m.id, { uploading: false, preview: m.preview }); showToast(err.message || 'Could not save the drawing', true); }
        if (state.contactId === cid) refreshMediaStrip();
      };
    }
    // Pictures shrink to a phone-size copy (MmsMedia.prepare); videos upload
    // as they are with a % on the thumbnail.
    async function stageComposeFiles(files) {
      const cid = state.contactId;
      if (!cid || !files?.length) return;
      try { await ensureMmsMedia(); } catch { showToast('Could not load the uploader', true); return; }
      for (const file of files) {
        const isVid = /^video\//.test(file.type) || /\.(mov|mp4|m4v|webm)$/i.test(file.name || '');
        if (!isVid && !/^image\//.test(file.type)) { showToast('Pick pictures or videos', true); continue; }
        const it = addPendingMedia(cid, { kind: isVid ? 'video' : file.type === 'image/gif' ? 'gif' : 'image', preview: URL.createObjectURL(file), uploading: true, pct: 0 });
        (async () => {
          try {
            let url;
            if (isVid) url = await window.MmsMedia.uploadVideo(file, (pct) => { patchPendingMedia(cid, it.id, { pct }); if (state.contactId === cid) { const c = cq(`[data-mi="${it.id}"]`); if (c) c.dataset.pct = pct + '%'; } });
            else { const { blob } = await window.MmsMedia.prepare(file); url = await window.MmsMedia.upload(blob); }
            patchPendingMedia(cid, it.id, { url, uploading: false });
          } catch (err) {
            setPendingMedia(cid, pendingMedia(cid).filter(m => m.id !== it.id));
            showToast(err.message || 'Could not attach that file', true);
          }
          if (state.contactId === cid) refreshMediaStrip();
        })();
      }
      refreshMediaStrip();
    }
    async function pickComposeFiles() {
      try { await ensureMmsMedia(); } catch { return; }
      const files = await window.MmsMedia.pickFiles({ accept: 'image/*,video/*', multiple: true });
      if (files.length) { closeComposeMk(false); stageComposeFiles(files); }
    }

    function fitComposeBody() {
      const ta = cq('#composeBody');
      if (!ta) return;
      // Measured on an off-screen copy: collapsing the real box to 'auto'
      // on every key made the page and the cursor jump on phones (Lee,
      // 2026-12-10: pressing space hid where he was typing).
      const cs = getComputedStyle(ta);
      let m = document.getElementById('composeBodyMeasure');
      if (!m) { m = document.createElement('textarea'); m.id = 'composeBodyMeasure'; m.setAttribute('aria-hidden', 'true'); m.tabIndex = -1; m.style.cssText = 'position:fixed;left:-9999px;top:0;visibility:hidden;height:0;min-height:0;max-height:none;overflow:hidden;'; document.body.appendChild(m); }
      for (const k of ['boxSizing', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth', 'borderTopWidth', 'borderBottomWidth', 'whiteSpace', 'wordBreak', 'overflowWrap', 'tabSize']) m.style[k] = cs[k];
      m.style.width = ta.getBoundingClientRect().width + 'px';
      m.value = ta.value;
      const oneLine = (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.35) + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + 2;
      // Never shorter than one full line (Android's WebView can under-report scrollHeight).
      const h = Math.max(m.scrollHeight + 2, oneLine) + 'px';
      if (ta.style.height !== h) {
        const st = ta.scrollTop;
        ta.style.height = h;
        ta.scrollTop = st;
      }
      // One line: icons sit centered on the box; taller: they drop to the bottom.
      ta.closest('.compose-row')?.classList.toggle('multi-line', parseFloat(h) > oneLine + 4);
      updateSmsCounter();
      fitComposeToScreen();
    }
    // The icons and Send stay on screen however long the message is (Lee,
    // 2026-12-27): the box never gets taller than the room actually visible
    // above the keyboard, so only the text inside it scrolls. Where the
    // keyboard covers the page instead of shrinking it (iPhone browsers), the
    // panel is padded up by the covered part.
    function fitComposeToScreen() {
      const ta = cq('#composeBody'), bar = cq('#composeBar');
      if (!ta || !bar || !container.contains(bar) || !container.offsetHeight) return;
      const vv = window.visualViewport, box = container.getBoundingClientRect();
      const visTop = vv ? vv.offsetTop : 0, visBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
      const typing = isPhone() && ['composeBody', 'composeSubject'].includes(document.activeElement?.id) && bar.contains(document.activeElement);
      // Pinch-zoomed pages also have a small visual viewport: not a keyboard.
      const covered = typing && (!vv || vv.scale < 1.05) ? Math.round(box.bottom - visBottom) : 0;
      const pad = covered > 60 ? covered + 'px' : '';
      if (container.style.paddingBottom !== pad) container.style.paddingBottom = pad;
      let used = bar.offsetHeight - ta.offsetHeight;
      for (const el of container.children) {
        if (el === bar || el.id === 'chatThread') continue;
        const pos = getComputedStyle(el).position;
        if (pos !== 'absolute' && pos !== 'fixed') used += el.offsetHeight;
      }
      const room = Math.min(box.bottom, pad ? visBottom : box.bottom) - Math.max(box.top, typing ? visTop : box.top);
      const fit = Math.max(60, Math.floor(room - used - 30)) + 'px'; // 30: a sliver of the thread
      if (container.style.getPropertyValue('--compose-fit-h') === fit) return;
      const before = ta.offsetHeight;
      container.style.setProperty('--compose-fit-h', fit);
      if (ta.offsetHeight < before && document.activeElement === ta) showComposeCaret(ta);
    }
    // The box just got shorter: keep the line being typed in view.
    function showComposeCaret(ta) {
      const m = document.getElementById('composeBodyMeasure');
      if (!m) return;
      const full = m.value;
      m.value = ta.value.slice(0, ta.selectionEnd);
      const y = m.scrollHeight;
      m.value = full;
      const line = parseFloat(getComputedStyle(ta).lineHeight) || 21;
      if (y > ta.scrollTop + ta.clientHeight) ta.scrollTop = y - ta.clientHeight;
      else if (y - line * 2 < ta.scrollTop) ta.scrollTop = Math.max(0, y - line * 2);
    }
    let fitRaf = 0, fitLate = 0;
    const refitCompose = () => {
      cancelAnimationFrame(fitRaf); fitRaf = requestAnimationFrame(fitComposeToScreen);
      clearTimeout(fitLate); fitLate = setTimeout(fitComposeToScreen, 320); // after the header's slide
    };
    container.addEventListener('focusin', refitCompose);
    container.addEventListener('focusout', refitCompose);
    window.addEventListener('resize', refitCompose);
    if (window.visualViewport) { window.visualViewport.addEventListener('resize', refitCompose); window.visualViewport.addEventListener('scroll', refitCompose); }
    // SMS tab character counter (toolbar, right of Summary). Plain GSM text
    // is 160 chars in one segment / 153 per segment when split; one bullet,
    // emoji or curly quote switches the whole text to UCS-2 (70 / 67).
    // Carriers reject past ~10 segments (Twilio 30019) -- red from 11 up.
    const GSM_CHARS = "@\u00a3$\u00a5\u00e8\u00e9\u00f9\u00ec\u00f2\u00c7\n\u00d8\u00f8\r\u00c5\u00e5\u0394_\u03a6\u0393\u039b\u03a9\u03a0\u03a8\u03a3\u0398\u039e\u00c6\u00e6\u00df\u00c9 !\"#\u00a4%&'()*+,-./0123456789:;<=>?\u00a1ABCDEFGHIJKLMNOPQRSTUVWXYZ\u00c4\u00d6\u00d1\u00dc\u00a7\u00bfabcdefghijklmnopqrstuvwxyz\u00e4\u00f6\u00f1\u00fc\u00e0";
    const GSM_EXT = "^{}\\[~]|\u20ac";
    function smsSegments(text) {
      let gsm = true, units = 0;
      for (const ch of text) {
        if (GSM_CHARS.includes(ch)) units += 1;
        else if (GSM_EXT.includes(ch)) units += 2;
        else { gsm = false; break; }
      }
      if (!gsm) units = text.length; // UTF-16 code units, as carriers count them
      const one = gsm ? 160 : 70, per = gsm ? 153 : 67;
      return { units, gsm, segs: units === 0 ? 0 : units <= one ? 1 : Math.ceil(units / per) };
    }
    function updateSmsCounter() {
      const el = cq('#smsCharCounter');
      const ta = cq('#composeBody');
      if (!el || !ta) return;
      if (state.contactId && pendingMedia(state.contactId).length) {
        // A picture makes it one MMS: up to 1,600 characters, emoji fine, one price.
        const len = [...ta.value].length;
        el.textContent = `${len} / 1600 chars \u00b7 picture msg`;
        el.classList.toggle('over', len > 1600);
        el.classList.remove('ucs');
        el.title = 'Picture message: the picture plus up to 1,600 characters (emoji included) go out as one message, one price.';
        return;
      }
      const { units, gsm, segs } = smsSegments(ta.value);
      el.textContent = `${units} chars \u00b7 ${segs} seg${segs === 1 ? '' : 's'}`;
      el.classList.toggle('over', segs > 10);
      el.classList.toggle('ucs', !gsm && segs <= 10);
      el.title = segs > 10 ? 'Too long -- carriers reject texts over 10 segments. Split it up.'
        : !gsm ? 'A bullet, emoji or curly quote is in this text -- each segment only holds 70 characters.'
        : 'Plain text: 160 characters in one segment, 153 per segment after that. Max 10 segments.';
    }
    container.addEventListener('input', (e) => { if (e.target.id === 'composeBody') fitComposeBody(); });
    (window.visualViewport || window).addEventListener('resize', () => {
      if (!container.classList.contains('compose-focused')) return;
      const h = viewportH();
      if (h < fullViewportH - 150) keyboardSeen = true;
      else if (keyboardSeen && h >= fullViewportH - 60) { keyboardSeen = false; document.activeElement?.blur?.(); container.classList.remove('compose-focused'); }
    });

    const isFull = config.layout === 'full';
    const state = {
      contactId: config.contactId || null,
      threadItems: [],
      composeChannel: config.initialChannel || readStoredChannel(config.contactId) || 'email',
      lockChannelOnce: !!(config.lockInitialChannel && config.initialChannel),
      composeView: 'compose', // 'compose' | 'summary'
      composeReplyTo: null, // { subject, quotedHtml, quotedMeta } | null
      aiAssistAvailable: false,
      composeBarHeight: null,
      // Keyed by contactId, not a single string -- render() rebuilds
      // #composeBody's whole DOM node from scratch on every call (a new
      // inbound message for the currently-open conversation triggers exactly
      // this), which used to wipe out whatever the staff member was mid-
      // typing. Keying by contact (not just one bare string) means switching
      // to a different conversation and back doesn't leak one contact's
      // half-written reply into another's compose box.
      composeDraftByContact: draftStore('body'),
      composeSubjectByContact: draftStore('subject'),
      composeModeByContact: draftStore('mode'), // 'sms' | 'email' | 'reply' the draft was typed in
      emailBuilderDraftByContact: draftStore('builder'), // JSON { subject, html }
      // A GIF picked from the compose bar's own picker -- staged here (not
      // sent immediately) exactly like a typed draft, so it goes out
      // together with whatever's in the textarea on the next real Send
      // click, same as any other attachment-before-sending flow. Also
      // per-contact for the same reason composeDraftByContact is.
      composePendingMediaByContact: {},
      upcomingBooking: null, // the contact's soonest confirmed, not-yet-happened public booking, or null
      // null = unknown/one-way (Mark Done always available, never shows
      // "Mark Not Done" until this instance itself has toggled it once) --
      // see contact-detail.html's config, which has no cheap way to look up
      // a single contact's current done-state without a new backend route.
      done: config.initialDone === undefined ? null : config.initialDone,
    };

    function getContact() { return config.getContact ? config.getContact() : null; }
    function markDoneLabel() { return state.done ? 'Mark Not Done' : 'Mark Done'; }

    // Tasks/Notes/Calls/Schedule/Booking all anchor along the same actions
    // row -- opening one used to just add it on top of whatever else was
    // already open instead of replacing it, letting all five stack up at
    // once. Called at the start of each one's own toggle whenever it's
    // about to open, so only ever one is visible at a time.
    function closeAllActionPanels() {
      setDrawer(null);
      ['bookingPanel'].forEach(id => cq('#' + id)?.classList.remove('open'));
    }
    // Tasks / Notes / Low Ticket / Calls / Application (Lee, 2026-11-27): the
    // open one fills the chat area from the buttons down to the reply bar
    // (the thread hides behind it) and stays until its button is tapped
    // again -- readable text instead of a cramped dropdown. The panel's node
    // moves into #chatDrawer, so its own handlers keep working.
    const DRAWERS = { taskPanel: 'chatAddTaskBtn', notePanel: 'chatAddNoteBtn', purchasesPanel: 'chatPurchasesBtn', callsPanel: 'chatViewCallsBtn', appPanel: 'chatAppBtn' };
    function setDrawer(panelId) {
      const drawer = cq('#chatDrawer');
      for (const [id, btnId] of Object.entries(DRAWERS)) {
        const p = cq('#' + id);
        const on = id === panelId && !!p;
        if (p) { p.classList.toggle('open', on); if (on && drawer && p.parentElement !== drawer) drawer.appendChild(p); }
        cq('#' + btnId)?.classList.toggle('active', on);
      }
      const open = !!(panelId && drawer && cq('#' + panelId));
      container.classList.toggle('drawer-open', open);
      state.openDrawer = open ? panelId : null;
      if (drawer) drawer.scrollTop = 0;
    }
    function drawerToggle(panelId, forceOpen) {
      const opening = forceOpen === undefined ? state.openDrawer !== panelId : !!forceOpen;
      if (opening) { cq('#bookingPanel')?.classList.remove('open'); setDrawer(panelId); }
      else if (state.openDrawer === panelId) setDrawer(null);
      return opening;
    }

    // ── Task popover ────────────────────────────────────────────────────
    function taskPanelRowHtml(t) {
      return `
        <div class="task-panel-row${t.done ? ' done' : ''}" data-task-row="${t.id}">
          <button type="button" data-task-delete="${t.id}" title="Delete">&times;</button>
          ${t.dueAt ? `<span class="task-panel-due">${fmtDueCompact(t.dueAt)}</span>` : '<span class="task-panel-due">No date</span>'}
          <input type="text" data-task-title="${t.id}" value="${escapeHtml(t.title)}"/>
        </div>
      `;
    }
    // A scheduled send (compose bar's own Schedule button) surfaced here too
    // -- it's a real pending to-do exactly like a task ("this goes out at
    // this time"), and used to only be visible from the compose bar's own
    // calendar icon, easy to lose track of. Read-only text + Cancel (the
    // actual edit surface stays the compose bar's own scheduled list); same
    // /api/inbox/scheduled endpoints renderComposeSchedulePanel already uses.
    function scheduledPanelRowHtml(m) {
      const when = new Date(m.scheduledAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
      const label = m.channel === 'email' ? 'Scheduled email' : 'Scheduled SMS';
      const preview = escapeHtml((m.body || m.subject || '').replace(/\s+/g, ' ').trim().slice(0, 60));
      return `
        <div class="task-panel-row scheduled-send-row" data-scheduled-row="${m.id}">
          <button type="button" data-scheduled-cancel="${m.id}" title="Cancel scheduled send">&times;</button>
          <span class="task-panel-due">${when}</span>
          <span class="scheduled-send-label">${label}${preview ? ': ' + preview : ''}</span>
        </div>
      `;
    }
    async function renderTaskPanel() {
      const list = cq('#taskPanelList');
      if (!list) return;
      const contactId = state.contactId;
      const tasks = state.threadItems.filter(i => i.itemType === 'task').sort((a, b) => new Date(a.dueAt || a.createdAt) - new Date(b.dueAt || b.createdAt));
      let scheduled = [];
      if (contactId) {
        const r = await fetch('/api/inbox/scheduled?contactId=' + encodeURIComponent(contactId)).catch(() => null);
        if (r?.ok) scheduled = (await r.json()).items || [];
      }
      if (state.contactId !== contactId) return; // superseded by a later switchContact/loadThread
      // Notes live here too (Lee 2026-12-08): one timeline, oldest at the
      // top, upcoming tasks at the bottom by the add box. A note is an entry
      // added without a date -- stamped with when it was written.
      const notes = state.threadItems.filter(i => i.itemType === 'note');
      const rows = [
        ...notes.map(n => ({ at: n.at, html: notePanelRowHtml(n) })),
        ...tasks.map(t => ({ at: t.dueAt || t.createdAt, html: taskPanelRowHtml(t) })),
        ...scheduled.map(m => ({ at: m.scheduledAt, html: scheduledPanelRowHtml(m) })),
      ].sort((a, b) => new Date(a.at) - new Date(b.at));
      const rowsHtml = rows.map(r => r.html).join('');
      list.innerHTML = rowsHtml || '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">No tasks or notes yet.</div>';
      wireNoteRows(list, renderTaskPanel);
      requestAnimationFrame(() => { const d = cq('#chatDrawer'); if (d && d.contains(list)) d.scrollTop = d.scrollHeight; });
      list.querySelectorAll('[data-task-title]').forEach(inp => {
        const commit = async () => {
          const id = inp.dataset.taskTitle;
          const title = inp.value.trim();
          if (!title) { inp.value = state.threadItems.find(i => i.id === id)?.title || ''; return; }
          await fetch('/api/tasks/' + id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) });
          const t = state.threadItems.find(i => i.id === id); if (t) t.title = title;
        };
        inp.addEventListener('blur', commit);
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
      });
      list.querySelectorAll('[data-task-delete]').forEach(btn => btn.onclick = async () => {
        const id = btn.dataset.taskDelete;
        await fetch('/api/tasks/' + id, { method: 'DELETE' });
        state.threadItems = state.threadItems.filter(i => i.id !== id);
        renderTaskPanel();
      });
      list.querySelectorAll('[data-scheduled-cancel]').forEach(btn => btn.onclick = async () => {
        if (!confirm('Cancel this scheduled message?')) return;
        await fetch('/api/inbox/scheduled/' + btn.dataset.scheduledCancel + '/cancel', { method: 'POST' });
        showToast('Scheduled message cancelled');
        renderTaskPanel();
      });
    }
    function _toggleTaskPanel(forceOpen) {
      if (!cq('#taskPanel')) return;
      const opening = drawerToggle('taskPanel', forceOpen);
      if (opening) {
        cq('#taskPanelTitle').value = '';
        cq('#taskPanelDate').value = '';
        cq('#taskPanelTime').value = '';
        renderTaskPanel();
      }
    }
    async function _submitNewTask() {
      const titleEl = cq('#taskPanelTitle');
      const title = titleEl.value.trim();
      if (!title) { showToast('Title is required', true); return; }
      const dateVal = cq('#taskPanelDate').value;
      const timeVal = cq('#taskPanelTime').value;
      const dueAt = dateVal ? new Date(`${dateVal}T${timeVal || '00:00'}`).toISOString() : null;
      if (!dueAt) {
        // No date = a note, stamped now (like a task that already happened).
        const rn = await fetch('/api/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactId: state.contactId, text: title }) });
        if (!rn.ok) { showToast('Could not save', true); return; }
        const { note } = await rn.json();
        state.threadItems.push({ ...note, itemType: 'note', at: note.createdAt });
        titleEl.value = '';
        cq('#taskPanelTime').value = '';
        renderTaskPanel();
        return;
      }
      const r = await fetch('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'task', contactId: state.contactId, title, dueAt }) });
      const { task } = await r.json();
      state.threadItems.push({ ...task, itemType: 'task', at: task.dueAt || task.createdAt });
      titleEl.value = '';
      cq('#taskPanelDate').value = '';
      cq('#taskPanelTime').value = '';
      renderTaskPanel();
    }

    // ── Note popover ────────────────────────────────────────────────────
    function notePanelRowHtml(n) {
      return `
        <div class="task-panel-row" data-note-row="${n.id}">
          <button type="button" data-note-delete="${n.id}" title="Delete">&times;</button>
          <span class="task-panel-due">${fmtDueCompact(n.at)}</span>
          <input type="text" data-note-text="${n.id}" value="${escapeHtml(n.text)}"/>
        </div>
      `;
    }
    function renderNotePanel() {
      const list = cq('#notePanelList');
      if (!list) return;
      const notes = state.threadItems.filter(i => i.itemType === 'note').sort((a, b) => new Date(b.at) - new Date(a.at));
      list.innerHTML = notes.length ? notes.map(notePanelRowHtml).join('') : '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">No notes yet.</div>';
      wireNoteRows(list, renderNotePanel);
    }
    function wireNoteRows(list, rerender) {
      list.querySelectorAll('[data-note-text]').forEach(inp => {
        const commit = async () => {
          const id = inp.dataset.noteText;
          const text = inp.value.trim();
          if (!text) { inp.value = state.threadItems.find(i => i.id === id)?.text || ''; return; }
          await fetch('/api/notes/' + id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
          const n = state.threadItems.find(i => i.id === id); if (n) n.text = text;
        };
        inp.addEventListener('blur', commit);
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
      });
      list.querySelectorAll('[data-note-delete]').forEach(btn => btn.onclick = async () => {
        const id = btn.dataset.noteDelete;
        await fetch('/api/notes/' + id, { method: 'DELETE' });
        state.threadItems = state.threadItems.filter(i => i.id !== id);
        rerender();
      });
    }
    // Read-only list of every call logged for this contact (calls_backend.js
    // -- both "Call From Personal Phone" and "Call From CRM") -- no add/
    // delete, so unlike the task/note panels this only ever renders
    // state.threadItems, already loaded for the thread itself, never its own
    // fetch. Newest first, same as notes.
    // Call history (Lee, 2026-11-27): newest first, date + length, the
    // recording right there to play, and the staff-only summary in an
    // accordion under each call.
    function callPanelRowHtml(c) {
      const crm = c.sourceType === 'crm_call';
      const ci = crm ? callInfo(c) : null;
      const title = crm ? ci.title : (c.subject || 'Call');
      const when = new Date(c.at).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
      const meta = [when, crm && ci.answered ? ci.clock : '', crm ? (c.from || '').split(' ')[0] : (c.bodyPreview || '')].filter(Boolean).join(' · ');
      const hasRec = crm && !!(c.recordingDriveId || callRecordingLink(c));
      const extLink = !crm ? callRecordingLink(c) : null;
      const player = hasRec
        ? (window.PRAVoicePlayer ? window.PRAVoicePlayer.html({ src: '/api/calls/recording/' + encodeURIComponent(c.id), duration: c.recordingDuration || (ci && ci.secs) }) : `<audio controls preload="none" src="/api/calls/recording/${encodeURIComponent(c.id)}"></audio>`)
        : extLink ? `<a class="cd-call-link" href="${escapeHtml(extLink)}" target="_blank" rel="noopener noreferrer">Play recording</a>`
        : crm && /^Recording is processing/.test(c.body || '') ? '<div class="pra-muted cd-call-note">Recording processing…</div>' : '';
      const sum = c.callSummary || '';
      const cls = crm ? (ci.voicemail ? ' voicemail' : ci.answered ? '' : ' missed') : '';
      return `
        <div class="cd-call${cls}">
          <button type="button" class="cd-call-head" ${sum ? `data-call-acc="${escapeHtml(c.id)}"` : 'disabled'}>
            <span class="cd-call-ic">${crm ? ci.icon : CALL_ICON_OUT}</span>
            <span class="cd-call-text"><b>${escapeHtml(title)}</b><span>${escapeHtml(meta)}</span></span>
            ${sum ? '<span class="cd-call-chev" aria-hidden="true">&#8250;</span>' : ''}
          </button>
          ${player ? `<div class="cd-call-player">${player}</div>` : ''}
          ${sum ? `<div class="cd-call-sum"><div class="call-log-rec-label">Summary · staff only</div>${escapeHtml(sum)}</div>` : callSummaryPending(c) ? CALL_SUMMARY_PENDING_HTML : ''}
        </div>
      `;
    }
    function renderCallsPanel() {
      const list = cq('#callsPanelList');
      if (!list) return;
      const calls = state.threadItems.filter(i => i.itemType === 'call').sort((a, b) => new Date(b.at) - new Date(a.at));
      list.innerHTML = calls.length ? calls.map(callPanelRowHtml).join('') : '<div class="cd-empty">No calls yet.</div>';
      list.querySelectorAll('[data-call-acc]').forEach(b => b.onclick = () => b.closest('.cd-call').classList.toggle('open'));
    }
    // Application (Lee, 2026-11-27): every application this lead filled in --
    // booking answers and form submissions -- newest open, the rest folded.
    function applicationList() {
      const out = [];
      for (const b of state.bookings || []) {
        const fa = b.formAnswers || {}, labels = b.formAnswerLabels || {};
        const codeKeys = new Set(Object.keys(labels).filter(k => labels[k]));
        const qa = Object.entries(fa).filter(([k, v]) => v !== '' && v != null && !codeKeys.has(k)).map(([q, a]) => ({ q, a: Array.isArray(a) ? a.join(', ') : String(a) }));
        if (qa.length) out.push({ title: b.eventType?.name || 'Booking', at: b.createdAt || b.startAt, qa });
      }
      for (const f of state.threadItems.filter(i => i.itemType === 'form' && i.body)) {
        const qa = f.body.split(/\n{2,}/).map(x => { const k = x.indexOf(': '); return k < 0 ? { q: '', a: x } : { q: x.slice(0, k), a: x.slice(k + 2) }; });
        out.push({ title: String(f.subject || 'Form').replace(/^Form:\s*/, ''), at: f.at, qa });
      }
      // Old Calendly applications (2026-12-05): the Close import kept
      // Calendly's "New Event:" notification email, whose Questions section
      // holds the answers (<strong>question</strong> then the answer).
      for (const e of state.threadItems.filter(i => i.itemType === 'email' && /^New Event:/i.test(i.subject || '') && String(i.body || '').includes('Questions:'))) {
        const html = String(e.body);
        let seg = html.slice(html.indexOf('Questions:'));
        const stop = seg.search(/View event/i);
        if (stop > 0) seg = seg.slice(0, stop);
        const toText = (s, sep) => new DOMParser().parseFromString(s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n'), 'text/html').body.textContent.split('\n').map(t => t.trim()).filter(Boolean).join(sep);
        const qa = [];
        for (const m of seg.matchAll(/<strong[^>]*>([\s\S]*?)<\/strong>([\s\S]*?)(?=<strong|$)/gi)) {
          const q = toText(m[1], ' '), a = toText(m[2], ', ');
          if (q && a) qa.push({ q, a });
        }
        const evt = String(e.subject).split(' - ').slice(2).join(' - ').trim();
        if (qa.length) out.push({ title: 'Calendly' + (evt ? ' · ' + evt : ''), at: e.at, qa });
      }
      // Nothing submitted here: the answers saved on the contact itself.
      const saved = state.savedApplication;
      if (!out.length && saved) out.push({ ...saved, at: Number.isFinite(Date.parse(saved.at)) ? saved.at : null });
      return out.sort((a, b) => new Date(b.at) - new Date(a.at));
    }
    function renderAppPanel() {
      const list = cq('#appPanelList');
      if (!list) return;
      const apps = applicationList();
      list.innerHTML = apps.length ? apps.map((a, i) => `
        <div class="cd-app${i === 0 ? ' open' : ''}">
          <button type="button" class="cd-app-head" data-app-acc><span><b>${escapeHtml(a.title)}</b><span>${a.at ? new Date(a.at).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : ''}</span></span><span class="cd-call-chev" aria-hidden="true">&#8250;</span></button>
          <div class="cd-app-body">${a.qa.map(x => `${x.q ? `<div class="q">${escapeHtml(x.q)}</div>` : ''}<div class="a">${escapeHtml(x.a)}</div>`).join('')}</div>
        </div>`).join('') : '<div class="cd-empty">No application on file.</div>';
      list.querySelectorAll('[data-app-acc]').forEach(b => b.onclick = () => b.closest('.cd-app').classList.toggle('open'));
    }
    // ── Purchases popover (Lee, 2026-11-17): every product order for this
    // contact (GET /api/hc/purchases), with a Refund button for admins.
    async function renderPurchasesPanel() {
      const list = cq('#purchasesPanelList');
      if (!list || !state.contactId) return;
      list.innerHTML = '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">Loading…</div>';
      let d = { purchases: [], canRefund: false };
      try { const r = await fetch('/api/hc/purchases?contactId=' + encodeURIComponent(state.contactId)); if (r.ok) d = await r.json(); } catch {}
      if (!d.purchases.length) { list.innerHTML = '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">No purchases.</div>'; return; }
      list.innerHTML = d.purchases.map(o => {
        const when = o.paidAt ? new Date(o.paidAt).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '';
        const lines = [escapeHtml(o.product), ...o.bumps.map(b => '+ ' + escapeHtml(b.name))].join('<br>');
        const tag = o.status === 'refunded' ? `<span style="color:#f87171;font-weight:700">REFUNDED</span>${o.refundedAt ? ' ' + new Date(o.refundedAt).toLocaleDateString([], { month: 'short', day: 'numeric' }) : ''}` : o.test ? '<span style="color:#f59e0b;font-weight:700">TEST</span>' : '<span style="color:#22c55e;font-weight:700">PAID</span>';
        const rest = (o.total - (o.refundedAmount || 0)).toFixed(2);
        const half = o.refundedAmount ? `<div style="font-size:.74rem;margin-top:2px;color:#f59e0b;font-weight:700">50% refunded: $${o.refundedAmount}${o.halfRefundedAt ? ' · ' + new Date(o.halfRefundedAt).toLocaleDateString([], { month: 'short', day: 'numeric' }) : ''}</div>` : '';
        const refundBtn = d.canRefund && o.status === 'paid' ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">${o.refundedAmount || !Number(o.half) ? '' : `<button class="pra-btn pra-btn-sm pra-btn-danger" type="button" data-refund-order="${o.id}" data-percent="50">Refund 50% · $${o.half}</button>`}<button class="pra-btn pra-btn-sm pra-btn-ghost" type="button" data-refund-order="${o.id}" data-percent="100">${o.refundedAmount ? `Refund the rest · $${rest}` : `Refund 100% · $${o.total}`}</button></div>` : '';
        return `<div class="task-panel-row" style="display:block;padding:8px 0;border-bottom:1px solid var(--pra-border)">
          <div style="display:flex;justify-content:space-between;gap:8px"><b>$${o.total}</b><span style="font-size:.74rem">${tag}</span></div>
          <div style="font-size:.78rem;margin-top:2px">${lines}</div>
          <div class="pra-muted" style="font-size:.72rem;margin-top:2px">${when}${o.app ? ` · app: ${escapeHtml(o.app)}` : ''}</div>
          ${half}${refundBtn}
        </div>`;
      }).join('');
      list.querySelectorAll('[data-refund-order]').forEach(btn => btn.onclick = async (e) => {
        e.stopPropagation();
        const o = d.purchases.find(x => x.id === btn.dataset.refundOrder);
        const percent = Number(btn.dataset.percent), label = btn.textContent;
        const amount = percent === 50 ? o.half : (o.total - (o.refundedAmount || 0)).toFixed(2);
        const effect = percent === 50 ? 'They keep the program and the app. This runs the "Product is 1/2 refunded" flows.' : 'This also turns off their PRA app access and runs the "Product is refunded" flows.';
        if (!confirm(`Refund $${amount} for ${o.product}${o.test ? ' (TEST order, no PayPal)' : ' through PayPal'}?\n\n${effect} It can't be undone.`)) return;
        btn.disabled = true; btn.textContent = 'Refunding…';
        try {
          const r = await fetch('/api/hc/refund', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: o.id, percent }) });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok) { showToast(j.error || 'Refund failed', true); btn.disabled = false; btn.textContent = label; return; }
          showToast(`Refunded $${amount}`);
          renderPurchasesPanel();
        } catch { showToast('Refund failed', true); btn.disabled = false; btn.textContent = label; }
      });
    }
    function _togglePurchasesPanel(forceOpen) {
      if (!cq('#purchasesPanel')) return;
      if (drawerToggle('purchasesPanel', forceOpen)) renderPurchasesPanel();
    }
    function _toggleCallsPanel(forceOpen) {
      if (!cq('#callsPanel')) return;
      if (drawerToggle('callsPanel', forceOpen)) renderCallsPanel();
    }
    function _toggleAppPanel(forceOpen) {
      if (!cq('#appPanel')) return;
      if (drawerToggle('appPanel', forceOpen)) renderAppPanel();
    }
    function _toggleNotePanel(forceOpen) {
      if (!cq('#notePanel')) return;
      const opening = drawerToggle('notePanel', forceOpen);
      if (opening) {
        cq('#notePanelText').value = '';
        renderNotePanel();
      }
    }
    async function _submitNewNote() {
      const textEl = cq('#notePanelText');
      const text = textEl.value.trim();
      if (!text) { showToast('Note text is required', true); return; }
      const r = await fetch('/api/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactId: state.contactId, text }) });
      const { note } = await r.json();
      state.threadItems.push({ ...note, itemType: 'note', at: note.createdAt });
      textEl.value = '';
      renderNotePanel();
    }

    // ── Schedule-a-meeting popover ──────────────────────────────────────
    function schedulePanelRowHtml(m) {
      const when = new Date(m.startISO).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
      return `
        <div class="schedule-panel-row" data-meeting-row="${m.id}">
          <button type="button" data-meeting-cancel="${m.id}" title="Cancel meeting">&times;</button>
          <span class="schedule-panel-when">${escapeHtml(m.title)}<br>${when} · ${m.durationMinutes} min${m.calendarEventLink ? ` · <a href="${escapeHtml(m.calendarEventLink)}" target="_blank" rel="noopener noreferrer">View</a>` : ''}</span>
        </div>
      `;
    }
    async function renderSchedulePanel() {
      const list = cq('#schedulePanelList');
      if (!list) return;
      const contactId = state.contactId;
      if (!contactId) { list.innerHTML = '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">Match this conversation to a contact first.</div>'; return; }
      list.innerHTML = '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">Loading…</div>';
      const r = await fetch('/api/meetings?contactId=' + encodeURIComponent(contactId));
      const { meetings } = r.ok ? await r.json() : { meetings: [] };
      if (state.contactId !== contactId) return; // superseded by a later switchContact
      const upcoming = (meetings || []).filter(m => m.status === 'scheduled' && new Date(m.startISO).getTime() > Date.now());
      list.innerHTML = upcoming.length ? upcoming.map(schedulePanelRowHtml).join('') : '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">No upcoming meetings.</div>';
      list.querySelectorAll('[data-meeting-cancel]').forEach(btn => btn.onclick = async () => {
        if (!confirm('Cancel this meeting?')) return;
        await fetch('/api/meetings/' + btn.dataset.meetingCancel, { method: 'DELETE' });
        showToast('Meeting cancelled');
        renderSchedulePanel();
        loadThread();
        config.onMeetingChanged?.(contactId);
      });
    }
    // ── Booked-call badge (public booking calendar, NOT the ad-hoc
    // /api/meetings above) -- shows the contact's soonest upcoming booking
    // and lets staff cancel it directly, same admin endpoint the Bookings
    // tab's own cancel button uses. Notifies the contact on cancel per
    // whatever's configured in that event type's Cancellation Notification
    // settings (scheduling_backend.js's sendCancellationNotification).
    function bookingPanelHtml() {
      const b = state.upcomingBooking;
      if (!b) return '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">No upcoming booked call.</div>';
      const when = new Date(b.startAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
      return `
        <div class="schedule-panel-row">
          <span class="schedule-panel-when">${escapeHtml(b.eventType?.name || 'Booked call')}<br>${when}</span>
        </div>
        <div class="task-panel-footer" style="gap:8px">
          <button class="pra-btn pra-btn-sm" id="bookingPanelReschedBtn" type="button" style="flex:1">Reschedule</button>
          <button class="pra-btn pra-btn-ghost pra-btn-sm" id="bookingPanelCancelBtn" type="button" style="flex:1">Cancel Booking</button>
        </div>
      `;
    }
    // The header sub-line's own green "booked" link -- a second, always-
    // visible way into the exact same cancel panel as the chatBookingBtn
    // icon (shares _toggleBookingPanel/renderBookingPanel with it), so the
    // actual date/time is readable at a glance instead of only behind a
    // hover tooltip on the icon.
    // Day, then the time in Alaska, in this device's zone, and in the contact's
    // zone (left out when we don't know it). Lee, 2026-12-29: 4:15 PM Alaska read
    // 5:15 PM on his phone in California and looked like a second booking.
    function bookingWhenHtml(b) {
      const AK = 'America/Anchorage', at = new Date(b.startAt);
      const day = (tz) => at.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' });
      const akDay = day(AK);
      const part = (tz, whose) => {
        try {
          const time = at.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
          const abbr = tz === AK ? 'AST' : (new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(at).find(p => p.type === 'timeZoneName')?.value || '');
          const otherDay = day(tz) === akDay ? '' : at.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' }) + ' ';
          return `<span class="cbl-tz" title="${whose}">${otherDay}${time} ${escapeHtml(abbr)}</span>`;
        } catch { return ''; }
      };
      const mine = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return [`<span class="cbl-tz">${akDay}</span>`, part(AK, 'Alaska time'), mine && part(mine, 'Your time'), b.contactTimezone && part(b.contactTimezone, 'Their time')].filter(Boolean).join(' · ');
    }
    function bookingLinkHtml() {
      const b = state.upcomingBooking;
      if (!b) return '';
      const when = bookingWhenHtml(b);
      return `<a href="#" id="chatBookingLink" class="chat-booking-link"><span class="cbl-name">${escapeHtml(b.host || b.eventType?.name || 'Booked call')}</span><span class="cbl-sep"> — </span><span class="cbl-when">${when}</span></a>`;
    }
    function renderBookingPanel() {
      const list = cq('#bookingPanelList');
      if (!list) return;
      list.innerHTML = bookingPanelHtml();
      const reschedBtn = list.querySelector('#bookingPanelReschedBtn');
      if (reschedBtn) reschedBtn.onclick = () => {
        const b = state.upcomingBooking;
        if (!b) return;
        _toggleBookingPanel(false);
        const users = [window.crmMe, ...(window.crmTeamUsers || [])].filter(Boolean);
        const cal = String(b.calendarId || '').toLowerCase();
        const host = users.find(u => cal && String(u.calendarEmail || u.email || '').toLowerCase() === cal);
        openSchedulePopup({ kind: /gym/i.test(`${b.eventType?.name || ''} ${b.eventType?.slug || ''}`) ? 'gym' : 'online', resched: { bookingId: b.id, eventTypeId: b.eventTypeId, startAt: b.startAt, endAt: b.endAt, hostUserId: host?.id || '' } });
      };
      const cancelBtn = list.querySelector('#bookingPanelCancelBtn');
      if (cancelBtn) cancelBtn.onclick = async () => {
        const b = state.upcomingBooking;
        if (!b || !confirm(`Cancel this booking (${b.eventType?.name || 'call'})? This removes it from the calendar and notifies the contact per that call type's cancellation settings.`)) return;
        cancelBtn.disabled = true; cancelBtn.textContent = 'Cancelling…';
        const r = await fetch(`/api/scheduling/admin/bookings/${b.id}/cancel`, { method: 'POST' });
        if (!r.ok) { showToast('Could not cancel booking', true); cancelBtn.disabled = false; cancelBtn.textContent = 'Cancel Booking'; return; }
        showToast('Booking cancelled');
        state.upcomingBooking = null;
        _toggleBookingPanel(false);
        render();
        loadThread();
        config.onMeetingChanged?.(state.contactId);
      };
    }
    function _toggleBookingPanel(forceOpen) {
      const panel = cq('#bookingPanel');
      if (!panel) return;
      const opening = forceOpen === undefined ? !panel.classList.contains('open') : !!forceOpen;
      if (opening) closeAllActionPanels();
      panel.classList.toggle('open', opening);
      if (opening) {
        renderBookingPanel();
        // chatBookingBtn (and the header's own booking link that also opens
        // this same panel) can sit anywhere along the actions row, not
        // reliably near either screen edge like the fixed-position buttons
        // the generic .task-panel/.compose-schedule-panel positioning was
        // designed around -- a static left:0 or right:0 ran it off-screen
        // on a narrow phone depending on which button was clicked. Measuring
        // and shifting after layout instead of guessing a fixed side works
        // regardless of where the panel actually opened from.
        panel.style.left = '';
        const overflowRight = panel.getBoundingClientRect().right - (window.innerWidth - 8);
        if (overflowRight > 0) panel.style.left = `-${overflowRight}px`;
      }
    }
    // The green calendar by Send (Lee, 2026-11-27): the same schedule popup
    // as the Logs tab -- a staff calendar, tap a time, booked.
    function openSchedulePopup(extra) {
      const contactId = state.contactId;
      if (!contactId) { showToast('Match this conversation to a contact first', true); return; }
      const go = () => window.SchedulePopup.open({
        contactId,
        kind: getContact()?.programType === 'gym' ? 'gym' : 'online',
        ...(extra || {}),
        onDone: (changed) => { if (changed && state.contactId === contactId) { loadThread(); config.onMeetingChanged?.(contactId); } },
      });
      if (window.SchedulePopup) return go();
      const sc = document.createElement('script');
      sc.src = '/schedule-popup.js';
      sc.onload = go;
      sc.onerror = () => showToast('Could not load the calendar', true);
      document.head.appendChild(sc);
    }
    function _toggleSchedulePanel(forceOpen) {
      const panel = cq('#schedulePanel');
      if (!panel) return;
      const opening = forceOpen === undefined ? !panel.classList.contains('open') : !!forceOpen;
      if (opening) closeAllActionPanels();
      panel.classList.toggle('open', opening);
      if (opening) {
        cq('#schedulePanelTitle').value = '';
        cq('#schedulePanelDate').value = '';
        cq('#schedulePanelTime').value = '';
        cq('#schedulePanelDuration').value = '30';
        renderSchedulePanel();
      }
    }
    async function _submitNewMeeting() {
      const contactId = state.contactId;
      if (!contactId) { showToast('Match this conversation to a contact first', true); return; }
      const dateVal = cq('#schedulePanelDate').value;
      const timeVal = cq('#schedulePanelTime').value;
      if (!dateVal || !timeVal) { showToast('Pick a date and time', true); return; }
      const startISO = new Date(`${dateVal}T${timeVal}`).toISOString();
      const durationMinutes = Number(cq('#schedulePanelDuration').value);
      const title = cq('#schedulePanelTitle').value.trim();
      const btn = cq('#schedulePanelAddBtn');
      btn.disabled = true; btn.textContent = 'Scheduling…';
      const r = await fetch('/api/meetings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactId, startISO, durationMinutes, title: title || undefined }) });
      const d = await r.json();
      btn.disabled = false; btn.textContent = 'Schedule';
      if (!r.ok) { showToast(d.error || 'Could not schedule meeting', true); return; }
      showToast('Meeting scheduled');
      cq('#schedulePanelTitle').value = '';
      cq('#schedulePanelDate').value = '';
      cq('#schedulePanelTime').value = '';
      renderSchedulePanel();
      loadThread();
      config.onMeetingChanged?.(contactId);
    }

    // ── Schedule-send popover (compose bar) ────────────────────────────
    // Queues the current compose draft (email, SMS, or an in-progress
    // reply) to send later instead of now -- same fields sendComposeMessage
    // itself posts to /api/inbox/send, plus scheduledAt, posted to
    // /api/inbox/schedule instead. Button/panel ids are prefixed
    // "composeSchedule*" to stay clear of the unrelated "schedule a
        // meeting" popover above (chatScheduleBtn/schedulePanel), which books
    // a calendar call, not a future send.
    function composeSchedulePanelRowHtml(m) {
      const when = new Date(m.scheduledAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
      const label = m.channel === 'email' ? (m.subject || '(no subject)') : m.body.slice(0, 40);
      return `
        <div class="schedule-panel-row" data-scheduled-row="${m.id}">
          <button type="button" data-scheduled-cancel="${m.id}" title="Cancel">&times;</button>
          <span class="schedule-panel-when">${m.channel === 'email' ? 'Email' : 'SMS'} &middot; ${escapeHtml(label)}<br>${when}</span>
        </div>
      `;
    }
    async function renderComposeSchedulePanel() {
      const list = cq('#composeSchedulePanelList');
      if (!list) return;
      const contactId = state.contactId;
      if (!contactId) { list.innerHTML = '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">Match this conversation to a contact first.</div>'; return; }
      list.innerHTML = '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">Loading…</div>';
      const r = await fetch('/api/inbox/scheduled?contactId=' + encodeURIComponent(contactId));
      const { items } = r.ok ? await r.json() : { items: [] };
      if (state.contactId !== contactId) return; // superseded by a later switchContact
      list.innerHTML = items.length ? items.map(composeSchedulePanelRowHtml).join('') : '<div class="pra-muted" style="font-size:.78rem;padding:4px 0">Nothing scheduled yet.</div>';
      list.querySelectorAll('[data-scheduled-cancel]').forEach(btn => btn.onclick = async () => {
        if (!confirm('Cancel this scheduled message?')) return;
        await fetch('/api/inbox/scheduled/' + btn.dataset.scheduledCancel + '/cancel', { method: 'POST' });
        showToast('Scheduled message cancelled');
        renderComposeSchedulePanel();
      });
    }
    // Positions a fixed-position popover directly above (right-aligned to)
    // the button that opened it, clamped to the viewport, measured while
    // hidden so there's no visible flash at whatever position it happened
    // to render at first. See .task-panel's own CSS comment for why the
    // compose-bar popovers can't just rely on a pure CSS anchor -- a short
    // compose bar near the bottom of an overflow:hidden chat panel often
    // doesn't have room above the button for the panel's real height.
    function positionPanelAboveButton(panel, btn) {
      const margin = 8, gap = 6;
      panel.style.visibility = 'hidden';
      panel.style.maxHeight = ''; // reset any shrink a previous open left behind before measuring natural size
      panel.style.left = '0px'; panel.style.top = '0px';
      const rect = btn.getBoundingClientRect();
      const w = panel.offsetWidth;
      const naturalH = panel.offsetHeight;
      const spaceAbove = rect.top - gap - margin;
      const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
      // Prefers opening above (these buttons all live at the bottom of the
      // chat panel), but flips below when there's genuinely more room that
      // way -- and if NEITHER direction fits the panel's natural height
      // (the GIF panel's search box + grid runs taller than the emoji
      // grid), shrinks it to whatever's actually available instead of
      // overflowing the viewport edge. Confirmed live: without this, the
      // GIF panel ran ~190px past the bottom of the screen.
      const openAbove = spaceAbove >= naturalH || spaceAbove >= spaceBelow;
      const available = Math.max(80, openAbove ? spaceAbove : spaceBelow);
      const h = Math.min(naturalH, available);
      if (h < naturalH) panel.style.maxHeight = h + 'px';
      let top = openAbove ? (rect.top - h - gap) : (rect.bottom + gap);
      top = Math.max(margin, Math.min(top, window.innerHeight - h - margin));
      const left = Math.max(margin, Math.min(rect.right - w, window.innerWidth - w - margin));
      panel.style.left = left + 'px';
      panel.style.top = top + 'px';
      panel.style.visibility = '';
    }
    function _toggleComposeSchedulePanel(forceOpen) {
      const panel = cq('#composeSchedulePanel');
      const btn = cq('#composeSendBtn');
      if (!panel) return;
      const opening = forceOpen === undefined ? !panel.classList.contains('open') : !!forceOpen;
      panel.classList.toggle('open', opening);
      if (opening) {
        if (btn) positionPanelAboveButton(panel, btn);
        // 5 min out, so "now" pre-fills to a valid future time. Both date
        // AND time read from LOCAL fields (getFullYear/Month/Date, not
        // toISOString's UTC date) -- mixing a UTC date with a local time
        // used to disagree about which calendar day it is for roughly a
        // third of the day (whenever local time and UTC fall on different
        // dates), silently pre-filling a time that had already passed.
        const now = new Date(Date.now() + 5 * 60000);
        const pad = (n) => String(n).padStart(2, '0');
        cq('#composeScheduleDate').value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        cq('#composeScheduleTime').value = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
        renderComposeSchedulePanel();
      }
    }
    async function _submitScheduledSend() {
      const contactId = state.contactId;
      if (!contactId) { showToast('Match this conversation to a contact first', true); return; }
      const bodyEl = cq('#composeBody');
      const body = (bodyEl?.value || '').trim();
      if (mediaUploading(contactId)) { showToast('Still uploading -- one moment', true); return; }
      const mediaUrls = readyMediaUrls(contactId), mediaUrl = mediaUrls[0];
      if (!body && !mediaUrl) { showToast('Write a message first', true); return; }
      const dateVal = cq('#composeScheduleDate').value;
      const timeVal = cq('#composeScheduleTime').value;
      if (!dateVal || !timeVal) { showToast('Pick a date and time', true); return; }
      const scheduledAt = new Date(`${dateVal}T${timeVal}`).toISOString();
      if (new Date(scheduledAt).getTime() <= Date.now()) { showToast('Pick a time in the future', true); return; }
      const subject = state.composeChannel === 'email' ? cq('#composeSubject')?.value.trim() : undefined;
      const fromUserId = state.composeChannel === 'email' ? cq('#composeFromUserId')?.value : undefined;
      const isReply = state.composeChannel === 'email' && state.composeReplyTo;
      const btn = cq('#composeScheduleConfirmBtn');
      btn.disabled = true; btn.textContent = 'Scheduling…';
      // Wrapped -- an unhandled network failure here (a mid-deploy blip, a
      // dropped connection) used to leave the button stuck disabled on
      // "Scheduling…" forever with no toast at all, since nothing ever
      // reached the r.ok check below to reset it.
      let r = null, d = null, networkError = null;
      try {
        r = await fetch('/api/inbox/schedule', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contactId, channel: state.composeChannel, subject, body, fromUserId, scheduledAt, mediaUrl, mediaUrls: mediaUrls.length > 1 ? mediaUrls : undefined,
            quotedHtml: isReply ? state.composeReplyTo.quotedHtml : undefined,
            quotedMeta: isReply ? state.composeReplyTo.quotedMeta : undefined,
          }),
        });
        d = await r.json();
      } catch (e) {
        networkError = e;
      }
      btn.disabled = false; btn.textContent = 'Schedule';
      if (networkError || !r.ok) { showToast(d?.error || networkError?.message || 'Could not schedule', true); return; }
      // No success toast here either (same reasoning as sendComposeMessage's
      // own removed one) -- the schedule panel closing and the compose bar
      // resetting back to empty is already the confirmation, and the
      // scheduled send now shows up in the Tasks panel too if anyone wants
      // to double check it went through.
      clearDraft(contactId);
      delete state.composePendingMediaByContact[contactId];
      _toggleComposeSchedulePanel(false);
      // Same reset sendComposeMessage does after a live send -- the compose
      // bar always lands back on a fresh Send box, never left looking like a
      // reply/draft that already went out (queued, in this case, rather than
      // sent). composeChannel is left alone, same reasoning as the live-send
      // path -- scheduling an SMS shouldn't bounce the tab back to Email.
      state.composeReplyTo = null;
      state.composeView = 'compose';
      state.composeBarHeight = null;
      render();
    }

    // ── Emoji / GIF picker + per-message SMS reactions ─────────────────────
    // Shared by the compose bar's own 😊 button (insert into the textarea)
    // and a long-pressed/right-clicked inbound SMS bubble's "+" (send
    // immediately as a reaction -- see sendQuickReaction) -- emojiPickMode
    // decides which onPick() below does. Category set borrowed from
    // chat-app's own emoji picker (EMOJI_CATEGORIES above).
    let emojiPickMode = 'insert'; // 'insert' | 'react'
    // The bubble text a long-press/right-click opened the reaction bar on --
    // captured at open time (see the touchstart/contextmenu wiring below) so
    // the reaction reads as an actual reply-with-context ("😉 to your
    // message: <what they said>") instead of a bare, floating emoji with no
    // indication of what it's reacting to -- there's no visual threading on
    // plain SMS the way there is in a real chat UI.
    let reactingToText = '';
    // ── Voice note (Lee, 2026-11-26): the mic records right away; trash =
    // delete, Send = transcribe + send it on this channel (SMS or email).
    let vnBusy = false, vnSec = 0;
    // Loaded up front so the first mic tap starts recording (and the level
    // meter) straight from the tap -- phones only allow audio from a tap.
    if (!window.PRAVoiceNote && !document.querySelector('script[src="/voice-note.js"]')) { const sc = document.createElement('script'); sc.src = '/voice-note.js'; document.head.appendChild(sc); }
    const vnActive = () => vnBusy || !!(window.PRAVoiceNote && window.PRAVoiceNote.isRecording());
    function vnSyncUi(label) {
      const bar = cq('#composeBar');
      if (!bar) return;
      bar.classList.toggle('vn-rec', vnActive());
      bar.classList.toggle('vn-busy', vnBusy);
      const t = cq('#composeVnTime'); if (t && window.PRAVoiceNote) t.textContent = window.PRAVoiceNote.fmt(vnSec);
      const l = cq('#composeVnLabel'); if (l) l.textContent = label || (vnBusy ? 'Converting to text…' : 'Recording…');
    }
    async function startVoiceNote() {
      if (vnActive() || !state.contactId) return;
      if (mkWhich) closeComposeMk(false);
      if (!window.PRAVoiceNote) await new Promise((resolve, reject) => { const sc = document.createElement('script'); sc.src = '/voice-note.js'; sc.onload = resolve; sc.onerror = reject; document.head.appendChild(sc); });
      vnSec = 0;
      try {
        await window.PRAVoiceNote.start(sec => { vnSec = sec; vnSyncUi(); }, () => cq('#composeVnWave'));
        vnSyncUi();
      } catch (e) {
        vnSyncUi();
        showToast(e && e.name === 'NotAllowedError' ? 'Allow microphone access to record voice notes' : ((e && e.message) || 'Could not start recording'), true);
      }
    }
    function cancelVoiceNote() {
      if (vnBusy) return;
      window.PRAVoiceNote?.cancel();
      vnSyncUi();
    }
    async function sendVoiceNote() {
      if (vnBusy) return;
      vnBusy = true;
      const forContact = state.contactId;
      vnSyncUi();
      try {
        const blob = await window.PRAVoiceNote.stop();
        if (!blob) throw new Error('Nothing was recorded');
        // The actual recording goes up (converted to MP3 only) with its
        // waveform; it comes back with the transcript, and both are sent
        // together -- transcript as the text, the recording attached.
        const meta = encodeURIComponent(JSON.stringify({ duration: blob.duration || 0, peaks: window.PRAVoiceNote.peaks(blob.levels, 48) }));
        const r = await fetch('/api/inbox/voice-note', { method: 'POST', headers: { 'Content-Type': blob.type || 'audio/webm', 'X-Voice-Meta': meta }, body: blob });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.url) throw new Error(d.error || 'Could not send the voice note');
        if (state.contactId !== forContact) throw new Error('Switched conversations -- voice note not sent');
        vnBusy = false;
        vnSyncUi();
        const bodyEl = cq('#composeBody');
        if (!bodyEl) throw new Error('Could not send');
        const text = d.text || 'Voice note';
        bodyEl.value = text;
        state.composeDraftByContact[forContact] = text;
        addPendingMedia(forContact, { url: d.url, kind: 'audio' });
        await sendComposeMessage();
      } catch (e) {
        showToast((e && e.message) || 'Could not send the voice note', true);
      } finally {
        vnBusy = false;
        vnSyncUi();
      }
    }

    // ── Composer keyboard (Lee, 2026-11-26, like WhatsApp) ──
    // One sticker button opens one panel: Emoji / GIF / Videos (long-form
    // YouTube from all 3 channels) / Saved (canned responses) / Attach,
    // tabs along the bottom. Desktop: a large popup. Phone: slides up in
    // place of the phone keyboard under the reply box (#composeBar.mk-dock)
    // and the sticker button turns into a keyboard button.
    let mkWhich = null;          // open tab, or null
    let mkLastTab = 'emoji';
    let mkEmojiCat = null;
    let mkGifQuery = '', mkVideoQuery = null, mkSavedQuery = '';
    // Full-screen keyboard (Lee, 2026-12-17): the chevron at the top of the
    // panel blows it up to the whole screen; the Saved editor opens that way
    // on phones (mkFullAuto) and shrinks back when it closes.
    let mkFull = false, mkFullAuto = false;
    // Expanded by tapping a search box: shrinks back when the phone keyboard
    // goes down (Lee, 2026-12-17). Only the chevron makes it stay full.
    let mkSearchFull = null;     // { base: viewport height before the keyboard, kbSeen }
    let mkSavedEdit = null;      // { id (null = new), name, body } while the Saved editor is open
    const MK_CHEVRON_SVG = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none"><path d="M6 15l6-6 6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const MK_PENCIL_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M13.5 6.5l4 4" stroke="currentColor" stroke-width="1.7"/></svg>';
    const MK_KEYBOARD_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="2.5" y="6" width="19" height="12.5" rx="2.2" stroke="currentColor" stroke-width="1.6"/><path d="M6.2 9.6h.01M9.4 9.6h.01M12.6 9.6h.01M15.8 9.6h.01M18 9.6h.01M6.2 12.4h.01M9.4 12.4h.01M12.6 12.4h.01M15.8 12.4h.01M18 12.4h.01" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><path d="M8.2 15.4h7.6" stroke="#009bff" stroke-width="1.7" stroke-linecap="round"/></svg>';
    const MK_STICKER_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M21.44 11.05l-9.19 9.19a5.5 5.5 0 0 1-7.78-7.78l9.19-9.19a3.5 3.5 0 0 1 4.95 4.95l-9.19 9.19a1.5 1.5 0 0 1-2.12-2.12l8.49-8.48" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'; // paperclip (Lee, 2026-11-30)
    // The keyboard's tab row -- shared by the reply box and the Email Builder.
    const MK_TABS_HTML = '<div class="mk-tabs"><button type="button" class="mk-tab" data-mk="video" title="Videos"><svg viewBox="0 0 24 24" width="19" height="19" fill="none"><rect x="2.5" y="5" width="19" height="14" rx="3.5" stroke="currentColor" stroke-width="1.7"/><path d="M10 9.2v5.6l4.8-2.8L10 9.2z" fill="currentColor"/></svg></button><button type="button" class="mk-tab" data-mk="emoji" title="Emoji"><svg viewBox="0 0 24 24" width="19" height="19" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7"/><path d="M8 14.2c1 1.5 2.4 2.2 4 2.2s3-.7 4-2.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="9" cy="9.8" r="1.2" fill="currentColor"/><circle cx="15" cy="9.8" r="1.2" fill="currentColor"/></svg></button><button type="button" class="mk-tab" data-mk="gif" title="GIFs">GIF</button><button type="button" class="mk-tab" data-mk="saved" title="Saved responses"><svg viewBox="0 0 24 24" width="19" height="19" fill="none"><rect x="5" y="3.5" width="14" height="17" rx="2" stroke="currentColor" stroke-width="1.7"/><path d="M8.5 9h7M8.5 12.5h7M8.5 16h4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button><button type="button" class="mk-tab" data-mk="attach" title="Attach a picture"><svg viewBox="0 0 24 24" width="19" height="19" fill="none"><path d="M20 11.5 12.2 19.3a5 5 0 0 1-7.1-7.1l8.2-8.2a3.3 3.3 0 0 1 4.7 4.7l-8.1 8.1a1.7 1.7 0 0 1-2.4-2.4l7.4-7.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button><button type="button" class="mk-tab" data-mk="link" title="Student pages (quizzes, homework, intake)"><svg viewBox="0 0 24 24" width="19" height="19" fill="none"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4L11.6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1.6-1.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button></div>';
    const MK_CLOCK_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.8"/><path d="M12 7.5V12l3 2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
    function mkRecentEmojis() { try { return JSON.parse(localStorage.getItem('crm-emoji-recent') || '[]'); } catch { return []; } }
    // Emoji search (Lee, 2026-12-17): keywords live in /emoji-keywords.js
    // (generated from emojilib + unicode-emoji-json), loaded on first search.
    let mkEmojiKwLoading = null;
    function loadEmojiKeywords() {
      if (window.CRM_EMOJI_KEYWORDS) return Promise.resolve();
      return mkEmojiKwLoading || (mkEmojiKwLoading = new Promise((resolve) => {
        const sc = document.createElement('script');
        sc.src = '/emoji-keywords.js';
        sc.onload = resolve;
        sc.onerror = () => { mkEmojiKwLoading = null; resolve(); };
        document.head.appendChild(sc);
      }));
    }
    function renderEmojiGrid(tabsArg, gridArg) {
      const tabsEl = tabsArg || cq('#composeEmojiTabs');
      const gridEl = gridArg || cq('#composeEmojiGrid');
      if (!tabsEl || !gridEl) return;
      const qq = (tabsEl.parentElement?.querySelector('.mk-emoji-search')?.value || '').trim().toLowerCase();
      tabsEl.style.display = qq ? 'none' : '';
      if (qq) {
        const kw = window.CRM_EMOJI_KEYWORDS;
        if (!kw) {
          gridEl.innerHTML = '<div class="mk-empty">Loading…</div>';
          loadEmojiKeywords().then(() => { if (window.CRM_EMOJI_KEYWORDS && gridEl.isConnected) renderEmojiGrid(tabsArg, gridArg); });
          return;
        }
        const words = qq.split(/\s+/);
        const hits = Object.keys(kw).filter(e => { const ws = kw[e].split(' '); return words.every(w => ws.some(k => k.startsWith(w))); });
        gridEl.innerHTML = hits.length ? hits.map(e => `<span class="mk-emoji">${e}</span>`).join('') : '<div class="mk-empty">No emoji match</div>';
        return;
      }
      const recents = mkRecentEmojis();
      const cats = (recents.length ? [['Recent', MK_CLOCK_SVG, recents]] : [])
        .concat(Object.entries(EMOJI_CATEGORIES).map(([n, list]) => [n, list[0], list]));
      if (!mkEmojiCat || !cats.some(c => c[0] === mkEmojiCat)) mkEmojiCat = cats[0][0];
      tabsEl.innerHTML = cats.map(([n, icon]) => `<span class="emoji-tab${n === mkEmojiCat ? ' active' : ''}" data-cat="${escapeHtml(n)}" title="${escapeHtml(n)}">${icon}</span>`).join('');
      gridEl.innerHTML = cats.find(c => c[0] === mkEmojiCat)[2].map(e => `<span class="mk-emoji">${e}</span>`).join('');
    }
    function onEmojiPicked(emoji) {
      if (emojiPickMode === 'react') { closeComposeMk(false); sendQuickReaction(emoji); return; }
      // Stays open for the next emoji, like WhatsApp; on a phone the reply
      // box stays unfocused so the phone keyboard doesn't pop over it.
      const bodyEl = cq('#composeBody');
      if (bodyEl) insertAtCursor(bodyEl, emoji, !!cq('#composeBar.mk-dock'));
      try { localStorage.setItem('crm-emoji-recent', JSON.stringify([emoji, ...mkRecentEmojis().filter(x => x !== emoji)].slice(0, 32))); } catch {}
    }
    function insertAtCursor(el, text, noFocus) {
      const start = el.selectionStart ?? el.value.length, end = el.selectionEnd ?? el.value.length;
      el.value = el.value.slice(0, start) + text + el.value.slice(end);
      if (!noFocus) el.focus();
      el.selectionStart = el.selectionEnd = start + text.length;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function mkRememberKeyboard(h) {
      h = Number(h) || 0;
      if (h > 150 && h < 700) { try { localStorage.setItem('crm-kb-h', String(Math.round(h))); } catch {} }
    }
    if (window.visualViewport) window.visualViewport.addEventListener('resize', () => {
      if (document.activeElement && document.activeElement.id === 'composeBody' && container.contains(document.activeElement)) mkRememberKeyboard(window.innerHeight - window.visualViewport.height);
    });
    function mkHeight() {
      let h = 0;
      try { h = Number(localStorage.getItem('crm-kb-h')) || 0; } catch {}
      const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
      // Keyboard up (searching) -> as much as fits; keyboard down -> full size.
      return Math.max(150, Math.min(h || 300, Math.round(vh * 0.5)));
    }
    // Re-fit whenever the visible height changes, so the panel grows back
    // after the search keyboard closes.
    const mkRefit = () => {
      if (!cq('#composeBar.mk-dock')) return;
      if (mkSearchFull) {
        const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
        if (h < mkSearchFull.base - 120) mkSearchFull.kbSeen = true;
        else if (mkSearchFull.kbSeen && h >= mkSearchFull.base - 60) {
          mkSearchFull = null;
          if (document.activeElement?.matches?.('#composeMkPanel .mk-search')) document.activeElement.blur();
          mkFull = false; mkFullAuto = false;
          applyMkFull();
          return;
        }
      }
      container.style.setProperty('--mk-h', mkHeight() + 'px');
      const vv = window.visualViewport;
      container.style.setProperty('--mk-fh', Math.round(vv ? vv.height : window.innerHeight) + 'px');
      container.style.setProperty('--mk-ft', Math.round(vv ? vv.offsetTop : 0) + 'px');
    };
    window.addEventListener('resize', mkRefit);
    if (window.visualViewport) { window.visualViewport.addEventListener('resize', mkRefit); window.visualViewport.addEventListener('scroll', mkRefit); }
    // Chevron / swipe: same switch, animated (mk-preview.js PRAMkAnimate).
    function mkAnimFull() { const pnl = cq('#composeMkPanel'), on = mkFull; if (window.PRAMkAnimate && pnl) window.PRAMkAnimate(pnl, (v) => { mkFull = v; applyMkFull(); }, on); else applyMkFull(); }
    function applyMkFull() {
      const panel = cq('#composeMkPanel');
      if (!panel) return;
      panel.classList.toggle('mk-full', mkFull && !panel.classList.contains('mk-react'));
      const b = cq('#composeMkExpand');
      if (b) b.title = mkFull ? 'Shrink' : 'Full screen';
      mkRefit();
    }
    // Saved editor: new or edit, fills the panel (list + search hidden).
    function syncSavedForm(focus) {
      const panel = cq('#composeMkPanel');
      if (!panel) return;
      panel.classList.toggle('mk-saved-editing', !!mkSavedEdit);
      if (!mkSavedEdit) return;
      const nameEl = cq('#composeSavedName'), bodyEl = cq('#composeSavedBody');
      if (nameEl && nameEl.value !== mkSavedEdit.name) nameEl.value = mkSavedEdit.name;
      if (bodyEl && bodyEl.value !== mkSavedEdit.body) bodyEl.value = mkSavedEdit.body;
      const head = cq('#composeSavedFormHead');
      if (head) head.textContent = mkSavedEdit.id ? 'Edit saved response' : 'New saved response';
      if (focus) (mkSavedEdit.id ? bodyEl : nameEl)?.focus();
    }
    function openSavedForm(t) {
      mkSavedEdit = { id: t?.id || null, name: t?.name || '', body: t?.body || '' };
      if (mkSearchFull) { mkSearchFull = null; mkFullAuto = true; } // the editor keeps it full until Save / Cancel
      if (!mkFull && isPhone()) { mkFull = true; mkFullAuto = true; }
      applyMkFull();
      syncSavedForm(true);
    }
    function closeSavedForm() {
      mkSavedEdit = null;
      if (mkFullAuto) { mkFull = false; mkFullAuto = false; }
      applyMkFull();
      syncSavedForm();
    }
    function openComposeMk(tab, { react = false } = {}) {
      const panel = cq('#composeMkPanel');
      const bar = cq('#composeBar');
      const btn = cq('#composeMkBtn');
      if (!panel || !bar) return;
      if (!react) emojiPickMode = 'insert';
      panel.dataset.tab = tab;
      panel.classList.add('open');
      panel.classList.toggle('mk-react', react);
      mkWhich = tab;
      if (!react && tab !== 'attach') mkLastTab = tab;
      panel.querySelectorAll('.mk-tab').forEach(b => b.classList.toggle('active', b.dataset.mk === tab));
      if (!react && isPhone()) {
        const th = cq('#chatThread');
        const fromBottom = th ? th.scrollHeight - th.scrollTop - th.clientHeight : 0;
        ['left', 'top', 'maxHeight', 'visibility'].forEach(k => { panel.style[k] = ''; });
        container.style.setProperty('--mk-h', mkHeight() + 'px');
        bar.classList.add('mk-dock');
        container.classList.add('compose-focused');
        const a = document.activeElement;
        if (a && bar.contains(a)) a.blur();
        if (th && fromBottom < 60) requestAnimationFrame(() => { th.scrollTop = th.scrollHeight; });
      } else {
        bar.classList.remove('mk-dock');
        if (btn) positionPanelAboveButton(panel, btn);
      }
      mkSync();
      if (tab === 'emoji') renderEmojiGrid();
      if (tab === 'gif') { const si = cq('#composeGifSearch'); if (si && !si.value && mkGifQuery) si.value = mkGifQuery; loadGifs(si ? si.value.trim() : ''); }
      if (tab === 'video') { const si = cq('#composeVideoSearch'); if (si && !si.value && mkVideoQuery) si.value = mkVideoQuery; loadMkVideos(si ? si.value.trim() : ''); }
      if (tab === 'saved') { const si = cq('#composeSavedSearch'); if (si && !si.value && mkSavedQuery) si.value = mkSavedQuery; loadSaved(si ? si.value.trim() : ''); }
      if (tab === 'link') renderStudentLinks(cq('#composeLinkList'), cq('#composeLinkSearch')?.value);
      applyMkFull();
      syncSavedForm();
    }
    function closeComposeMk(focusBody) {
      const panel = cq('#composeMkPanel');
      const bar = cq('#composeBar');
      panel?.classList.remove('open', 'mk-react', 'mk-full', 'mk-saved-editing');
      mkFull = false; mkFullAuto = false; mkSavedEdit = null; mkSearchFull = null;
      emojiPickMode = 'insert';
      mkWhich = null;
      if (bar?.classList.contains('mk-dock')) {
        bar.classList.remove('mk-dock');
        if (!focusBody && document.activeElement?.id !== 'composeBody') container.classList.remove('compose-focused');
      }
      mkSync();
      if (focusBody) cq('#composeBody')?.focus();
    }
    function mkSync() {
      const btn = cq('#composeMkBtn');
      const kb = !!(mkWhich && cq('#composeBar.mk-dock'));
      if (btn && btn.dataset.kb !== String(kb)) {
        btn.dataset.kb = String(kb);
        btn.innerHTML = kb ? MK_KEYBOARD_SVG : MK_STICKER_SVG;
        btn.title = kb ? 'Keyboard' : 'Videos, GIFs, emoji and more';
      }
    }
    // Old names, still used by the reaction "+" and the outside-click closer.
    function _toggleComposeEmojiPanel(forceOpen) {
      const open = mkWhich === 'emoji';
      const opening = forceOpen === undefined ? !open : !!forceOpen;
      if (opening) openComposeMk('emoji', { react: emojiPickMode === 'react' }); else closeComposeMk(false);
    }
    function _toggleComposeGifPanel(forceOpen) {
      const opening = forceOpen === undefined ? mkWhich !== 'gif' : !!forceOpen;
      if (opening) openComposeMk('gif'); else closeComposeMk(false);
    }
    function _closeComposeMk(focusBody) { closeComposeMk(focusBody); }

    // Videos tab: newest long-form YouTube from all 3 channels, or a title
    // search. Picking one puts its title + link into the reply box.
    let mkVideoItems = [];
    // Filter row under the search (Lee, 2026-12-07): All / Drive / YouTube,
    // and for YouTube the LW / PRA / PB channels + Long / Shorts. Same
    // choice in the reply box and the Email Builder, kept in localStorage.
    const MK_VF_BRANDS = ['LW', 'PRA', 'PB'], MK_VF_KINDS = [['long', 'Long'], ['short', 'Shorts']];
    function mkVf() {
      try { const f = JSON.parse(localStorage.getItem('crm-video-filter')); if (f && f.src) return f; } catch {}
      return { src: 'all', brands: MK_VF_BRANDS.slice(), kinds: ['long', 'short'] };
    }
    function mkVfParams() {
      const f = mkVf();
      return '&src=' + f.src + (f.src === 'youtube' ? '&brands=' + f.brands.join(',') + '&kinds=' + f.kinds.join(',') : '');
    }
    function renderMkVf(el) {
      if (!el) return;
      const f = mkVf();
      const b = (attr, val, label, on) => `<button type="button" class="mk-vf${on ? ' on' : ''}" data-${attr}="${val}">${label}</button>`;
      el.innerHTML = `<div class="mk-vf-group">${[['all', 'All'], ['drive', 'Drive'], ['youtube', 'YouTube'], ['website', 'Website']].map(([v, l]) => b('src', v, l, f.src === v)).join('')}</div>`
        + (f.src === 'youtube' ? `<span class="mk-vf-sep"></span><div class="mk-vf-group">${MK_VF_BRANDS.map(x => b('brand', x, x, f.brands.includes(x))).join('')}</div><span class="mk-vf-sep"></span><div class="mk-vf-group">${MK_VF_KINDS.map(([v, l]) => b('kind', v, l, f.kinds.includes(v))).join('')}</div>` : '');
    }
    // One document listener for every panel; it reloads through the newest
    // panel's loader (this closure runs again for each conversation).
    window._crmVfReload = (input, list) => loadMkVideos(input ? input.value.trim() : '', list && list.id === 'composeVideoList' ? undefined : list);
    if (!window._crmVfBound) {
      window._crmVfBound = true;
      document.addEventListener('click', (e) => {
        const btn = e.target.closest('.mk-vfilter .mk-vf');
        if (!btn) return;
        e.stopPropagation();
        const f = mkVf();
        const toggle = (arr, v) => arr.includes(v) ? (arr.length > 1 ? arr.filter(x => x !== v) : arr) : [...arr, v];
        if (btn.dataset.src) f.src = btn.dataset.src;
        if (btn.dataset.brand) f.brands = toggle(f.brands, btn.dataset.brand);
        if (btn.dataset.kind) f.kinds = toggle(f.kinds, btn.dataset.kind);
        try { localStorage.setItem('crm-video-filter', JSON.stringify(f)); } catch {}
        const sec = btn.closest('.mk-sec');
        window._crmVfReload(sec && sec.querySelector('.mk-search'), sec && sec.querySelector('.mk-video-grid'));
      }, true);
    }
    // listArg: the Email Builder's own list (picks are read from list._items).
    // Scrolls forever (Lee 2026-12-24: "they often just stop scrolling"):
    // near the bottom the next page of each source is fetched and added to
    // its own section. Website = pages on pacificrimathletics.com (student
    // stories, articles).
    const mkVideoCard = (v, i) => `<div class="mk-video" data-i="${i}" title="${escapeHtml(v.title)}">
            <div class="mk-video-thumb">${v.thumb ? `<img src="${escapeHtml(v.thumb)}" loading="lazy" referrerpolicy="no-referrer" alt="" onerror="this.remove()"/>` : ''}<span class="mk-video-badge ${v.source}">${v.source === 'drive' ? 'DRIVE' : v.source === 'website' ? escapeHtml(String(v.section || 'Page').toUpperCase()) : escapeHtml(v.brand)}</span>${v.kind === 'short' ? '<span class="mk-video-short">SHORT</span>' : ''}</div>
            <div class="mk-video-title">${escapeHtml(v.title)}</div>
          </div>`;
    async function loadMkVideos(q, listArg, more) {
      const list = listArg || cq('#composeVideoList');
      if (!list) return;
      const scroll = list.parentElement;
      if (more && (list._vLoading || !list._vMore || list._vQuery !== q)) return;
      const seq = more ? list._seq : (list._seq = (list._seq || 0) + 1);
      if (!more) {
        if (!listArg) mkVideoQuery = q;
        renderMkVf(list.closest('.mk-sec')?.querySelector('.mk-vfilter'));
        if (list.querySelector('.mk-video')) scroll.style.opacity = '.55';
        else list.innerHTML = '<div class="mk-empty">Loading…</div>';
        list._vMore = null;
      }
      list._vQuery = q;
      list._vLoading = true;
      if (more) list.insertAdjacentHTML('beforeend', '<div class="mk-empty mk-more-loading">Loading more…</div>');
      const m = more ? list._vMore : null;
      const pageQs = m ? ['ytOffset', 'driveToken', 'webOffset'].filter(k => m[k] !== null && m[k] !== undefined).map(k => '&' + k + '=' + encodeURIComponent(m[k])).join('') : '';
      const r = await fetch('/api/inbox/content?q=' + encodeURIComponent(q) + mkVfParams() + pageQs).catch(() => null);
      const d = r && r.ok ? await r.json().catch(() => ({})) : {};
      if (seq !== list._seq || !list.isConnected) return;
      list._vLoading = false;
      list.querySelector('.mk-more-loading')?.remove();
      scroll.style.opacity = '';
      if (more && !r?.ok) return; // keep what's shown; the next scroll tries again
      const yt = d.youtube || [], drive = d.drive || [], web = d.website || [];
      list._vMore = d.more || null;
      const vfSrc = mkVf().src;
      const label = { yt: !q ? 'Newest on YouTube' : 'YouTube', drive: !q ? 'Recent uploads' : 'Google Drive', web: !q ? 'Website pages' : 'Website' };
      if (!more) {
        list._items = [];
        list.innerHTML = '';
      }
      const items = list._items;
      for (const [key, arr] of [['yt', yt], ['drive', drive], ['web', web]]) {
        if (!arr.length) continue;
        let sec = list.querySelector(`.mk-vsec[data-src="${key}"]`);
        if (!sec) { sec = document.createElement('div'); sec.className = 'mk-vsec'; sec.dataset.src = key; sec.style.display = 'contents'; sec.innerHTML = `<div class="mk-label">${label[key]}</div>`; list.appendChild(sec); }
        sec.insertAdjacentHTML('beforeend', arr.map(v => mkVideoCard(v, items.push(v) - 1)).join(''));
      }
      if (!listArg) mkVideoItems = items;
      // Tiles on screen play a muted moving preview (mk-preview.js, same file as chat-app).
      const pvAttach = () => window.PRAMkPreview && window.PRAMkPreview.attach(list, { item: (c) => (list._items || [])[Number(c.dataset.i)], driveSrc: (id) => '/api/inbox/content/drive-media/' + encodeURIComponent(id) });
      if (window.PRAMkPreview) pvAttach();
      else if (!document.getElementById('mkPreviewJs')) { const sc = document.createElement('script'); sc.id = 'mkPreviewJs'; sc.src = '/mk-preview.js'; sc.onload = pvAttach; document.head.appendChild(sc); }
      else document.getElementById('mkPreviewJs').addEventListener('load', pvAttach, { once: true });
      if (!items.length && !list._vMore) list.innerHTML = `<div class="mk-empty">${q ? 'Nothing matches' : vfSrc === 'drive' ? 'No Drive videos found' : vfSrc === 'website' ? 'No website pages found' : 'No videos found'}</div>`;
      if (!more) scroll.scrollTop = 0;
      if (!scroll._vScrollBound) {
        scroll._vScrollBound = true;
        scroll.addEventListener('scroll', () => {
          if (scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 400) loadMkVideos(list._vQuery || '', listArg, true);
        }, { passive: true });
      }
      // A page that didn't fill the panel (or added nothing) asks for the next one.
      if (list._vMore && scroll.scrollHeight <= scroll.clientHeight + 400) requestAnimationFrame(() => loadMkVideos(q, listArg, true));
    }
    async function useVideo(v) {
      const bodyEl = cq('#composeBody');
      if (!bodyEl || !v) return;
      // A Drive video goes out as a Drive link anyone can open (the server
      // turns on "anyone with the link can view" for that one file).
      if (v.source === 'drive' && !v.url) {
        const r = await fetch('/api/inbox/content/drive-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileId: v.fileId }) }).catch(() => null);
        const d = r && r.ok ? await r.json().catch(() => ({})) : {};
        if (!d.url) { alert(d.error || 'Could not get a link for that Drive video'); return; }
        v.url = d.url;
      }
      const docked = !!cq('#composeBar.mk-dock');
      const before = bodyEl.value.slice(0, bodyEl.selectionStart ?? bodyEl.value.length);
      insertAtCursor(bodyEl, (before && !/\n$/.test(before) ? '\n\n' : '') + v.title + '\n' + v.url, docked);
      closeComposeMk(!docked);
    }

    // Saved tab: canned responses (/api/sms-templates). {first_name} fills in
    // with this contact's first name. Anyone on the team can add one.
    let mkSavedItems = [];
    async function loadSaved(q, listArg) {
      const list = listArg || cq('#composeSavedList');
      if (!list) return;
      const seq = list._seq = (list._seq || 0) + 1;
      if (!listArg) mkSavedQuery = q;
      if (!list.querySelector('.mk-saved')) list.innerHTML = '<div class="mk-empty">Loading…</div>';
      const r = await fetch('/api/sms-templates').catch(() => null);
      const d = r && r.ok ? await r.json().catch(() => ({})) : {};
      if (seq !== list._seq || !list.isConnected) return;
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      const items = list._items = (d.templates || []).filter(t => words.every(w => `${t.name} ${t.body}`.toLowerCase().includes(w)))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
      if (!listArg) mkSavedItems = items;
      list.innerHTML = items.map((t, i) => `<div class="mk-saved" data-i="${i}">
          <div class="mk-saved-body"><div class="mk-saved-name">${escapeHtml(t.name)}</div><div class="mk-saved-text">${escapeHtml(t.body)}</div></div>
          <button type="button" class="mk-saved-edit" data-edit="${i}" title="Edit">${MK_PENCIL_SVG}</button>
          <button type="button" class="mk-saved-del" data-del="${i}" title="Delete">✕</button>
        </div>`).join('') || `<div class="mk-empty">${q ? 'No saved responses match' : 'No saved responses yet -- add one below'}</div>`;
    }
    // Link tab: the student pages (student-pages.js), one tap inserts the link.
    function renderStudentLinks(list, query) {
      if (!list) return;
      if (!window.PRA_STUDENT_PAGES) { list.innerHTML = '<div class="mk-empty">Loading…</div>'; embLoadStudentPages().then(() => { if (window.PRA_STUDENT_PAGES) renderStudentLinks(list, query); }); return; }
      const qq = String(query || '').toLowerCase();
      // Access pages: this buyer's own private link when they have one.
      const own = (p) => state.accessLinks?.[p.url] ? { ...p, url: state.accessLinks[p.url] } : p;
      const items = (window.PRA_STUDENT_PAGES || []).filter(p => !qq || p.label.toLowerCase().includes(qq)).map(own);
      list._items = items;
      list.innerHTML = items.length ? items.map((p, i) => `<div class="mk-saved mk-link-item" data-li="${i}"><div class="mk-saved-body"><div class="mk-saved-name">${escapeHtml(p.label)}</div><div class="mk-saved-text">${escapeHtml(p.url)}</div></div></div>`).join('') : '<div class="mk-empty">No match.</div>';
    }
    function useSaved(t) {
      const bodyEl = cq('#composeBody');
      if (!bodyEl || !t) return;
      const first = (getContact()?.first || '').trim();
      const text = first ? String(t.body).replaceAll('{first_name}', first) : String(t.body);
      const docked = !!cq('#composeBar.mk-dock');
      insertAtCursor(bodyEl, text, docked);
      closeComposeMk(!docked);
    }
    async function addSaved() {
      const nameEl = cq('#composeSavedName');
      const bodyEl = cq('#composeSavedBody');
      const name = nameEl?.value.trim(), body = bodyEl?.value.trim();
      if (!name || !body) { showToast('Give it a name and the message text', true); return; }
      const id = mkSavedEdit?.id;
      const r = await fetch(id ? '/api/sms-templates/' + encodeURIComponent(id) : '/api/sms-templates', { method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, body }) }).catch(() => null);
      if (!r || !r.ok) { showToast('Could not save', true); return; }
      nameEl.value = ''; bodyEl.value = '';
      closeSavedForm();
      showToast(id ? 'Saved response updated' : 'Saved response added');
      loadSaved(cq('#composeSavedSearch')?.value.trim() || '');
    }

    // Attach tab: a picture or GIF from this device (MMS / email image).
    function pickAttachment() { pickComposeFiles(); }
    // ── Email builder (Lee, 2026-11-30) ───────────────────────────────────
    // Full-screen Gmail-style compose for staff: back arrow + badge + name on
    // top, then a bordered card with From / To / Subject, a formatting bar,
    // a rich body and the reply box's keyboard tabs (Videos / Emoji / GIF /
    // Saved / Attach) docked at the bottom. The email is kept as a draft per
    // contact until it's sent (emailBuilderDraftByContact).
    let embEl = null, embRange = null, embContactId = null, embMkTab = null;
    const embAttr = (s) => escapeHtml(s).replace(/"/g, '&quot;');
    function embKey(e) {
      if (e.key !== 'Escape' || !embEl) return;
      e.preventDefault();
      if (embEl.querySelector('#embPop')) { embClosePop(); return; }
      if (embMkTab) { embMkClose(); return; }
      closeEmailBuilder(false);
    }
    function embSelChange() { if (embEl) embSaveRange(); }
    function closeEmailBuilder() {
      if (!embEl) return;
      embEl.remove(); embEl = null; embRange = null; embContactId = null; embMkTab = null;
      document.removeEventListener('keydown', embKey, true);
      document.removeEventListener('selectionchange', embSelChange);
      document.documentElement.classList.remove('emb-open');
    }
    function embSaveRange() {
      const sel = window.getSelection(), body = embEl?.querySelector('#embBody');
      if (sel && sel.rangeCount && body && body.contains(sel.anchorNode)) embRange = sel.getRangeAt(0).cloneRange();
    }
    // No caret yet (never tapped the body) -> the end of the email.
    function embCaretRange() {
      const body = embEl.querySelector('#embBody');
      if (embRange && body.contains(embRange.startContainer)) return embRange;
      const r = document.createRange(); r.selectNodeContents(body); r.collapse(false);
      return r;
    }
    function embRestoreRange() {
      const body = embEl.querySelector('#embBody');
      const r = embCaretRange();
      body.focus();
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    }
    function embExec(cmd, val) { embRestoreRange(); document.execCommand(cmd, false, val); embSaveRange(); embSync(); }
    // Puts HTML at the caret. On a phone the body isn't focused, so the phone
    // keyboard doesn't jump up over the keyboard tabs after every pick.
    function embInsert(html) {
      if (!isPhone()) { embExec('insertHTML', html); return; }
      let r = embCaretRange();
      r.deleteContents();
      const frag = r.createContextualFragment(html), last = frag.lastChild;
      r.insertNode(frag);
      if (last) { r = document.createRange(); r.setStartAfter(last); r.collapse(true); }
      embRange = r;
    }
    function embAbsUrl(u) { return /^https?:/i.test(u) ? u : location.origin + (u.startsWith('/') ? '' : '/') + u; }
    function embFixUrl(u) { u = String(u || '').trim(); return !u || u === 'https://' ? '' : (/^(https?:|mailto:|tel:)/i.test(u) ? u : 'https://' + u); }
    function embSync() {
      if (!embEl) return;
      ['bold', 'italic', 'underline', 'insertUnorderedList', 'insertOrderedList'].forEach(c => {
        const b = embEl.querySelector(`[data-emb="${c}"]`);
        let on = false; try { on = document.queryCommandState(c); } catch {}
        if (b) b.classList.toggle('on', !!on);
      });
    }
    function openEmailBuilder() {
      const contact = getContact(), contactId = state.contactId;
      if (!contact || !contactId) return;
      closeEmailBuilder(true);
      if (mkWhich) closeComposeMk(false);
      embContactId = contactId;
      const me = config.currentUser || {}, team = config.teamUsers || [];
      const name = (config.getDisplayName ? (config.getDisplayName() || '') : '') || `${contact.first || ''} ${contact.last || ''}`.trim() || contact.email || 'Contact';
      const fromHtml = me.role === 'admin' && team.length > 1
        ? `<select class="pra-select emb-from-select" id="embFrom">${team.map(u => `<option value="${u.id}" ${u.id === me.id ? 'selected' : ''}>${escapeHtml(u.first)} ${escapeHtml(u.last)}</option>`).join('')}</select>`
        : `<span class="emb-val">${escapeHtml(`${me.first || ''} ${me.last || ''}`.trim() || me.email || 'You')}</span>`;
      const tool = (k, title, inner) => `<button type="button" class="emb-tool" data-emb="${k}" title="${title}">${inner}</button>`;
      const replyTo = state.composeReplyTo;
      embEl = document.createElement('div');
      embEl.className = 'emb-screen';
      embEl.innerHTML = `
        <div class="emb-top">
          <button type="button" class="emb-back" id="embBack" title="Back">&larr;</button>
          <span class="emb-who">
            <span class="pra-badge pra-badge-${escapeHtml(contact.programType || '')}">${contact.programType ? escapeHtml(contact.programType) : 'SET TYPE'}</span>
            <a class="chat-panel-name emb-name" id="embName" role="button" tabindex="0" title="Open contact details"><span class="emb-name-txt">${escapeHtml(name)}</span><span class="cpn-chev" aria-hidden="true">&rsaquo;</span></a>
          </span>
          <button type="button" class="emb-send" id="embSend" title="Send" ${contact.email ? '' : 'disabled'}>${SEND_ICON}<span>Send</span></button>
        </div>
        <div class="emb-card">
          <div class="emb-scroll">
            <div class="emb-row"><span class="emb-lbl">From</span>${fromHtml}</div>
            <div class="emb-row"><span class="emb-lbl">To</span>${contact.email ? `<span class="emb-chip">${escapeHtml(name)} <span class="emb-chip-mail">${escapeHtml(contact.email)}</span></span>` : '<span class="emb-warn">This contact has no email on file.</span>'}</div>
            <div class="emb-row"><input class="emb-subject" id="embSubject" placeholder="Subject" autocomplete="off"/></div>
            <div class="emb-tools" id="embTools">
              ${tool('bold', 'Bold', '<b>B</b>')}${tool('italic', 'Italic', '<i>I</i>')}${tool('underline', 'Underline', '<u>U</u>')}
              <span class="emb-sep"></span>
              ${tool('insertUnorderedList', 'Bullet list', '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"><circle cx="5" cy="7" r="1.4" fill="currentColor"/><circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="5" cy="17" r="1.4" fill="currentColor"/><path d="M9 7h11M9 12h11M9 17h11" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>')}
              ${tool('insertOrderedList', 'Numbered list', '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"><text x="2.5" y="9" font-size="6.5" fill="currentColor" font-family="Arial" font-weight="700">1</text><text x="2.5" y="15" font-size="6.5" fill="currentColor" font-family="Arial" font-weight="700">2</text><text x="2.5" y="21" font-size="6.5" fill="currentColor" font-family="Arial" font-weight="700">3</text><path d="M9 7h11M9 13h11M9 19h11" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>')}
              <span class="emb-sep"></span>
              ${tool('link', 'Link', '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>')}
              ${tool('button', 'Button (link)', '<span class="emb-btn-ic">Button</span>')}
              ${tool('picture', 'Picture', '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"><rect x="3" y="4" width="18" height="16" rx="2.5" stroke="currentColor" stroke-width="1.6"/><circle cx="9" cy="9.5" r="1.8" stroke="#009bff" stroke-width="1.5"/><path d="M4 17l5-5 4 4 3-3 4 4" stroke="#009bff" stroke-width="1.6" stroke-linejoin="round"/></svg>')}
              ${tool('removeFormat', 'Clear formatting', '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"><path d="M6 5h12M12 5l-3 14M4 20 20 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>')}
            </div>
            <div class="emb-body" id="embBody" contenteditable="true" data-ph="Compose email"></div>
          </div>
          <div class="emb-mk" id="embMk">
            <div class="emb-mk-body">
              <div class="mk-sec" data-sec="emoji">
                <input class="pra-input mk-search mk-emoji-search" id="embEmojiSearch" placeholder="Search emoji"/>
                <div class="emoji-tabs" id="embEmojiTabs"></div>
                <div class="mk-scroll"><div class="emoji-grid" id="embEmojiGrid"></div></div>
              </div>
              <div class="mk-sec" data-sec="gif">
                <input class="pra-input mk-search" id="embGifSearch" placeholder="Search GIFs"/>
                <div class="mk-scroll gif-grid" id="embGifGrid"></div>
              </div>
              <div class="mk-sec" data-sec="video">
                <input class="pra-input mk-search" id="embVideoSearch" placeholder="Search YouTube, Drive and the website"/>
                <div class="mk-vfilter"></div>
                <div class="mk-scroll"><div class="mk-video-grid" id="embVideoList"></div></div>
              </div>
              <div class="mk-sec" data-sec="saved">
                <input class="pra-input mk-search" id="embSavedSearch" placeholder="Search saved responses"/>
                <div class="mk-scroll emb-saved-list" id="embSavedList"></div>
              </div>
              <div class="mk-sec" data-sec="link">
                <input class="pra-input mk-search" id="embLinkSearch" placeholder="Search student pages"/>
                <div class="mk-scroll emb-saved-list" id="embLinkList"></div>
              </div>
              <div class="mk-sec" data-sec="attach">
                <div class="mk-attach">
                  <button type="button" class="mk-attach-btn" id="embAttachTile"><svg viewBox="0 0 24 24" width="30" height="30" fill="none"><rect x="3" y="4" width="18" height="16" rx="2.5" stroke="#fff" stroke-width="1.6"/><circle cx="9" cy="9.5" r="1.8" stroke="#009bff" stroke-width="1.5"/><path d="M4 17l5-5 4 4 3-3 4 4" stroke="#009bff" stroke-width="1.6" stroke-linejoin="round"/></svg><span>Picture or GIF</span></button>
                </div>
              </div>
            </div>
            ${MK_TABS_HTML}
          </div>
        </div>`;
      document.body.appendChild(embEl);
      document.documentElement.classList.add('emb-open');
      document.addEventListener('keydown', embKey, true);
      document.addEventListener('selectionchange', embSelChange);
      const body = embEl.querySelector('#embBody'), subj = embEl.querySelector('#embSubject');
      if (replyTo?.subject) subj.value = replyTo.subject;
      let draft = null;
      try { draft = JSON.parse(state.emailBuilderDraftByContact[contactId] || 'null'); } catch {}
      if (draft) { subj.value = draft.subject || subj.value; body.innerHTML = draft.html || ''; }
      const saveDraft = () => {
        const has = body.innerText.trim() || body.querySelector('img') || (subj.value.trim() && subj.value !== replyTo?.subject);
        state.emailBuilderDraftByContact[contactId] = has ? JSON.stringify({ subject: subj.value, html: body.innerHTML }) : '';
      };
      // Observed, not just 'input': pictures, GIFs and links go in through code.
      new MutationObserver(saveDraft).observe(body, { childList: true, characterData: true, attributes: true, subtree: true });
      subj.addEventListener('input', saveDraft);
      embEl.querySelector('#embBack').onclick = () => closeEmailBuilder(false);
      // Name opens the contact popup (it sits above this screen).
      embEl.querySelector('#embName').onclick = () => config.onOpenContactOverlay?.(contactId);
      body.addEventListener('keyup', () => { embSaveRange(); embSync(); });
      body.addEventListener('mouseup', () => { embSaveRange(); embSync(); });
      body.addEventListener('input', () => { embSaveRange(); embSync(); });
      body.addEventListener('blur', embSaveRange);
      // Pasted text comes in plain, so other sites' colors/fonts never ride along.
      body.addEventListener('paste', (e) => {
        const t = e.clipboardData?.getData('text/plain');
        if (t == null) return;
        e.preventDefault();
        document.execCommand('insertText', false, t);
      });
      const tools = embEl.querySelector('#embTools');
      // mousedown preventDefault keeps the body's selection while tapping tools.
      tools.addEventListener('mousedown', (e) => { if (e.target.closest('.emb-tool')) e.preventDefault(); });
      tools.addEventListener('click', (e) => {
        const b = e.target.closest('.emb-tool'); if (!b) return;
        const k = b.dataset.emb;
        if (k === 'link' || k === 'button') { embOpenPop(k, b); return; }
        if (k === 'picture') { embPickPicture(b); return; }
        embExec(k);
      });
      // Outside tap closes the link popup.
      embEl.addEventListener('mousedown', (e) => {
        const pop = embEl?.querySelector('#embPop');
        if (pop && !pop.contains(e.target) && !e.target.closest('[data-emb="link"],[data-emb="button"]')) embClosePop();
      });
      embWireMk();
      embEl.querySelector('#embSend').onclick = sendEmailBuilder;
      setTimeout(() => (subj.value ? body : subj).focus(), 30);
    }

    // ── Email builder link / button popup, with the Student pages list
    // (student-pages.js, shared with the campaign/automation email editor).
    function embLoadStudentPages() {
      if (window.PRA_STUDENT_PAGES) return Promise.resolve(window.PRA_STUDENT_PAGES);
      return new Promise((resolve) => {
        const sc = document.createElement('script'); sc.src = '/student-pages.js';
        sc.onload = () => resolve(window.PRA_STUDENT_PAGES || []);
        sc.onerror = () => resolve([]);
        document.head.appendChild(sc);
      });
    }
    function embClosePop() { embEl?.querySelector('#embPop')?.remove(); }
    async function embOpenPop(mode, anchorBtn) {
      if (!embEl) return;
      const was = embEl.querySelector('#embPop');
      embClosePop();
      if (was && was.dataset.mode === mode) return; // second tap on the same tool closes it
      // Caret inside an existing link -> edit that link (whole link selected).
      const body = embEl.querySelector('#embBody');
      let existing = null;
      if (mode === 'link' && embRange && body.contains(embRange.startContainer)) {
        let n = embRange.startContainer;
        while (n && n !== body) { if (n.nodeType === 1 && n.tagName === 'A') { existing = n; break; } n = n.parentNode; }
        if (existing && embRange.collapsed) { const r = document.createRange(); r.selectNodeContents(existing); embRange = r; }
      }
      const selText = mode === 'link' && embRange && !embRange.collapsed ? embRange.toString().trim() : '';
      const pages = []; // Student pages live in the keyboard's Link tab now (Lee, 2026-11-30), not this popup.
      if (!embEl) return;
      const pop = document.createElement('div');
      pop.className = 'emb-pop'; pop.id = 'embPop'; pop.dataset.mode = mode;
      const shortUrl = (u) => u.replace(/^https?:\/\/[^/]+/, '');
      pop.innerHTML = `
        <div class="emb-pop-title">${mode === 'button' ? 'Insert button' : existing ? 'Edit link' : 'Insert link'}</div>
        ${mode === 'button'
          ? '<label class="emb-pop-lbl" for="embPopText">Button text</label><input class="pra-input" id="embPopText" placeholder="Book your call" autocomplete="off"/>'
          : selText
            ? `<div class="emb-pop-note">Links the selected text: <b>${escapeHtml(selText.length > 60 ? selText.slice(0, 60) + '…' : selText)}</b></div>`
            : '<label class="emb-pop-lbl" for="embPopText">Text to show</label><input class="pra-input" id="embPopText" placeholder="Leave blank to show the link" autocomplete="off"/>'}
        <label class="emb-pop-lbl" for="embPopUrl">Link</label>
        <input class="pra-input" id="embPopUrl" placeholder="https://" autocomplete="off" value="${existing ? embAttr(existing.getAttribute('href') || '') : ''}"/>
        <div class="emb-pop-actions">
          ${existing ? '<button type="button" class="pra-btn pra-btn-ghost pra-btn-sm" id="embPopUnlink">Remove link</button>' : ''}
          <span class="emb-pop-gap"></span>
          <button type="button" class="pra-btn pra-btn-ghost pra-btn-sm" id="embPopCancel">Cancel</button>
          <button type="button" class="pra-btn pra-btn-sm" id="embPopOk">${existing ? 'Save' : 'Insert'}</button>
        </div>
        ${pages.length ? `<div class="emb-pop-sec">Student pages</div>
        <div class="emb-pop-pages">${pages.map((p, i) => `<button type="button" class="emb-pop-page" data-i="${i}" title="${embAttr(p.url)}"><span class="emb-pop-page-name">${escapeHtml(p.label)}</span><span class="emb-pop-page-url">${escapeHtml(shortUrl(p.url))}</span></button>`).join('')}</div>` : ''}`;
      embEl.appendChild(pop);
      // Under the tool, kept on screen.
      const r = (anchorBtn || embEl.querySelector(`[data-emb="${mode}"]`)).getBoundingClientRect();
      const w = Math.min(400, window.innerWidth - 16);
      pop.style.width = w + 'px';
      pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
      pop.style.top = (r.bottom + 6) + 'px';
      pop.style.maxHeight = Math.max(200, window.innerHeight - r.bottom - 16) + 'px';
      const textEl = pop.querySelector('#embPopText'), urlEl = pop.querySelector('#embPopUrl');
      const insert = (url, fallbackText) => {
        url = embFixUrl(url);
        if (!url) { urlEl.focus(); return; }
        const text = (textEl?.value || '').trim() || fallbackText || '';
        embClosePop();
        if (mode === 'button') { embInsertButton(text || 'Click here', url); return; }
        if (embRange && !embRange.collapsed) embExec('createLink', url);
        else embInsert(`<a href="${embAttr(url)}">${escapeHtml(text || url)}</a>&nbsp;`);
      };
      pop.querySelector('#embPopOk').onclick = () => insert(urlEl.value);
      pop.querySelector('#embPopCancel').onclick = embClosePop;
      const unlink = pop.querySelector('#embPopUnlink');
      if (unlink) unlink.onclick = () => { embClosePop(); embExec('unlink'); };
      pop.querySelectorAll('.emb-pop-page').forEach(b => b.onclick = () => { const p = pages[Number(b.dataset.i)]; if (p) insert(p.url, p.label); });
      [textEl, urlEl].forEach(el => el?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); insert(urlEl.value); } }));
      setTimeout(() => (textEl && mode === 'button' ? textEl : urlEl).focus(), 0);
    }
    // A button on its own line: break before (unless the line is empty),
    // the button, break after.
    function embInsertButton(label, url) {
      const html = `<a href="${embAttr(url)}" style="display:inline-block;padding:12px 24px;border-radius:24px;background:#009bff;color:#ffffff;text-decoration:none;font-weight:bold">${escapeHtml(label)}</a>`;
      if (isPhone()) { embInsert(`<div>${html}</div><div><br></div>`); return; }
      embRestoreRange();
      const lineText = embRange ? (embRange.startContainer.textContent || '').trim() : '';
      if (lineText) document.execCommand('insertParagraph');
      document.execCommand('insertHTML', false, html);
      document.execCommand('insertParagraph');
      embSaveRange(); embSync();
    }

    // ── Email builder keyboard tabs: the reply box's Videos / Emoji / GIF /
    // Saved / Attach (same loaders and endpoints), but every pick goes into
    // the email body at the caret, email-safe: videos as a linked thumbnail
    // + linked title, GIFs and pictures as <img>, saved responses as text.
    function embMkClose() {
      const mk = embEl?.querySelector('#embMk');
      embMkTab = null;
      if (!mk) return;
      mk.classList.remove('open'); delete mk.dataset.tab;
      mk.querySelectorAll('.mk-tab').forEach(b => b.classList.remove('active'));
    }
    function embMkOpen(tab) {
      const mk = embEl?.querySelector('#embMk');
      if (!mk) return;
      if (embMkTab === tab) { embMkClose(); return; } // tap the open tab again to fold it away
      embMkTab = tab; mk.dataset.tab = tab; mk.classList.add('open');
      mk.querySelectorAll('.mk-tab').forEach(b => b.classList.toggle('active', b.dataset.mk === tab));
      const q = (id) => (mk.querySelector(id)?.value || '').trim();
      if (tab === 'emoji') renderEmojiGrid(mk.querySelector('#embEmojiTabs'), mk.querySelector('#embEmojiGrid'));
      if (tab === 'gif') loadGifs(q('#embGifSearch'), mk.querySelector('#embGifGrid'));
      if (tab === 'video') loadMkVideos(q('#embVideoSearch'), mk.querySelector('#embVideoList'));
      if (tab === 'saved') loadSaved(q('#embSavedSearch'), mk.querySelector('#embSavedList'));
      if (tab === 'link') renderStudentLinks(mk.querySelector('#embLinkList'), q('#embLinkSearch'));
    }
    function embWireMk() {
      const mk = embEl.querySelector('#embMk');
      // Tabs and tiles never take the body's caret away.
      mk.addEventListener('mousedown', (e) => { if (e.target.closest('.mk-tab, .mk-emoji, .emoji-tab, .gif-grid img, .mk-video, .mk-saved')) e.preventDefault(); });
      mk.addEventListener('click', (e) => {
        const tab = e.target.closest('.mk-tab');
        if (tab) { embMkOpen(tab.dataset.mk); return; }
        const cat = e.target.closest('.emoji-tab');
        if (cat) { mkEmojiCat = cat.dataset.cat; renderEmojiGrid(mk.querySelector('#embEmojiTabs'), mk.querySelector('#embEmojiGrid')); return; }
        const emo = e.target.closest('.mk-emoji');
        if (emo) {
          const emoji = emo.textContent;
          embInsert(escapeHtml(emoji)); // stays open for the next one
          try { localStorage.setItem('crm-emoji-recent', JSON.stringify([emoji, ...mkRecentEmojis().filter(x => x !== emoji)].slice(0, 32))); } catch {}
          return;
        }
        const gif = e.target.closest('#embGifGrid img');
        if (gif) { embMkClose(); embInsert(`<img src="${embAttr(gif.dataset.full)}" alt="" style="max-width:100%;height:auto"><br>`); return; }
        const vid = e.target.closest('.mk-video');
        if (vid) { embUseVideo(mk.querySelector('#embVideoList')._items?.[Number(vid.dataset.i)]); return; }
        const li = e.target.closest('.mk-link-item');
        if (li) {
          const p = mk.querySelector('#embLinkList')._items?.[Number(li.dataset.li)];
          if (p) { embMkClose(); embInsert(p.links ? p.links.map(l => `${escapeHtml(l.label)}: <a href="${embAttr(l.url)}">${escapeHtml(l.url)}</a>`).join('<br><br>') + '<br>' : `<a href="${embAttr(p.url)}">${escapeHtml(p.label)}</a>&nbsp;`); }
          return;
        }
        const saved = e.target.closest('.mk-saved');
        if (saved && !e.target.closest('.mk-saved-del')) {
          const t = mk.querySelector('#embSavedList')._items?.[Number(saved.dataset.i)];
          if (!t) return;
          const first = (getContact()?.first || '').trim();
          const text = first ? String(t.body).replaceAll('{first_name}', first) : String(t.body);
          embMkClose();
          embInsert(escapeHtml(text).replace(/\n/g, '<br>'));
          return;
        }
        const tile = e.target.closest('#embAttachTile');
        if (tile) { embPickPicture(tile); return; }
      });
      const debounce = (fn, ms) => { let t; return (e) => { clearTimeout(t); t = setTimeout(() => fn(e.target.value.trim()), ms); }; };
      mk.querySelector('#embEmojiSearch').addEventListener('input', debounce(() => renderEmojiGrid(mk.querySelector('#embEmojiTabs'), mk.querySelector('#embEmojiGrid')), 120));
      mk.querySelector('#embGifSearch').addEventListener('input', debounce((v) => loadGifs(v, mk.querySelector('#embGifGrid')), 350));
      mk.querySelector('#embVideoSearch').addEventListener('input', debounce((v) => loadMkVideos(v, mk.querySelector('#embVideoList')), 350));
      mk.querySelector('#embSavedSearch').addEventListener('input', debounce((v) => loadSaved(v, mk.querySelector('#embSavedList')), 200));
      mk.querySelector('#embLinkSearch').addEventListener('input', (e) => renderStudentLinks(mk.querySelector('#embLinkList'), e.target.value));
    }
    // YouTube: linked thumbnail + linked title. Drive: linked title (a Drive
    // thumbnail link expires, so it can't go in an email); the server turns
    // on "anyone with the link can view" for that one file, same as the
    // reply box does.
    async function embUseVideo(v) {
      if (!v || !embEl) return;
      if (v.source === 'drive' && !v.url) {
        const r = await fetch('/api/inbox/content/drive-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileId: v.fileId }) }).catch(() => null);
        const d = r && r.ok ? await r.json().catch(() => ({})) : {};
        if (!d.url) { showToast(d.error || 'Could not get a link for that Drive video', true); return; }
        v.url = d.url;
      }
      if (!embEl) return;
      embMkClose();
      const href = embAttr(v.url), title = escapeHtml(v.title || 'Watch the video');
      const thumb = v.source !== 'drive' && v.thumb ? `<div><a href="${href}"><img src="${embAttr(v.thumb)}" alt="${embAttr(v.title || '')}" width="320" style="display:block;width:320px;max-width:100%;height:auto;border:0;border-radius:8px"></a></div>` : '';
      embInsert(`${thumb}<div><a href="${href}">${title}</a></div><div><br></div>`);
    }
    async function embPickPicture(btn) {
      if (!embEl) return;
      try {
        if (!window.MmsMedia) await new Promise((resolve, reject) => { const sc = document.createElement('script'); sc.src = '/mms-media.js'; sc.onload = resolve; sc.onerror = reject; document.head.appendChild(sc); });
        if (btn) btn.disabled = true;
        const r = await window.MmsMedia.pickAndUpload({});
        if (r && embEl) { embMkClose(); embInsert(`<img src="${embAttr(embAbsUrl(r.url))}" alt="" style="max-width:100%;height:auto"><br>`); }
      } catch (err) { showToast(err.message || 'Could not add that picture', true); }
      finally { if (btn?.isConnected) btn.disabled = false; }
    }
    async function sendEmailBuilder() {
      if (!embEl || state.sendInFlight) return;
      const contactId = embContactId;
      const bodyEl = embEl.querySelector('#embBody');
      const text = bodyEl.innerText.trim();
      const hasImg = !!bodyEl.querySelector('img');
      if (!text && !hasImg) { showToast('Write something first', true); bodyEl.focus(); return; }
      const subject = embEl.querySelector('#embSubject').value.trim();
      if (!subject && !confirm('Send without a subject?')) return;
      const fromUserId = embEl.querySelector('#embFrom')?.value;
      const replyTo = state.composeReplyTo;
      const btn = embEl.querySelector('#embSend');
      state.sendInFlight = true;
      btn.disabled = true; btn.querySelector('span').textContent = 'Sending…';
      let r = null, d = null;
      try {
        r = await fetch('/api/inbox/send', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contactId, channel: 'email', subject, fromUserId,
            body: text || 'Picture', bodyHtml: bodyEl.innerHTML,
            quotedHtml: replyTo?.quotedHtml, quotedMeta: replyTo?.quotedMeta,
          }),
        });
        d = await r.json().catch(() => null);
      } catch (e) { d = { error: e.message }; }
      finally { state.sendInFlight = false; }
      if (!r || !r.ok) {
        if (btn.isConnected) { btn.disabled = false; btn.querySelector('span').textContent = 'Send'; }
        showToast(d?.error || 'Send failed', true);
        return;
      }
      closeEmailBuilder(true);
      delete state.emailBuilderDraftByContact[contactId];
      config.onMessageSent?.(contactId, { channel: 'email', body: text, subject });
      if (state.contactId === contactId) { state.composeReplyTo = null; loadThread(); }
    }
    // Sends the picked emoji as a brand-new outbound SMS to this contact --
    // there's no "reaction"/tapback concept on plain SMS the way chat-app's
    // own native protocol has one, so "liking" a text here just IS sending
    // them that emoji back, the same as typing it into the compose box and
    // hitting Send. No success toast (matches sendComposeMessage -- the
    // emoji showing up in the thread below is already the confirmation).
    async function sendQuickReaction(emoji) {
      const contactId = state.contactId;
      if (!contactId) return;
      const body = reactingToText ? `${emoji} to your message: ${reactingToText}` : emoji;
      const r = await fetch('/api/inbox/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId, channel: 'sms', body }),
      }).catch(() => null);
      reactingToText = '';
      if (!r || !r.ok) { showToast('Could not send', true); return; }
      loadThread();
    }
    // Copy / paste of message text (Lee, 2026-11-14). The copied text is also
    // kept in localStorage so Paste works even where the browser/app won't
    // let a page read the system clipboard.
    let copyingText = '';
    const LAST_COPY_KEY = 'crmLastCopiedText';
    async function copyMessageText(text) {
      if (!text) return;
      try { localStorage.setItem(LAST_COPY_KEY, text); } catch {}
      let ok = false;
      try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); ok = true; } } catch {}
      if (!ok) {
        try {
          const ta = document.createElement('textarea');
          ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
          document.body.appendChild(ta); ta.select(); ok = document.execCommand('copy'); ta.remove();
        } catch {}
      }
      if (typeof showToast === 'function') showToast('Copied');
    }
    async function pasteIntoCompose() {
      const bodyEl = cq('#composeBody');
      if (!bodyEl) return;
      let text = '';
      try { if (navigator.clipboard?.readText) text = await navigator.clipboard.readText(); } catch {}
      if (!text) { try { text = localStorage.getItem(LAST_COPY_KEY) || ''; } catch {} }
      if (!text) { if (typeof showToast === 'function') showToast('Nothing copied yet', true); return; }
      insertAtCursor(bodyEl, text);
      if (contactIdForDraft()) state.composeDraftByContact[contactIdForDraft()] = bodyEl.value;
      fitComposeBody();
    }
    function contactIdForDraft() { return state.contactId || null; }
    function saveDraftMode() {
      const id = state.contactId;
      if (id) state.composeModeByContact[id] = state.composeChannel === 'sms' ? 'sms' : state.composeReplyTo ? 'reply' : 'email';
    }
    function hasDraft(id) { return !!((state.composeDraftByContact[id] || '').trim() || (state.composeSubjectByContact[id] || '').trim()); }
    function clearDraft(id) {
      delete state.composeDraftByContact[id];
      delete state.composeSubjectByContact[id];
      delete state.composeModeByContact[id];
    }
    function placePanelAt(panel, x, y) {
      panel.style.visibility = 'hidden';
      panel.style.left = '0px'; panel.style.top = '0px';
      const w = panel.offsetWidth, h = panel.offsetHeight;
      const left = Math.max(8, Math.min(x - w / 2, window.innerWidth - w - 8));
      let top = y - h - 12;
      if (top < 8) top = Math.min(y + 12, window.innerHeight - h - 8);
      panel.style.left = left + 'px'; panel.style.top = top + 'px';
      panel.style.visibility = '';
    }
    function _toggleMsgReactPanel(forceOpen, x, y) {
      const panel = cq('#msgReactPanel');
      if (!panel) return;
      const opening = forceOpen === undefined ? !panel.classList.contains('open') : !!forceOpen;
      panel.classList.toggle('open', opening);
      if (opening && x != null && y != null) {
        // Measure while hidden (display is already 'block' from the 'open'
        // class above) so placement uses the panel's real rendered size
        // instead of a guessed constant -- same reasoning as the booking
        // panel's own viewport clamp.
        panel.style.visibility = 'hidden';
        panel.style.left = '0px'; panel.style.top = '0px';
        const w = panel.offsetWidth, h = panel.offsetHeight;
        let left = Math.max(8, Math.min(x - w / 2, window.innerWidth - w - 8));
        // Opens ABOVE the press point by default (a thumb/cursor just sat on
        // the message, so the bar reads better floating over what's above
        // it) with a fallback below when there's no room above.
        let top = y - h - 12;
        if (top < 8) top = Math.min(y + 12, window.innerHeight - h - 8);
        panel.style.left = left + 'px';
        panel.style.top = top + 'px';
        panel.style.visibility = '';
      }
    }
    async function loadGifs(q, gridArg) {
      const grid = gridArg || cq('#composeGifGrid');
      if (!grid) return;
      if (!gridArg) mkGifQuery = q || '';
      const seq = grid._seq = (grid._seq || 0) + 1;
      // What's showing stays put (dimmed) until the new GIFs arrive, so the
      // box never collapses while typing a search.
      if (grid.querySelector('img')) grid.style.opacity = '.55';
      else grid.innerHTML = '<div class="mk-empty">Loading…</div>';
      const r = await fetch('/api/inbox/gifs?q=' + encodeURIComponent(q || '')).catch(() => null);
      const d = r && r.ok ? await r.json().catch(() => null) : null;
      if (seq !== grid._seq || !grid.isConnected) return;
      grid.style.opacity = '';
      if (!d) { grid.innerHTML = '<div class="mk-empty">Could not load GIFs.</div>'; return; }
      if (d.needsConfig) { grid.innerHTML = '<div class="mk-empty">GIF search isn\'t configured yet -- Settings &gt; Twilio &gt; GIF Search.</div>'; return; }
      const img = g => `<img src="${escapeHtml(g.preview)}" data-full="${escapeHtml(g.full)}" loading="lazy"/>`;
      const sent = q ? [] : (d.sent || []);
      const sentSet = new Set(sent.map(g => g.full));
      const fresh = (d.gifs || []).filter(g => !sentSet.has(g.full));
      grid.innerHTML = sent.length
        ? `<div class="mk-label">Sent before</div>${sent.map(img).join('')}<div class="mk-label">Trending</div>${fresh.map(img).join('')}`
        : (fresh.map(img).join('') || '<div class="mk-empty">No GIFs found</div>');
      grid.scrollTop = 0;
    }
    // Stages the GIF (attaches it, doesn't send it): a preview above the
    // reply box, sent together with the message on the next real Send.
    function sendGifPicked(url) {
      closeComposeMk(false);
      mkGifQuery = '';
      const contactId = state.contactId;
      if (!contactId) return;
      addPendingMedia(contactId, { url, kind: 'gif' });
      render();
    }

    // ── AI assist ───────────────────────────────────────────────────────
    async function generateAiContent(channel, btn) {
      const contactId = state.contactId;
      if (!contactId) return;
      btn.disabled = true;
      btn.classList.add('loading');
      try {
        const r = await fetch('/api/ai-agents/generate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contactId, channel }),
        });
        const d = await r.json();
        if (!r.ok) { showToast(d.error || 'Could not generate', true); return; }
        if (d.status === 'skip') { showToast(d.reason || 'No response needed right now'); return; }
        if (d.status === 'escalate') { showToast('⚠️ ' + d.reason, true); return; }
        state.composeChannel = channel;
        state.composeView = 'compose';
        render();
        if (channel === 'email' && d.subject) cq('#composeSubject').value = d.subject;
        cq('#composeBody').value = d.body || '';
        state.composeDraftByContact[contactId] = d.body || '';
        if (channel === 'email' && d.subject) state.composeSubjectByContact[contactId] = d.subject;
        saveDraftMode();
        fitComposeBody(); // AI Assist draft can be several lines
        if (d.buyingSignal) showToast('🔥 Buying signal detected — consider taking over');
      } catch {
        showToast('Could not generate', true);
      } finally {
        btn.disabled = false;
        btn.classList.remove('loading');
      }
    }
    async function loadAiSummary(contactId) {
      const panel = cq('#aiSummaryPanel');
      if (!panel) return;
      try {
        const r = await fetch('/api/ai-agents/summarize', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactId }),
        });
        const d = await r.json();
        if (!r.ok) { panel.innerHTML = `<div class="pra-muted">${escapeHtml(d.error || 'Could not load summary')}</div>`; return; }
        panel.innerHTML = `
          <div class="ai-summary-row"><div class="ai-summary-label">Goal</div>${escapeHtml(d.goal || 'Unclear')}</div>
          <div class="ai-summary-row"><div class="ai-summary-label">Objections</div>${escapeHtml(d.objections || 'None raised')}</div>
          <div class="ai-summary-row"><div class="ai-summary-label">Recommendation</div>${escapeHtml(d.recommendation || '—')}</div>
          ${d.takeover ? `<div class="ai-summary-takeover">🔥 Consider taking over — ${escapeHtml(d.takeoverReason || '')}</div>` : ''}
        `;
      } catch { panel.innerHTML = '<div class="pra-muted">Could not load summary.</div>'; }
    }

    // ── Compose ─────────────────────────────────────────────────────────
    // Drag handle between chat-thread and compose-bar -- re-wired every
    // render() call since that replaces the container's innerHTML wholesale,
    // tearing down any listener attached to the old element. Uses pointer
    // capture on the handle itself so move/up keep firing even once the
    // pointer leaves the thin 8px strip, instead of needing document-level
    // listeners.
    // Same model as the student chat app (chat.html setupComposerResize):
    // the reply box is always exactly as tall as what's typed, and dragging
    // the handle on its top edge sets how tall it may GROW before it scrolls
    // inside (120-360px) -- a cap, never a starting size. Saved per device.
    function wireComposeResize() {
      const handle = cq('#composeResizeHandle');
      if (!handle) return;
      handle.onpointerdown = (e) => {
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        const startY = e.clientY;
        const startCap = composeMaxH();
        handle.classList.add('dragging');
        const onMove = (ev) => {
          setComposeMaxH(startCap + (startY - ev.clientY)); // dragging up raises the cap
          fitComposeBody();
        };
        const onUp = () => {
          handle.releasePointerCapture(e.pointerId);
          handle.removeEventListener('pointermove', onMove);
          handle.removeEventListener('pointerup', onUp);
          handle.removeEventListener('pointercancel', onUp);
          handle.classList.remove('dragging');
          try { localStorage.setItem(COMPOSE_MAX_KEY, String(composeMaxH())); } catch {}
        };
        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onUp);
        // pointercancel (not pointerup) is what actually fires if a touch
        // drag ever still gets reclaimed by the browser -- without this the
        // 'dragging' class (and the listeners themselves) never clean up.
        handle.addEventListener('pointercancel', onUp);
      };
    }

    async function sendComposeMessage() {
      // Hard guard against duplicate sends -- confirmed live that when the
      // backend is slow (scheduler contention can stall any request for
      // 10-20+s, unrelated to this send path itself), staff assume a slow
      // "Sending…" button means it failed and click again, sending the
      // same reply twice. This makes a second invocation a no-op for as
      // long as the first request is actually in flight, regardless of how
      // many times the button gets clicked (or double-fires some other
      // way) in the meantime -- independent of the button's own disabled
      // attribute, which a fast double-click can race past before the
      // first paint even applies it.
      if (state.sendInFlight) return;
      state.sendInFlight = true;
      const contactId = state.contactId;
      const bodyEl = cq('#composeBody');
      const body = (bodyEl?.value || '').trim();
      if (contactId && mediaUploading(contactId)) { state.sendInFlight = false; showToast('Still uploading -- one moment', true); return; }
      const mediaUrls = contactId ? readyMediaUrls(contactId) : [];
      const mediaUrl = mediaUrls[0];
      // A staged GIF makes an otherwise-empty message real and sendable
      // (a picture message legitimately has no text) -- text is only
      // required when there's no attachment to carry it instead.
      if ((!body && !mediaUrl) || !contactId) { state.sendInFlight = false; return; }
      const subject = state.composeChannel === 'email' ? cq('#composeSubject')?.value.trim() : undefined;
      const fromUserId = state.composeChannel === 'email' ? cq('#composeFromUserId')?.value : undefined;
      const btn = cq('#composeSendBtn');
      btn.disabled = true; btn.textContent = '…';
      // Ticks up while the request is in flight so a genuinely slow (not
      // stuck) send reads as "still working" instead of looking frozen --
      // the exact ambiguity that led to the double-sends this is fixing.
      const startedAt = Date.now();
      const elapsedTimer = setInterval(() => {
        if (btn.isConnected) btn.textContent = `${Math.round((Date.now() - startedAt) / 1000)}s`;
      }, 1000);
      const isReply = state.composeChannel === 'email' && state.composeReplyTo;
      let r = null, d = null, networkError = null;
      try {
        r = await fetch('/api/inbox/send', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contactId, channel: state.composeChannel, subject, body, fromUserId, mediaUrl, mediaUrls: mediaUrls.length > 1 ? mediaUrls : undefined,
            quotedHtml: isReply ? state.composeReplyTo.quotedHtml : undefined,
            quotedMeta: isReply ? state.composeReplyTo.quotedMeta : undefined,
          }),
        });
        d = await r.json();
      } catch (e) {
        networkError = e;
      } finally {
        clearInterval(elapsedTimer);
        state.sendInFlight = false;
      }
      btn.disabled = false; btn.innerHTML = COMPOSE_SEND_ICON;
      if (networkError || !r.ok) { showToast(d?.error || networkError?.message || 'Send failed', true); return; }
      config.onMessageSent?.(contactId, { channel: state.composeChannel, body: body || (mediaUrl ? 'Picture' : ''), subject });
      // No "Sent" success toast here -- the message immediately appearing in
      // the thread below is already the confirmation; the toast (fixed
      // bottom-right) just sat as a redundant dark box on top of the Send
      // button itself, right where the compose bar already lives.
      clearDraft(contactId);
      delete state.composePendingMediaByContact[contactId];
      // Resets to the exact same state this panel opens with for a fresh
      // conversation -- not just clearing composeReplyTo (which alone left
      // composeView/composeBarHeight whatever they happened to be), so
      // hitting Send always lands back on the plain default Send box, never
      // still looking like "Reply To Email" or a manually-resized compose
      // bar left over from the reply. composeChannel is deliberately NOT
      // reset here (see below) -- sending an SMS should leave the SMS tab
      // selected, not bounce back to Email.
      state.composeReplyTo = null;
      state.composeView = 'compose';
      state.composeBarHeight = null;
      // Sending does NOT mark the conversation done on its own -- per
      // explicit direction, only the manual Mark Done button (below) should
      // clear Unresponded. A reply is often one of several messages a real
      // conversation needs before it's actually resolved; auto-clearing it
      // the instant any reply goes out hid conversations that still needed
      // attention. This also used to be a blocking network round trip here,
      // adding real latency to every send for a side effect that's gone now.
      if (state.contactId !== contactId) return; // superseded by a later switchContact
      const clickItems = state.threadItems.filter(i => i.itemType === 'click');
      const threadRes = await fetch('/api/inbox/contact/' + contactId);
      const threadJson = threadRes.ok ? await threadRes.json() : null;
      state.threadItems = threadJson ? [...threadJson.items, ...clickItems] : clickItems;
      if (threadJson) { state.replyPause = threadJson.replyPause || null; state.lowTicket = !!threadJson.lowTicket; state.signet = threadJson.signet || null; state.accessLinks = threadJson.accessLinks || null; }
      if (state.contactId !== contactId) return;
      render();
      config.onThreadLoaded?.(state.threadItems);
    }

    // "Renew by <end date>" right of the assigned user -- orange within 2 months of
    // an enrolled student's END DATE, pink within 1 (server decides, see sqlite_inbox.js).
    function renewPillHtml(rn) {
      const color = '#ff9f1c'; // renewals are orange only (Lee 2026-12-10)
      const [y, m, d] = String(rn.endDate).split('-').map(Number);
      const label = new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      return `<span title="Enrolled student -- end date ${label}" style="margin-left:8px;padding:2px 9px;border-radius:10px;border:1px solid ${color};background:${color}22;color:${color};font-size:.72rem;font-weight:700;white-space:nowrap">Renew by ${label}</span>`;
    }

    // ── Full render ─────────────────────────────────────────────────────
    function render() {
      const contact = getContact();
      const contactId = state.contactId;
      const emailOk = contact?.email, smsOk = contact?.phone;
      const emailItems = state.threadItems.filter(i => i.itemType === 'email');
      const showToolbar = typeof config.showComposeToolbar === 'function' ? config.showComposeToolbar() : config.showComposeToolbar !== false;

      // Header (Lee, 2026-11-13), every screen size:
      //   badge + full name
      //   email · phone
      //   time · Zoom          | status   (full text)
      //   Since date (+renew)  | assigned (same width as status)
      //   Email/SMS Opt Out    | Mark Done (same size + font, not bold)
      // The right-hand column is one grid column, so the three controls are
      // always the same width (the widest of them, capped at ~half the row).
      const phoneLink = contact?.phone ? `<a class="pra-tel-link" href="tel:${escapeHtml(contact.phone.replace(/[^\d+]/g, ''))}" data-call-name="${escapeHtml(`${contact?.first || ''} ${contact?.last || ''}`.trim())}" onclick="event.preventDefault();event.stopPropagation();window.CallPopup.open({contactId:'${contactId}',phone:'${escapeHtml(contact.phone.replace(/[^\d+]/g, ''))}',anchorEl:this})">${escapeHtml(contact.phone)}</a>` : '';
      // Enrolled / On Hold contacts: the button reads Renew / Travel, like chat-app's (Lee, 2026-12-05).
      function enrollBtnLabel(st) { return (/^ENROLLED$/i.test(String(st || '')) || window.HoldPopup?.is(st)) ? 'Renew / Travel' : 'Enroll'; }
      const headerHtml = isFull ? `
        <div class="chat-panel-header">
          ${config.onBack ? `<button class="chat-back-btn" id="chatBackBtn" title="Back to chats">&larr;</button>` : ''}
          <span class="chat-panel-name-row">
            <span class="pra-badge pra-badge-${contact?.programType || ''}" id="chatPanelTypeBadge" title="Click to change">${contact?.programType ? escapeHtml(contact.programType) : 'SET TYPE'}</span>
            <a class="chat-panel-name" id="chatPanelNameLink" role="button" tabindex="0" title="Open contact details">${escapeHtml(config.getDisplayName ? (config.getDisplayName() || '') : `${contact?.first || ''} ${contact?.last || ''}`.trim())}<span class="cpn-chev" aria-hidden="true">&rsaquo;</span></a>
            ${contactId ? `<button type="button" class="pra-btn pra-btn-outline cph-cal-btn cph-enroll-inline" title="Book a call on a calendar">${CALENDAR_ICON}</button>` : ''}${contactId && window.EnrollPopup ? `<button class="pra-btn pra-btn-sm cph-enroll-btn cph-enroll-inline" type="button" title="Enroll / take payment">${enrollBtnLabel(contact?.status)}</button>` : ''}
          </span>
          <div class="chat-panel-sub">
            <div class="cph-main">
            <div class="cph-full cph-contact">${contact?.email ? escapeHtml(contact.email) : ''}${phoneLink ? `<span class="cph-phone-inline">${contact?.email ? ' · ' : ''}${phoneLink}</span>` : ''}</div>
            ${state.upcomingBooking ? `<div class="cph-full cph-booking">${bookingLinkHtml()}</div>` : ''}
            <div class="cph-left cph-timezoom">${[
              // The contact's own local time (see contact-time.js) -- ''
              // (dropped by the filter) when the number doesn't reveal a
              // timezone or that script isn't loaded.
              contact?.phone && window.PRAContactTime ? window.PRAContactTime.chipHtml(contact.phone) : '',
            ].filter(Boolean).join(' · ')}${zoomLinkHtml(config.currentUser)}</div>
            <div class="cph-left cph-since">${contactId ? createdPillHtml(contact) : ''}${contact?.renewal ? renewPillHtml(contact.renewal) : ''}${contactId && window.EnrollPopup?.paymentPillHtml ? window.EnrollPopup.paymentPillHtml({ ...contact, id: contactId }) : ''}</div>
            <div class="cph-left chat-optout-line">${optOutTogglesHtml(contact)}${replyPausePillHtml(state.replyPause)}</div>
            </div>
            <div class="cph-side">
            ${phoneLink ? `<div class="cph-right cph-phone">${phoneLink}</div>` : ''}
            <div class="cph-right cph-enroll">${contactId ? `<button type="button" class="pra-btn pra-btn-outline cph-cal-btn" title="Book a call on a calendar">${CALENDAR_ICON}</button>` : ''}${contactId && window.EnrollPopup ? `<button class="pra-btn pra-btn-sm cph-enroll-btn cph-enroll-side" type="button" title="Enroll / take payment">${enrollBtnLabel(contact?.status)}</button>` : ''}</div>
            <div class="cph-right cph-status">${contactId && window.StatusHistory ? window.StatusHistory.buttonHtml('chatStatusHistoryBtn') : ''}${state.signet ? signetMarkHtml(state.signet, 'cph-signet', 'button') : ''}${state.lowTicket ? '<span class="cph-lowticket" title="Bought low ticket">$</span>' : ''}<select class="pra-select chat-status-select" id="chatStatusSelect" style="${config.statusGlowStyle ? config.statusGlowStyle(contact?.status) : ''}"><option value="">Status...</option>${(config.allStatuses || []).map(s => `<option value="${escapeHtml(s.label)}" ${contact?.status === s.label ? 'selected' : ''}>${escapeHtml(s.label)}</option>`).join('')}</select></div>
            <div class="cph-right cph-owner">${contactId ? ownerFieldHtml(contact) : ''}</div>
            <div class="cph-right cph-done">${contactId ? `<button class="pra-btn pra-btn-ghost pra-btn-sm" id="chatMarkDoneBtn" type="button" title="Mark as handled without replying">${markDoneLabel()}</button>` : ''}</div>
            </div>
          </div>
        </div>
      ` : '';

      const actionsHtml = `
        <div class="chat-panel-actions">
          <div class="chat-panel-task-btn">
            <button class="pra-btn pra-btn-ghost pra-btn-sm" id="chatAddTaskBtn" type="button">Tasks</button>
            <div class="task-panel" id="taskPanel">
              <div class="task-panel-list" id="taskPanelList"></div>
              <div class="task-panel-add">
                <input class="pra-input" id="taskPanelTitle" placeholder="New task or note (no date = note)..."/>
                <div class="task-panel-add-row">
                  <input class="pra-input" type="date" id="taskPanelDate"/>
                  <input class="pra-input" type="time" id="taskPanelTime"/>
                </div>
              </div>
              <div class="task-panel-footer">
                <button class="pra-btn pra-btn-ghost pra-btn-sm" id="taskPanelCancelBtn" type="button">Cancel</button>
                <button class="pra-btn pra-btn-sm" id="taskPanelAddBtn" type="button" style="margin-left:8px">Add</button>
              </div>
            </div>
          </div>
          <div class="chat-panel-task-btn" style="display:none">
            <button class="pra-btn pra-btn-ghost pra-btn-sm" id="chatAddNoteBtn" type="button">Notes</button>
            <div class="task-panel" id="notePanel">
              <div class="task-panel-list" id="notePanelList"></div>
              <div class="task-panel-add">
                <input class="pra-input" id="notePanelText" placeholder="New note..."/>
              </div>
              <div class="task-panel-footer">
                <button class="pra-btn pra-btn-ghost pra-btn-sm" id="notePanelCancelBtn" type="button">Cancel</button>
                <button class="pra-btn pra-btn-sm" id="notePanelAddBtn" type="button" style="margin-left:8px">Add</button>
              </div>
            </div>
          </div>
          <div class="chat-panel-task-btn">
            <button class="pra-btn pra-btn-ghost pra-btn-sm" id="chatPurchasesBtn" type="button">Low Ticket</button>
            <div class="task-panel" id="purchasesPanel">
              <div class="task-panel-list" id="purchasesPanelList"></div>
            </div>
          </div>
          <div class="chat-panel-task-btn">
            <button class="pra-btn pra-btn-ghost pra-btn-sm" id="chatViewCallsBtn" type="button">Calls</button>
            <div class="task-panel" id="callsPanel">
              <div class="task-panel-list" id="callsPanelList"></div>
            </div>
          </div>
          <div class="chat-panel-task-btn">
            <button class="pra-btn pra-btn-ghost pra-btn-sm" id="chatAppBtn" type="button">Application</button>
            <div class="task-panel" id="appPanel">
              <div class="task-panel-list" id="appPanelList"></div>
            </div>
          </div>
          ${contactId ? `
          <div class="chat-panel-task-btn chat-booking-anchor">
            <div class="task-panel" id="bookingPanel">
              <div class="task-panel-list" id="bookingPanelList"></div>
            </div>
          </div>
          ` : ''}
          ${!isFull && contactId ? `<button class="pra-btn pra-btn-ghost pra-btn-sm" id="chatMarkDoneBtn" type="button" title="Mark as handled without replying">${markDoneLabel()}</button>` : ''}
        </div>
      `;

      container.innerHTML = `
        ${headerHtml}
        ${actionsHtml}
        <div class="chat-drawer" id="chatDrawer"></div>
        ${emailStatsHtml(emailItems)}
        <div class="chat-thread" id="chatThread"></div>
        ${showToolbar ? `
        <!-- Long-press (touch) / right-click (desktop) on an inbound SMS
             bubble opens this -- picking an emoji sends it as a real new
             outbound SMS (there's no native "reaction" on plain SMS), same
             quick-emoji-row-plus-"+" shape as chat-app's own message action
             bar, just simplified since there's nothing here to react ON
             (star/forward/reply/delete) besides the reaction itself. -->
        <div class="task-panel msg-react-panel" id="msgReactPanel">
          <div class="msg-react-row" id="msgReactRow">
            ${QUICK_REACT_EMOJIS.map(e => `<button type="button" class="mab-emoji" data-emoji="${e}">${e}</button>`).join('')}
            <button type="button" class="mab-emoji-plus" id="msgReactMoreBtn" title="More emoji">+</button>
          </div>
          <button type="button" class="msg-menu-item" id="msgCopyBtn">Copy text</button>
        </div>
        <!-- Long-press / right-click in the typing box (Lee, 2026-11-14):
             Paste the last copied text -- e.g. a good text Alexis sent one
             lead, reused for another. -->
        <div class="task-panel msg-react-panel" id="composePasteMenu">
          <div class="compose-edit-row">
            <button type="button" class="msg-menu-item" data-edit="cut">Cut</button>
            <button type="button" class="msg-menu-item" data-edit="copy">Copy</button>
            <button type="button" class="msg-menu-item" data-edit="paste" id="composePasteBtn">Paste</button>
            <button type="button" class="msg-menu-item" data-edit="selectall">Select all</button>
          </div>
        </div>
        ` : ''}
        <div class="compose-resize-handle" id="composeResizeHandle" title="Drag to resize"></div>
        <div class="compose-bar" id="composeBar">
          ${showToolbar ? `
            <div class="compose-toolbar-row">
              <div class="compose-toolbar-scroll">
              ${state.composeChannel === 'email' && (config.teamUsers || []).length > 1 && config.currentUser?.role === 'admin' ? `
                <select class="pra-select compose-from-select" id="composeFromUserId" title="Send this email as">
                  ${config.teamUsers.map(u => `<option value="${u.id}" ${config.currentUser && u.id === config.currentUser.id ? 'selected' : ''}>${escapeHtml(u.first)} ${escapeHtml(u.last)}</option>`).join('')}
                </select>
              ` : ''}
              <div class="compose-channel-toggle compose-channel-toggle-scroll">
                <span class="compose-tab-group">
                  <button type="button" data-ch="email" class="${state.composeView === 'compose' && state.composeChannel === 'email' ? 'active' : ''} ${state.composeView === 'compose' && state.composeChannel === 'email' && state.composeReplyTo ? 'reply-mode' : ''}">${state.composeView === 'compose' && state.composeChannel === 'email' && state.composeReplyTo ? 'Reply' : 'Email'}</button>
                  ${state.aiAssistAvailable ? `<button type="button" class="ai-gen-btn" data-ai-ch="email" title="Generate email with AI">${SPARKLE_ICON}</button>` : ''}
                </span>
                <span class="compose-tab-group">
                  <button type="button" data-ch="sms" class="${state.composeView === 'compose' && state.composeChannel === 'sms' ? 'active' : ''}">SMS</button>
                  ${state.aiAssistAvailable ? `<button type="button" class="ai-gen-btn" data-ai-ch="sms" title="Generate text with AI">${SPARKLE_ICON}</button>` : ''}
                </span>
                ${state.aiAssistAvailable ? `<button type="button" data-ch="summary" class="${state.composeView === 'summary' ? 'active' : ''}">Summary</button>` : ''}
              </div>
              </div>
              ${state.composeView === 'compose' ? `<span class="sms-char-counter" id="smsCharCounter"></span>` : ''}
            </div>
          ` : ''}
          ${state.composeView === 'summary' ? `
            <div class="ai-summary-panel" id="aiSummaryPanel"><div class="pra-muted">Loading summary…</div></div>
          ` : `
            ${state.composeChannel === 'email' ? `<div class="compose-subject-row"><input class="pra-input" id="composeSubject" placeholder="Subject"/><button type="button" class="pra-btn pra-btn-outline compose-mini-btn emb-subject-btn" id="composeEmailBuilderBtn" title="Email builder (full screen)">Email Builder</button></div>` : ''}
            ${contactId ? mediaStripHtml(contactId) : ''}
            <div class="compose-row">
              <div class="compose-pill">
              <div class="compose-left-actions">
                <div class="chat-panel-task-btn compose-mk-wrap">
                  <button type="button" class="pra-btn pra-btn-outline compose-mini-btn" id="composeMkBtn" title="Videos, GIFs, emoji and more">${MK_STICKER_SVG}</button>
                  <div class="task-panel mk-panel" id="composeMkPanel" data-tab="emoji">
                    <button type="button" class="mk-expand" id="composeMkExpand" title="Full screen">${MK_CHEVRON_SVG}</button>
                    <div class="mk-sec" data-sec="emoji">
                      <input class="pra-input mk-search mk-emoji-search" id="composeEmojiSearch" placeholder="Search emoji"/>
                      <div class="emoji-tabs" id="composeEmojiTabs"></div>
                      <div class="mk-scroll"><div class="emoji-grid" id="composeEmojiGrid"></div></div>
                    </div>
                    <div class="mk-sec" data-sec="gif">
                      <input class="pra-input mk-search" id="composeGifSearch" placeholder="Search GIFs"/>
                      <div class="mk-scroll gif-grid" id="composeGifGrid"></div>
                    </div>
                    <div class="mk-sec" data-sec="video">
                      <input class="pra-input mk-search" id="composeVideoSearch" placeholder="Search YouTube, Drive and the website"/>
                      <div class="mk-vfilter"></div>
                      <div class="mk-scroll"><div class="mk-video-grid" id="composeVideoList"></div></div>
                    </div>
                    <div class="mk-sec" data-sec="saved">
                      <input class="pra-input mk-search" id="composeSavedSearch" placeholder="Search saved responses"/>
                      <div class="mk-scroll" id="composeSavedList"></div>
                      <button type="button" class="pra-btn pra-btn-ghost pra-btn-sm mk-saved-new" id="composeSavedNewBtn">+ New saved response</button>
                      <div class="mk-saved-form" id="composeSavedForm">
                        <div class="mk-saved-form-head" id="composeSavedFormHead">New saved response</div>
                        <input class="pra-input" id="composeSavedName" placeholder="Name (e.g. Booking link)"/>
                        <textarea class="pra-input" id="composeSavedBody" rows="3" placeholder="Message text -- {first_name} fills in their first name"></textarea>
                        <div class="mk-saved-form-btns">
                          <button type="button" class="pra-btn pra-btn-sm" id="composeSavedAddBtn">Save</button>
                          <button type="button" class="pra-btn pra-btn-ghost pra-btn-sm" id="composeSavedCancelBtn">Cancel</button>
                        </div>
                      </div>
                    </div>
                    <div class="mk-sec" data-sec="link">
                      <input class="pra-input mk-search" id="composeLinkSearch" placeholder="Search student pages"/>
                      <div class="mk-scroll" id="composeLinkList"></div>
                    </div>
                    <div class="mk-sec" data-sec="attach">
                      <div class="mk-attach">
                        <button type="button" class="mk-attach-btn" id="composeAttachTile"><svg viewBox="0 0 24 24" width="30" height="30" fill="none"><rect x="3" y="4" width="18" height="16" rx="2.5" stroke="#fff" stroke-width="1.6"/><circle cx="9" cy="9.5" r="1.8" stroke="#009bff" stroke-width="1.5"/><path d="M4 17l5-5 4 4 3-3 4 4" stroke="#009bff" stroke-width="1.6" stroke-linejoin="round"/></svg><span>Pictures or videos</span></button>
                      </div>
                    </div>
                    ${MK_TABS_HTML}
                  </div>
                </div>
              </div>
              <div class="compose-vn-bar" id="composeVnBar"><button type="button" class="vn-trash" id="composeVnTrash" title="Delete"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l.9 12.2a1.5 1.5 0 0 0 1.5 1.3h6.2a1.5 1.5 0 0 0 1.5-1.3L17.5 7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 11v6M14 11v6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button><span class="vn-dot"></span><span class="vn-time" id="composeVnTime">0:00</span><canvas class="vn-wave" id="composeVnWave"></canvas><span class="vn-label" id="composeVnLabel">Recording…</span></div>
              <textarea class="pra-textarea" id="composeBody" rows="1" placeholder="${state.composeChannel === 'email' ? 'Write an email…' : 'Write a text message…'}">${escapeHtml(state.composeDraftByContact[contactId] || '')}</textarea>
                <button type="button" class="pra-btn pra-btn-outline compose-mini-btn" id="composeCameraBtn" title="Pictures or videos"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 8.5a2 2 0 0 1 2-2h2l1.2-1.8a1 1 0 0 1 .8-.4h4a1 1 0 0 1 .8.4L16 6.5h2a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="12" cy="12.5" r="3.4" stroke="#009bff" stroke-width="1.6"/></svg></button>
                <button type="button" class="pra-btn pra-btn-outline compose-mini-btn" id="composeVoiceBtn" title="Voice note -- sends as text"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="9" y="3" width="6" height="11" rx="3" stroke="currentColor" stroke-width="1.6"/><path d="M6 11a6 6 0 0 0 12 0" stroke="#009bff" stroke-width="1.6" stroke-linecap="round"/><path d="M12 17v3.5M9 20.5h6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button>
              </div>
              <div class="compose-send-group">
                <button class="pra-btn compose-mini-btn compose-send-btn ${state.composeChannel === 'email' && state.composeReplyTo ? 'reply-mode' : ''}" id="composeSendBtn" title="${state.composeChannel === 'email' && state.composeReplyTo ? 'Reply' : 'Send'} (hold or right-click to send later)">${COMPOSE_SEND_ICON}</button>
                <div class="chat-panel-task-btn compose-schedule-wrap">
                  <div class="task-panel compose-schedule-panel" id="composeSchedulePanel">
                    <div class="task-panel-list" id="composeSchedulePanelList"></div>
                    <div class="task-panel-add">
                      <div class="task-panel-add-row">
                        <input class="pra-input" type="date" id="composeScheduleDate"/>
                        <input class="pra-input" type="time" id="composeScheduleTime"/>
                      </div>
                    </div>
                    <div class="task-panel-footer">
                      <button class="pra-btn pra-btn-ghost pra-btn-sm" id="composeScheduleCancelBtn" type="button">Cancel</button>
                      <button class="pra-btn pra-btn-sm" id="composeScheduleConfirmBtn" type="button" style="margin-left:8px">Schedule</button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            ${state.composeChannel === 'email' && state.composeReplyTo ? `
              <div class="compose-quote-preview">
                <div class="compose-quote-preview-head">
                  <span title="${escapeHtml(state.composeReplyTo.quotedMeta)}">${escapeHtml(state.composeReplyTo.quotedMeta)}</span>
                  <button type="button" id="composeQuoteRemoveBtn" title="Remove quoted text">✕</button>
                </div>
                <iframe id="composeQuoteFrame" sandbox=""></iframe>
              </div>
            ` : ''}
            ${state.composeChannel === 'email' && !emailOk ? '<div class="compose-hint">This contact has no email on file.</div>' : ''}
            ${state.composeChannel === 'sms' && !smsOk ? '<div class="compose-hint">This contact has no phone number on file.</div>' : ''}
          `}
        </div>
      `;

      const items = [...state.threadItems].filter(i => ['email', 'sms', 'form', 'booking', 'purchase', 'activity', 'meeting', 'click', 'task_due', 'buying_signal'].includes(i.itemType) || (i.itemType === 'call' && i.sourceType === 'crm_call')).sort((a, b) => new Date(a.at) - new Date(b.at));
      const threadEl = cq('#chatThread');
      threadEl.innerHTML = items.length ? items.map((item, idx) => item.itemType === 'email' ? emailBubbleHtml(item, idx) : item.itemType === 'sms' ? smsBubbleHtml(item) : item.itemType === 'click' ? clickBubbleHtml(item) : noteBubbleHtml(item)).join('') : state.loadError
          ? `<div class="pra-muted" style="text-align:center;padding:30px">Couldn't load this conversation.<br><button type="button" class="pra-btn" data-thread-retry style="margin-top:10px">Tap to retry</button></div>`
          : `<div class="pra-muted" style="text-align:center;padding:30px">${state.loading ? 'Loading…' : 'No messages yet.'}</div>`;
      const retryBtn = threadEl.querySelector('[data-thread-retry]');
      if (retryBtn) retryBtn.onclick = () => { state.loadError = false; state.loading = true; render(); loadThread(); };
      const emailFrameDoc = (html) => `<style>body,*{font-family:Arial,Helvetica,sans-serif!important;}</style>${html || '<p style="color:#888">(no content stored)</p>'}`;
      threadEl.querySelectorAll('[data-email-toggle]').forEach(el => el.onclick = () => {
        const wasExpanded = el.classList.contains('expanded');
        el.classList.toggle('expanded');
        if (!wasExpanded) {
          // The iframe is only built when an email is opened: one per email
          // on every redraw (134 on Stanley Collins's thread) choked phones.
          let iframe = el.querySelector('iframe');
          if (!iframe) { const holder = el.querySelector('.email-bubble-body'); if (holder) { iframe = document.createElement('iframe'); iframe.setAttribute('sandbox', ''); holder.appendChild(iframe); } }
          const item = items[Number(el.dataset.emailToggle)];
          if (!iframe || (iframe.srcdoc && !item.bodyDeferred)) return;
          if (item.body || !item.bodyDeferred) { iframe.srcdoc = emailFrameDoc(item.body); return; }
          // ?lite=1 thread: this email's HTML wasn't sent with the thread.
          iframe.srcdoc = '<p style="font-family:Arial,sans-serif;color:#888">Loading…</p>';
          const cid = state.contactId;
          fetch('/api/inbox/contact/' + encodeURIComponent(cid) + '/email-body?mid=' + encodeURIComponent(item.id))
            .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
            .then(d => { item.body = d.body || ''; item.bodyDeferred = false; iframe.srcdoc = emailFrameDoc(item.body); })
            .catch(() => { iframe.srcdoc = '<p style="font-family:Arial,sans-serif;color:#888">Couldn\'t load this email. Close and tap it again.</p>'; });
        }
      });
      threadEl.querySelectorAll('[data-reply-idx]').forEach(el => el.onclick = (e) => {
        e.stopPropagation();
        const item = items[Number(el.dataset.replyIdx)];
        state.composeReplyTo = replyToFor(item);
        state.composeChannel = 'email';
        storeChannel(state.contactId, 'email');
        state.composeView = 'compose';
        delete state.composeSubjectByContact[state.contactId]; // the reply's own subject takes over
        if (hasDraft(state.contactId)) saveDraftMode();
        render();
        const subjEl = cq('#composeSubject');
        const bodyEl = cq('#composeBody');
        if (subjEl) subjEl.value = state.composeReplyTo.subject;
        if (bodyEl) { bodyEl.focus(); fitComposeBody(); }
      });
      threadEl.scrollTop = threadEl.scrollHeight;
      // Pictures open full screen (pinch zoom); videos load when scrolled to
      // and play muted in the PRA player (crm-media.js + pra-player.js).
      // Keyboard search boxes get their clear X, the Videos tab its previews (mk-preview.js).
      if (!document.getElementById('mkPreviewJs')) { const sc = document.createElement('script'); sc.id = 'mkPreviewJs'; sc.src = '/mk-preview.js'; document.head.appendChild(sc); }
      const wireThreadMedia = () => window.CrmMedia && threadEl.isConnected && window.CrmMedia.lazyVideos(threadEl);
      if (window.CrmMedia) wireThreadMedia();
      else if (!document.getElementById('crmMediaJs')) { const sc = document.createElement('script'); sc.id = 'crmMediaJs'; sc.src = '/crm-media.js'; sc.onload = () => { const t = cq('#chatThread'); if (t && window.CrmMedia) window.CrmMedia.lazyVideos(t); }; document.head.appendChild(sc); }
      threadEl.addEventListener('click', (e) => {
        const img = e.target.closest('.sms-bubble-media');
        if (!img || !window.CrmLightbox) return;
        e.stopPropagation();
        window.CrmLightbox.open(img.currentSrc || img.src);
      });
      // Inbox message search: open the thread on the message that matched.
      if (state.highlightMid && !state.loading) {
        const hit = threadEl.querySelector(`[data-mid="${CSS.escape(state.highlightMid)}"]`);
        state.highlightMid = null;
        if (hit) { hit.scrollIntoView({ block: 'center' }); hit.classList.add('search-hit'); setTimeout(() => hit.classList.remove('search-hit'), 2600); }
      }

      if (state.focusBooking && !state.loading) scrollToBooking();

      // Long-press (touch, 450ms) / right-click (desktop) on an inbound SMS
      // bubble opens the quick-reaction bar (see _toggleMsgReactPanel).
      // Scoped to inbound only -- "liking their message" is about reacting
      // to what THEY sent, not staff's own outbound texts. threadEl itself
      // is a fresh node every render (container.innerHTML rebuild above),
      // so these listeners never need explicit teardown/re-registration.
      if (showToolbar) {
        let msgLongPressTimer = null;
        const cancelMsgLongPress = () => { if (msgLongPressTimer) { clearTimeout(msgLongPressTimer); msgLongPressTimer = null; } };
        // Outbound bubbles open the same bar with only "Copy text" (Lee,
        // 2026-11-14: reuse a good text on another lead); inbound get the
        // reactions plus Copy.
        // Phones: the phone's own text menu (Copy / Select all / Paste)
        // handles text (Lee, 2026-12-10: the custom "Copy text" bar hid it).
        // Only inbound messages still get the reaction bar on a long-press.
        const touchUI = matchMedia('(hover: none), (pointer: coarse)').matches;
        const openMsgMenu = (bubble, x, y) => {
          const text = bubble.textContent.trim();
          const inbound = !!bubble.closest('.bubble-row.inbound');
          if (touchUI && !inbound) return;
          reactingToText = text; copyingText = text;
          const panel = cq('#msgReactPanel');
          if (panel) panel.classList.toggle('copy-only', !inbound);
          const copyBtn = cq('#msgCopyBtn');
          if (copyBtn) copyBtn.style.display = text && !touchUI ? '' : 'none';
          if (!inbound && !text) return;
          _toggleMsgReactPanel(true, x, y);
        };
        threadEl.addEventListener('touchstart', (e) => {
          const bubble = e.target.closest('.bubble-row .sms-bubble');
          if (!bubble) return;
          const touch = e.touches[0];
          const x = touch.clientX, y = touch.clientY;
          // textContent skips the <img> (an MMS/GIF bubble) automatically --
          // an image-only message just reacts with no quoted text, same as
          // if there'd been nothing to quote.
          msgLongPressTimer = setTimeout(() => { openMsgMenu(bubble, x, y); msgLongPressTimer = null; }, 450);
        }, { passive: true });
        if (!window.__crmBubbleSelClamp) {
          // Dragging the selection handles stays inside the message you
          // pressed instead of spilling over the header and tabs.
          window.__crmBubbleSelClamp = true;
          document.addEventListener('selectionchange', () => {
            const sel = document.getSelection();
            if (!sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode) return;
            const a = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
            const bubble = a && a.closest && a.closest('#chatThread .sms-bubble');
            if (!bubble || bubble.contains(sel.focusNode)) return;
            const r = document.createRange(); r.selectNodeContents(bubble);
            const before = bubble.compareDocumentPosition(sel.focusNode) & Node.DOCUMENT_POSITION_PRECEDING;
            try { before ? sel.extend(r.startContainer, r.startOffset) : sel.extend(r.endContainer, r.endOffset); } catch {}
          });
        }
        threadEl.addEventListener('touchmove', cancelMsgLongPress, { passive: true });
        threadEl.addEventListener('touchend', cancelMsgLongPress);
        threadEl.addEventListener('touchcancel', cancelMsgLongPress);
        threadEl.addEventListener('contextmenu', (e) => {
          const bubble = e.target.closest('.bubble-row .sms-bubble');
          if (!bubble || touchUI) return;
          e.preventDefault();
          openMsgMenu(bubble, e.clientX, e.clientY);
        });
        const msgCopyBtn = cq('#msgCopyBtn');
        if (msgCopyBtn) msgCopyBtn.onclick = () => { _toggleMsgReactPanel(false); copyMessageText(copyingText); };
        // Typing box: right-click (desktop) / long-press (phone) -> Paste.
        const composePasteMenu = cq('#composePasteMenu');
        const composeBodyForPaste = cq('#composeBody');
        if (composePasteMenu && composeBodyForPaste) {
          const syncEditMenu = () => {
            const hasSel = composeBodyForPaste.selectionEnd > composeBodyForPaste.selectionStart;
            composePasteMenu.querySelectorAll('[data-edit="cut"], [data-edit="copy"]').forEach(b => { b.hidden = !hasSel; });
            composePasteMenu.querySelector('[data-edit="selectall"]').hidden = !composeBodyForPaste.value || (composeBodyForPaste.selectionStart === 0 && composeBodyForPaste.selectionEnd === composeBodyForPaste.value.length);
          };
          // The typing box uses the phone's / browser's own Cut-Copy-Paste-
          // Select all menu (Lee, 2026-12-10). A pasted picture or
          // screenshot attaches to the message, like the paperclip.
          void syncEditMenu;
          composeBodyForPaste.addEventListener('paste', (e) => {
            // Every pasted picture/video adds to the strip (paste, draw, paste another...).
            const files = Array.from(e.clipboardData?.items || []).filter(it => it.kind === 'file' && /^(image|video)\//.test(it.type)).map(it => it.getAsFile()).filter(Boolean);
            if (!files.length) return;
            e.preventDefault();
            stageComposeFiles(files);
          });
          // PRA Inbox app: the keyboard's "Paste" screenshot chip (PraWebView).
          if (!window.__crmKbImage) {
            window.__crmKbImage = true;
            window.addEventListener('pra-keyboard-image', async (e) => {
              if (!state.contactId || !e.detail?.dataUrl) return;
              try { const blob = await (await fetch(e.detail.dataUrl)).blob(); stageComposeFiles([new File([blob], 'screenshot', { type: e.detail.mime || blob.type || 'image/png' })]); } catch {}
            });
          }
          async function attachPastedImage(file) {
            const forContact = state.contactId;
            try {
              if (!window.MmsMedia) await new Promise((resolve, reject) => { const sc = document.createElement('script'); sc.src = '/mms-media.js'; sc.onload = resolve; sc.onerror = reject; document.head.appendChild(sc); });
              showToast('Attaching picture…');
              const { blob } = await window.MmsMedia.prepare(file);
              const url = await window.MmsMedia.upload(blob);
              addPendingMedia(forContact, { url, kind: 'image' });
              if (state.contactId === forContact) render();
            } catch (err) { showToast(err.message || 'Could not attach that picture', true); }
          }
          // Keep the typing box focused (and its selection) while tapping the menu.
          composePasteMenu.addEventListener('pointerdown', (e) => e.preventDefault());
          composePasteMenu.querySelectorAll('[data-edit]').forEach(btn => btn.onclick = () => {
            const ta = composeBodyForPaste, a = ta.selectionStart, b = ta.selectionEnd, picked = ta.value.slice(a, b);
            if (btn.dataset.edit === 'selectall') { ta.focus(); ta.select(); syncEditMenu(); return; } // menu stays up for Cut/Copy
            composePasteMenu.classList.remove('open');
            if (btn.dataset.edit === 'paste') { pasteIntoCompose(); return; }
            copyMessageText(picked);
            if (btn.dataset.edit === 'cut') {
              ta.setRangeText('', a, b, 'end'); ta.focus();
              if (contactIdForDraft()) state.composeDraftByContact[contactIdForDraft()] = ta.value;
              ta.dispatchEvent(new Event('input', { bubbles: true }));
              fitComposeBody();
            }
          });
        }
        const msgReactPanel = cq('#msgReactPanel');
        msgReactPanel?.querySelectorAll('.mab-emoji').forEach(btn => btn.onclick = () => { _toggleMsgReactPanel(false); sendQuickReaction(btn.dataset.emoji); });
        const msgReactMoreBtn = cq('#msgReactMoreBtn');
        if (msgReactMoreBtn) msgReactMoreBtn.onclick = () => { _toggleMsgReactPanel(false); emojiPickMode = 'react'; _toggleComposeEmojiPanel(true); };

        container.querySelectorAll('.compose-channel-toggle [data-ch]').forEach(btn => {
          // Typing with the phone keyboard up: the tap must not blur the reply
          // box, and render() swaps the box for a new one, so focus goes
          // straight back in the same tap (keeps the keyboard up).
          const typing = () => ['composeBody', 'composeSubject'].includes(document.activeElement?.id) && container.contains(document.activeElement);
          btn.onmousedown = (e) => { if (typing() && btn.dataset.ch !== 'summary') e.preventDefault(); };
          btn.onclick = () => {
          const old = typing() ? cq('#composeBody') : null;
          const sel = old && [old.selectionStart, old.selectionEnd];
          state.composeReplyTo = null; // manually switching tabs exits reply mode
          if (btn.dataset.ch === 'summary') state.composeView = 'summary';
          else { state.composeChannel = btn.dataset.ch; storeChannel(state.contactId, btn.dataset.ch); state.composeView = 'compose'; if (hasDraft(state.contactId)) saveDraftMode(); }
          render();
          const body = sel && cq('#composeBody');
          if (body) { body.focus({ preventScroll: true }); try { body.setSelectionRange(sel[0], sel[1]); } catch {} }
          };
        });
        container.querySelectorAll('.ai-gen-btn').forEach(btn => btn.onclick = () => generateAiContent(btn.dataset.aiCh, btn));
      }
      const subjDraftEl = cq('#composeSubject');
      if (subjDraftEl && contactId) {
        subjDraftEl.value = state.composeSubjectByContact[contactId] || '';
        subjDraftEl.addEventListener('input', () => { state.composeSubjectByContact[contactId] = subjDraftEl.value; saveDraftMode(); });
      }
      if (state.composeChannel === 'email' && state.composeReplyTo) {
        const quoteFrame = cq('#composeQuoteFrame');
        if (quoteFrame) quoteFrame.srcdoc = `<style>body{font-family:Arial,Helvetica,sans-serif;margin:0;padding:8px;color:#333}</style>${state.composeReplyTo.quotedHtml}`;
        const subjFill = cq('#composeSubject');
        if (subjFill && !subjFill.value) subjFill.value = state.composeReplyTo.subject;
        const quoteRemoveBtn = cq('#composeQuoteRemoveBtn');
        if (quoteRemoveBtn) quoteRemoveBtn.onclick = () => { state.composeReplyTo = null; render(); };
      }
      if (state.composeView === 'summary') { if (contactId) loadAiSummary(contactId); }
      else {
        // Every keystroke saves into state (not just the DOM), keyed to
        // THIS contact -- see composeDraftByContact's own comment for why.
        const bodyEl = cq('#composeBody');
        if (bodyEl && contactId) bodyEl.addEventListener('input', () => { state.composeDraftByContact[contactId] = bodyEl.value; saveDraftMode(); });
        const embBtn = cq('#composeEmailBuilderBtn');
        if (embBtn) embBtn.onclick = (e) => { e.stopPropagation(); openEmailBuilder(); };
        const sendBtn = cq('#composeSendBtn'); if (sendBtn) sendBtn.onclick = () => (vnActive() ? sendVoiceNote() : sendComposeMessage());
        const voiceBtn = cq('#composeVoiceBtn'); if (voiceBtn) voiceBtn.onclick = (e) => { e.stopPropagation(); startVoiceNote(); };
        const vnTrash = cq('#composeVnTrash'); if (vnTrash) vnTrash.onclick = (e) => { e.stopPropagation(); cancelVoiceNote(); };
        vnSyncUi(); // a re-render mid-recording keeps the recording bar up
        // Calendar button sits left of Enroll in the header (Lee, 2026-12-06).
        [container, config.detachedRoot?.()].filter(Boolean).forEach(r => r.querySelectorAll('.cph-cal-btn').forEach(b => { b.onclick = (e) => { e.stopPropagation(); openSchedulePopup(); }; }));
        // Send later: hold Send (phone) or right-click it (desktop).
        const sendBtnEl = cq('#composeSendBtn');
        if (sendBtnEl) {
          let holdT = null;
          const openLater = () => { sendBtnEl.dataset.held = '1'; _toggleComposeSchedulePanel(true); };
          sendBtnEl.addEventListener('contextmenu', (e) => { e.preventDefault(); clearTimeout(holdT); openLater(); });
          sendBtnEl.addEventListener('touchstart', () => { clearTimeout(holdT); holdT = setTimeout(openLater, 500); }, { passive: true });
          ['touchend', 'touchmove', 'touchcancel'].forEach(ev => sendBtnEl.addEventListener(ev, () => clearTimeout(holdT), { passive: true }));
          sendBtnEl.addEventListener('click', (e) => { if (sendBtnEl.dataset.held) { delete sendBtnEl.dataset.held; e.preventDefault(); e.stopImmediatePropagation(); } }, true);
        }
        const mkBtn = cq('#composeMkBtn');
        if (mkBtn) mkBtn.onclick = (e) => {
          e.stopPropagation();
          // Keyboard icon (phone, keyboard panel up) -> back to typing.
          if (mkWhich && cq('#composeBar.mk-dock')) { closeComposeMk(true); return; }
          if (mkWhich) { closeComposeMk(false); return; }
          openComposeMk('video'); // Videos is the default tab (Lee, 2026-11-30)
        };
        const mkPanel = cq('#composeMkPanel');
        if (mkPanel) {
          // One delegated handler for every tap inside the panel.
          mkPanel.addEventListener('click', (e) => {
            const tab = e.target.closest('.mk-tab');
            if (tab) { e.stopPropagation(); if (tab.dataset.mk !== mkWhich) openComposeMk(tab.dataset.mk); return; }
            const cat = e.target.closest('.emoji-tab');
            if (cat) { e.stopPropagation(); mkEmojiCat = cat.dataset.cat; renderEmojiGrid(); return; }
            const emo = e.target.closest('.mk-emoji');
            if (emo) { onEmojiPicked(emo.textContent); return; }
            const gif = e.target.closest('#composeGifGrid img');
            if (gif) { sendGifPicked(gif.dataset.full); return; }
            const vid = e.target.closest('.mk-video');
            if (vid) { useVideo(mkVideoItems[Number(vid.dataset.i)]); return; }
            if (e.target.closest('#composeMkExpand')) { e.stopPropagation(); mkFull = !mkFull; mkFullAuto = false; mkSearchFull = null; mkAnimFull(); return; }
            const edit = e.target.closest('.mk-saved-edit');
            if (edit) { e.stopPropagation(); const t = mkSavedItems[Number(edit.dataset.edit)]; if (t) openSavedForm(t); return; }
            const del = e.target.closest('.mk-saved-del');
            if (del) {
              e.stopPropagation();
              const t = mkSavedItems[Number(del.dataset.del)];
              if (t && confirm(`Delete the saved response "${t.name}"?`)) fetch('/api/sms-templates/' + t.id, { method: 'DELETE' }).then(() => loadSaved(mkSavedQuery));
              return;
            }
            const li = e.target.closest('.mk-link-item');
            if (li) {
              const p = cq('#composeLinkList')?._items?.[Number(li.dataset.li)];
              const bodyEl = cq('#composeBody');
              if (p && bodyEl) { const docked = !!cq('#composeBar.mk-dock'); insertAtCursor(bodyEl, p.links ? (/\S$/.test(bodyEl.value.slice(0, bodyEl.selectionStart ?? bodyEl.value.length)) ? '\n\n' : '') + p.links.map(l => `${l.label}: ${l.url}`).join('\n\n') : p.url, docked); closeComposeMk(!docked); }
              return;
            }
            const saved = e.target.closest('.mk-saved');
            if (saved) { useSaved(mkSavedItems[Number(saved.dataset.i)]); return; }
            if (e.target.closest('#composeSavedNewBtn')) { openSavedForm(null); return; }
            if (e.target.closest('#composeSavedAddBtn')) { addSaved(); return; }
            if (e.target.closest('#composeSavedCancelBtn')) { closeSavedForm(); return; }
            const tile = e.target.closest('#composeAttachTile');
            if (tile) { pickAttachment(tile); return; }
          });
          // Tapping a search box (Emoji / Videos / GIF / Saved / Links) on a
          // phone opens the keyboard panel full screen, so the results aren't
          // squeezed above the phone keyboard (Lee, 2026-12-17). It shrinks
          // back when the phone keyboard goes down (mkRefit); a chevron
          // expand stays until the chevron is tapped again.

          // Drag the top strip (chevron, search, filter chips): the panel follows the
          // finger up to full screen or down to keyboard size and finishes on release
          // (Lee 2026-12-24). mk-preview.js PRAMkDrag.
          {
            const dragGo = () => window.PRAMkDrag && window.PRAMkDrag(mkPanel, {
              isFull: () => mkFull,
              set: (v) => { mkFull = v; mkFullAuto = false; mkSearchFull = null; applyMkFull(); },
              after: (full) => { if (!full && document.activeElement?.matches?.('#composeMkPanel .mk-search')) document.activeElement.blur(); },
            });
            if (window.PRAMkDrag) dragGo();
            else { if (!document.getElementById('mkPreviewJs')) { const sc = document.createElement('script'); sc.id = 'mkPreviewJs'; sc.src = '/mk-preview.js'; document.head.appendChild(sc); } document.getElementById('mkPreviewJs').addEventListener('load', dragGo, { once: true }); }
          }
          mkPanel.addEventListener('focusin', (e) => {
            if (!e.target.matches?.('.mk-search') || !isPhone() || mkFull || !cq('#composeBar.mk-dock')) return;
            mkSearchFull = { base: window.visualViewport ? window.visualViewport.height : window.innerHeight, kbSeen: false };
            mkFull = true; mkFullAuto = false; applyMkFull();
          });
          const debounce = (fn, ms) => { let t; return (e) => { clearTimeout(t); t = setTimeout(() => fn(e.target.value.trim()), ms); }; };
          cq('#composeEmojiSearch')?.addEventListener('input', debounce(() => renderEmojiGrid(), 120));
          cq('#composeGifSearch')?.addEventListener('input', debounce(loadGifs, 350));
          cq('#composeVideoSearch')?.addEventListener('input', debounce(loadMkVideos, 350));
          cq('#composeSavedSearch')?.addEventListener('input', debounce(loadSaved, 200));
          // Keep the Saved editor's text across re-renders (a new message rebuilds the bar).
          cq('#composeSavedName')?.addEventListener('input', (e) => { if (mkSavedEdit) mkSavedEdit.name = e.target.value; });
          cq('#composeSavedBody')?.addEventListener('input', (e) => { if (mkSavedEdit) mkSavedEdit.body = e.target.value; });
          cq('#composeLinkSearch')?.addEventListener('input', (e) => renderStudentLinks(cq('#composeLinkList'), e.target.value));
        }
        // A re-render (new message, etc.) rebuilds the reply bar -- bring
        // back whichever keyboard tab was up.
        if (mkWhich) { const w = mkWhich, react = emojiPickMode === 'react'; mkWhich = null; openComposeMk(w, { react }); }
        else mkSync();
        wireMediaStrip();
        const cameraBtn = cq('#composeCameraBtn');
        if (cameraBtn) cameraBtn.onclick = () => pickComposeFiles();
      }
      const backBtn = cq('#chatBackBtn');
      if (backBtn) backBtn.onclick = () => config.onBack?.();
      wireComposeResize();
      // The CRM Zoom room for this contact: guest url + a host url (12h host token).
      const zoomeRoom = async (cid) => {
        const r = await fetch('/api/zoome/room', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactId: cid }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || 'Could not open a CRM Zoom room');
        return d;
      };
      const zoomOpenBtn = cq('#chatZoomOpenBtn');
      if (zoomOpenBtn) zoomOpenBtn.onclick = async (e) => {
        e.preventDefault(); e.stopPropagation();
        const cid = state.contactId, me = config.currentUser || {};
        if (!cid) return;
        if (zoomChoiceEl) { closeZoomChoice(); return; }
        const el = openZoomChoice(zoomOpenBtn, {
          title: 'Start a video call', crmLabel: 'FlipSide', crmSub: 'Opens your room, recorded to the sales call folder',
          zoomLabel: 'Zoom', zoomSub: 'Opens your Zoom room', zoomLink: me.zoomLink, zoomHref: me.zoomLink, crmHref: '#',
        });
        // The CRM Zoom option is a real link (opens a tab everywhere, incl. the
        // phone app), so its address is filled in as soon as the room comes back.
        const crmA = el.querySelector('.zc-crm');
        crmA.setAttribute('aria-disabled', 'true'); crmA.querySelector('span').textContent = 'Getting your room ready…';
        try {
          const d = await zoomeRoom(cid);
          crmA.href = d.hostUrl; crmA.removeAttribute('aria-disabled');
          crmA.querySelector('span').textContent = 'Opens your room, recorded to the sales call folder';
        } catch (err) { crmA.querySelector('span').textContent = err.message; }
      };
      const zoomSendBtn = cq('#chatZoomSendBtn');
      if (zoomSendBtn) zoomSendBtn.onclick = async (e) => {
        e.preventDefault(); e.stopPropagation();
        if (zoomChoiceEl) { closeZoomChoice(); return; }
        const me = config.currentUser || {};
        openZoomChoice(zoomSendBtn, {
          title: 'Text + email the lead a link', crmLabel: 'FlipSide', crmSub: 'flipside.pacificrimathletics.com link (recorded)',
          zoomLabel: 'Zoom', zoomSub: 'Your Zoom link', zoomLink: me.zoomLink,
          onCrm: () => sendMeetingLink('crm'), onZoom: () => sendMeetingLink('zoom'),
        });
      };
      const sendMeetingLink = async (kind) => {
        const c = getContact(), cid = state.contactId, me = config.currentUser || {};
        if (!c || !cid || zoomSendBtn.disabled) return;
        let link = me.zoomLink;
        if (kind === 'crm') {
          try { link = (await zoomeRoom(cid)).url; } catch (err) { showToast(err.message, true); return; }
        }
        if (!link) return;
        // Wording + footer come from Settings > FlipSide (Lee, 2026-12-06).
        let fs = {};
        try { const r = await fetch('/api/flipside/settings'); if (r.ok) fs = (await r.json()).settings || {}; } catch {}
        const fill = (t) => String(t || '').replace(/\{me\}/g, (me.first || '').trim() || 'your coach').replace(/\{first\}/g, (c.first || c.firstName || '').trim()).replace(/\{link\}/g, link).replace(/Hey ,/g, 'Hey,');
        const pre = kind === 'crm' ? 'flipside' : 'zoom';
        const smsText = fill(fs[pre + 'Sms']) || `Here's the link for our meeting today: ${link}`;
        const emailBody = fill(fs[pre + 'EmailBody']) || smsText;
        const subject = fill(fs[pre + 'EmailSubject']) || 'Link for our meeting today';
        const jobs = [];
        if (c.phone && !c.smsOptOut) jobs.push(['text', { contactId: cid, channel: 'sms', body: smsText }]);
        if (c.email && !c.emailOptOut) jobs.push(['email', { contactId: cid, channel: 'email', subject, body: emailBody, ...(fs.footerTemplateId ? { footerTemplateId: fs.footerTemplateId } : {}) }]);
        if (!jobs.length) { showToast('No phone or email to send to (or opted out)', true); return; }
        zoomSendBtn.disabled = true; zoomSendBtn.textContent = 'Sending…';
        const sent = [], failed = [];
        await Promise.all(jobs.map(async ([label, payload]) => {
          try {
            const r = await fetch('/api/inbox/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
            const d = await r.json().catch(() => ({}));
            if (r.ok) { sent.push(label); config.onMessageSent?.(cid, payload); }
            else failed.push(`${label} (${d.error === 'international_number_blocked' ? 'international number' : (d.error || 'failed')})`);
          } catch (err) { failed.push(`${label} (${err.message})`); }
        }));
        if (zoomSendBtn.isConnected) { zoomSendBtn.disabled = false; zoomSendBtn.textContent = 'Send FlipSide'; }
        const what = kind === 'crm' ? 'FlipSide' : 'Zoom';
        showToast(failed.length ? `${what} ${sent.length ? 'sent by ' + sent.join(' + ') + '; ' : ''}not sent: ${failed.join(', ')}` : `${what} link sent by ${sent.join(' + ')}`, !!failed.length);
        if (!sent.length || state.contactId !== cid) return;
        const clickItems = state.threadItems.filter(i => i.itemType === 'click');
        const threadRes = await fetch('/api/inbox/contact/' + cid);
        state.threadItems = threadRes.ok ? [...(await threadRes.json()).items, ...clickItems] : clickItems;
        if (state.contactId !== cid) return;
        render();
        config.onThreadLoaded?.(state.threadItems);
      };
      wireSignetMark(); // opens their agreement in the SigNet panel
      const bookingLink = cq('#chatBookingLink');
      if (bookingLink) bookingLink.onclick = (e) => { e.preventDefault(); e.stopPropagation(); _toggleBookingPanel(); };
      cq('#chatAddTaskBtn').onclick = (e) => { e.stopPropagation(); _toggleTaskPanel(); };
      cq('#chatAddNoteBtn').onclick = (e) => { e.stopPropagation(); _toggleNotePanel(); };
      cq('#chatViewCallsBtn').onclick = (e) => { e.stopPropagation(); _toggleCallsPanel(); };
      cq('#chatPurchasesBtn').onclick = (e) => { e.stopPropagation(); _togglePurchasesPanel(); };
      cq('#chatAppBtn').onclick = (e) => { e.stopPropagation(); _toggleAppPanel(); };
      // A re-render (new message, etc.) keeps whichever drawer was open.
      container.classList.remove('drawer-open');
      if (state.openDrawer) {
        const keep = state.openDrawer;
        setDrawer(keep);
        ({ taskPanel: renderTaskPanel, notePanel: renderNotePanel, purchasesPanel: renderPurchasesPanel, callsPanel: renderCallsPanel, appPanel: renderAppPanel })[keep]?.();
      }
      cq('#chatBookingBtn')?.addEventListener('click', (e) => { e.stopPropagation(); _toggleBookingPanel(); });
      const nameLink = cq('#chatPanelNameLink');
      if (nameLink && contactId) nameLink.onclick = () => config.onOpenContactOverlay?.(contactId);
      if (isFull) {
        wireOwnerFields(container, (id, ownerId) => {
          const c2 = getContact();
          if (c2) c2.ownerId = ownerId;
          config.onOwnerChanged?.(id, ownerId);
        });
      }
      const markDoneBtn = cq('#chatMarkDoneBtn');
      if (markDoneBtn) {
        markDoneBtn.onclick = () => {
          // Optimistic -- update the button, fire onDoneChanged (which is
          // what actually pulls this conversation out of Unresponded in
          // the sidebar), and toast BEFORE the request resolves, not
          // after. Awaiting the round trip first was the entire reason
          // this felt slow: the click did nothing visible until the
          // server replied, no matter how fast that reply was. The
          // request still goes out and is still what persists the
          // change; a failure just re-flips the local state back and
          // says so, same as any other optimistic-update pattern already
          // used elsewhere in this app (e.g. the sidebar's own unread
          // clearing).
          const nextDone = !state.done;
          state.done = nextDone;
          config.onDoneChanged?.(contactId, nextDone);
          showToast(nextDone ? 'Marked done' : 'Marked not done');
          render();
          fetch(`/api/inbox/conversations/${contactId}/done`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ done: nextDone }) })
            .then(r => { if (!r.ok) throw new Error(); })
            .catch(() => {
              state.done = !nextDone;
              config.onDoneChanged?.(contactId, !nextDone);
              showToast('Could not save -- try again', true);
              render();
            });
        };
      }
      // Email/SMS opt-out toggles (header sub-line) -- same optimistic-update
      // shape as chatMarkDoneBtn above: flip the pill and the cached contact
      // immediately, PATCH in the background, roll back + toast on failure.
      const pausePill = container.querySelector('.chat-pause-pill');
      if (pausePill) pausePill.onclick = async (e) => {
        e.stopPropagation();
        const cid = state.contactId;
        if (!cid || !confirm('Start sending their automations and sequences again now?')) return;
        const r = await fetch('/api/inbox/contact/' + encodeURIComponent(cid) + '/reply-pause', { method: 'DELETE' }).catch(() => null);
        if (!r || !r.ok) { showToast('Could not resume', true); return; }
        if (state.contactId === cid) { state.replyPause = null; render(); }
        showToast('Automations resumed');
      };
      container.querySelectorAll('.chat-optout-pill').forEach(pill => {
        pill.onclick = (e) => {
          e.stopPropagation();
          const field = pill.dataset.optoutField;
          const c = getContact();
          if (!c || !contactId) return;
          const next = !c[field];
          c[field] = next;
          render();
          fetch(`/api/contacts/${contactId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: next }) })
            .then(r => { if (!r.ok) throw new Error(); showToast(next ? 'Opted out' : 'Opt-out removed'); })
            .catch(() => {
              const c2 = getContact();
              if (c2) c2[field] = !next;
              showToast('Could not save -- try again', true);
              render();
            });
        };
      });
      if (isFull && contactId) {
        const typeBadge = cq('#chatPanelTypeBadge');
        if (typeBadge && typeof window.wireInlineEditClick === 'function') {
          window.wireInlineEditClick(typeBadge, {
            field: 'programType',
            contactId,
            currentValue: contact?.programType,
            onSaved: (value) => {
              const c2 = getContact();
              if (c2) c2.programType = value;
              const badge = cq('#chatPanelTypeBadge');
              if (badge) { badge.className = `pra-badge pra-badge-${value || ''}`; badge.textContent = value ? value : 'SET TYPE'; }
              config.onProgramTypeChanged?.(contactId, value);
            },
          });
        }
      }
      const histBtn = cq('#chatStatusHistoryBtn');
      if (histBtn) histBtn.onclick = () => window.StatusHistory.toggle(histBtn, contactId);
      const statusSel = cq('#chatStatusSelect');
      if (statusSel) {
        function openChatEnrollPopup(forceKind) {
          if (!contactId) return;
          const prevStatus = getContact()?.status;
          statusSel.value = prevStatus || '';
          window.EnrollPopup.open(contactId, {
            forceKind,
            onCommitted: () => {
              showToast('Status updated');
              statusSel.value = 'ENROLLED';
              statusSel.setAttribute('style', config.statusGlowStyle ? config.statusGlowStyle('ENROLLED') : '');
              const c = getContact(); if (c) c.status = 'ENROLLED';
              relabelEnroll('ENROLLED'); config.onStatusChanged?.(contactId, 'ENROLLED');
            },
          });
        }
        // Header Enroll button (Lee, 2026-12-05): same popup as picking Enrolled.
        const relabelEnroll = (st) => [container, config.detachedRoot?.()].filter(Boolean).forEach(r => r.querySelectorAll('.cph-enroll-btn').forEach(b => { b.textContent = enrollBtnLabel(st); }));
        [container, config.detachedRoot?.()].filter(Boolean).forEach(r => r.querySelectorAll('.cph-enroll-btn').forEach(b => { b.onclick = (e) => { e.stopPropagation(); openChatEnrollPopup(); }; }));
        // Re-picking Enrolled on an already-Enrolled contact reopens the
        // popup (renewal/travel) -- see crm-nav.js's praMakeEnrolledReselectable.
        window.praMakeEnrolledReselectable?.(statusSel);
        statusSel.addEventListener('change', (e) => {
          const status = e.target.value, prevStatus = getContact()?.status;
          if (!contactId) return;
          // ENROLLED never applies here -- reverts the select back to
          // whatever it already showed and hands off to the popup, which is
          // the only thing that actually sets status to Enrolled (once its
          // own Save succeeds; see enroll-popup.js's own top comment). If
          // that never happens (cancelled, clicked away), this select is
          // already showing the right thing -- there's nothing to undo.
          if (String(status).toUpperCase() === 'ENROLLED' && window.EnrollPopup) { openChatEnrollPopup(); return; }
          if (window.HoldPopup?.is(status)) {
            statusSel.value = prevStatus || '';
            window.HoldPopup.open(contactId, { onCommitted: () => { showToast('Status updated'); statusSel.value = window.HoldPopup.name(); statusSel.setAttribute('style', config.statusGlowStyle ? config.statusGlowStyle(window.HoldPopup.name()) : ''); const c = getContact(); if (c) c.status = window.HoldPopup.name(); relabelEnroll(window.HoldPopup.name()); config.onStatusChanged?.(contactId, window.HoldPopup.name()); } });
            return;
          }
          // Optimistic, same reasoning as inline-edit.js's own status-change
          // fix -- a contact PATCH costs ~5s on the server, which used to
          // mean the glow style and onStatusChanged both sat waiting on that
          // round trip before anything visibly happened.
          showToast('Status updated');
          e.target.setAttribute('style', config.statusGlowStyle ? config.statusGlowStyle(status) : '');
          const c = getContact(); if (c) c.status = status;
          // Blacklisting opts them out of email + SMS server-side; show it now.
          if (status === 'BLACKLIST') {
            if (c) { c.emailOptOut = true; c.smsOptOut = true; }
            container.querySelectorAll('.chat-optout-pill').forEach(pill => { pill.classList.add('out'); pill.textContent = `${pill.dataset.optoutField === 'emailOptOut' ? 'Email' : 'SMS'} Opted Out`; });
          }
          relabelEnroll(status); config.onStatusChanged?.(contactId, status);
          fetch('/api/contacts/' + contactId, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) })
            .then(async r => {
              if (!r.ok) throw new Error();
              // Off Blacklist: the server lifts the opt-outs it set; show what's left.
              if (prevStatus !== 'BLACKLIST') return;
              const saved = (await r.json().catch(() => ({}))).contact; if (!saved) return;
              const c3 = getContact(); if (c3) { c3.emailOptOut = saved.emailOptOut; c3.smsOptOut = saved.smsOptOut; }
              container.querySelectorAll('.chat-optout-pill').forEach(pill => { const out = !!saved[pill.dataset.optoutField]; pill.classList.toggle('out', out); pill.textContent = `${pill.dataset.optoutField === 'emailOptOut' ? 'Email' : 'SMS'} ${out ? 'Opted' : 'Opt'} Out`; });
            })
            .catch(() => {
              e.target.value = prevStatus || '';
              e.target.setAttribute('style', config.statusGlowStyle ? config.statusGlowStyle(prevStatus) : '');
              const c2 = getContact(); if (c2) c2.status = prevStatus;
              relabelEnroll(prevStatus); config.onStatusChanged?.(contactId, prevStatus);
              showToast('Could not save -- try again', true);
            });
        });
      }
      const genSummaryBtn = cq('#chatGenSummaryImageBtn');
      if (genSummaryBtn) {
        // Same dedicated-tab pattern as contact-detail.html's own button --
        // generation runs on gpt-image-2 and regularly takes 60-90s, so this
        // opens summary-image.html (which does its own fetch) instead of
        // blocking this panel; opening synchronously on click, before any
        // await, also avoids popup blockers.
        genSummaryBtn.addEventListener('click', () => {
          if (!contactId) return;
          const name = (config.getDisplayName ? config.getDisplayName() : `${contact?.first || ''} ${contact?.last || ''}`.trim()) || 'Contact';
          window.open('/summary-image.html?contactId=' + encodeURIComponent(contactId) + '&name=' + encodeURIComponent(name), '_blank');
        });
      }

      fitComposeBody();

      // Just VIEWING a thread is deliberately NOT the same as responding to
      // it -- see sendComposeMessage/Mark Done above for the only two things
      // that actually count as responding. /opened still fires on every
      // render, though, and clears the row's visual glow immediately.
      if (contactId && !state.loading) { // the instant pre-load render from switchContact isn't a real view yet
        fetch(`/api/inbox/conversations/${contactId}/opened`, { method: 'POST' });
        config.onOpened?.(contactId);
      }
    }

    // ── Public instance API ─────────────────────────────────────────────
    function replyToFor(item) {
      const c2 = getContact();
      const fromAddr = extractEmailAddr(item.from) || (c2 ? `${c2.first || ''} ${c2.last || ''}`.trim() : '') || 'they';
      return {
        subject: /^re:/i.test(item.subject || '') ? item.subject : `Re: ${item.subject || ''}`,
        quotedHtml: item.body || `<p style="color:#888">${escapeHtml(item.bodyPreview || '(no content stored)')}</p>`,
        quotedMeta: `On ${fmtDate(item.at)}, ${fromAddr} wrote:`,
      };
    }
    // Reply box follows their MOST RECENT inbound message: a text -> SMS, an
    // email -> threaded Reply to that email (same as clicking its Reply
    // button). Always on opening a conversation; for a new inbound that
    // arrives while it's open, only if nothing has been typed yet.
    function autoPickReplyChannel(contactId) {
      const latest = state.threadItems
        .filter(i => i.direction === 'inbound' && (i.itemType === 'sms' || i.itemType === 'email'))
        .sort((a, b) => new Date(b.at) - new Date(a.at))[0];
      if (!latest) return;
      const key = latest.id || latest.at;
      if (key === state.lastAutoInboundKey) return;
      const firstLoad = state.lastAutoInboundKey == null;
      state.lastAutoInboundKey = key;
      // Opened from an explicit Email / SMS click (logs.html): keep that channel.
      if (firstLoad && state.lockChannelOnce) { state.lockChannelOnce = false; return; }
      if (hasDraft(contactId)) {
        // Reopened with an unsent draft: back to the tab it was typed in.
        const mode = firstLoad && state.composeModeByContact[contactId];
        if (mode) {
          const lastEmail = mode === 'reply' && state.threadItems
            .filter(i => i.direction === 'inbound' && i.itemType === 'email')
            .sort((a, b) => new Date(b.at) - new Date(a.at))[0];
          state.composeChannel = mode === 'sms' ? 'sms' : 'email';
          state.composeReplyTo = lastEmail ? replyToFor(lastEmail) : null;
          state.composeView = 'compose';
        }
        return;
      }
      if (latest.itemType === 'sms') { state.composeChannel = 'sms'; state.composeReplyTo = null; }
      else { state.composeChannel = 'email'; state.composeReplyTo = replyToFor(latest); }
      state.composeView = 'compose';
    }
    async function loadThread() {
      const contactId = state.contactId;
      if (!contactId) { state.threadItems = []; state.aiAssistAvailable = false; render(); return; }
      const contact = getContact();
      // Never sit on "Loading..." forever (Alexis, 2026-12-06: Stanley
      // Collins's thread hung for 25 min on her phone mid-call): every load
      // has a 25s timeout, retries twice, then shows "Tap to retry". Opening
      // the thread again (or another one) cancels the old load, so repeated
      // taps don't stack big downloads that block the call buttons' requests.
      if (loadCtrl) loadCtrl.abort();
      const ctrl = loadCtrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      const opt = { signal: ctrl.signal };
      let threadRes, matchRes, bookingsRes, threadData;
      // Ad/page clicks can take 20s+ (2026-12-23, right after a restart):
      // never hold the thread for them -- they're merged in when they land.
      const clicksLater = fetchClickItems(contactId);
      try {
        [threadRes, matchRes, bookingsRes] = await Promise.all([
          fetch('/api/inbox/contact/' + contactId + '?lite=1', opt),
          fetch('/api/ai-agents/matches?contactId=' + encodeURIComponent(contactId) + '&status=' + encodeURIComponent(contact?.status || '') + '&programType=' + encodeURIComponent(contact?.programType || ''), opt).catch(() => ({ ok: false })),
          fetch('/api/scheduling/admin/bookings?contactId=' + encodeURIComponent(contactId), opt).catch(() => ({ ok: false })),
        ]);
        if (!threadRes.ok) throw new Error('HTTP ' + threadRes.status);
        threadData = await threadRes.json();
      } catch (e) {
        clearTimeout(timer);
        if (loadCtrl !== ctrl || state.contactId !== contactId) return; // replaced by a newer load
        loadCtrl = null;
        if (loadAttempt < 2) { loadAttempt++; setTimeout(() => { if (state.contactId === contactId) loadThread(); }, 1500); return; }
        loadAttempt = 0;
        state.loadError = true;
        render();
        return;
      }
      clearTimeout(timer);
      if (loadCtrl === ctrl) loadCtrl = null;
      loadAttempt = 0;
      state.loadError = false;
      // Discard a stale response -- switchContact() may have moved this
      // instance on to a different conversation while this fetch was still
      // in flight (inbox: clicking a different row before the first one
      // finished loading).
      if (state.contactId !== contactId) return;
      state.threadItems = [...threadData.items];
      state.replyPause = threadData.replyPause || null;
      state.lowTicket = !!threadData.lowTicket;
      state.signet = threadData.signet || null;
      state.accessLinks = threadData.accessLinks || null;
      clicksLater.then(ci => {
        if (!ci.length || state.contactId !== contactId || state.threadItems.some(i => i.itemType === 'click')) return;
        state.threadItems = [...state.threadItems, ...ci];
        render();
      });
      state.aiAssistAvailable = matchRes.ok ? await matchRes.json().then(d => d.match).catch(() => false) : false;
      // The public booking calendar's own confirmed, still-upcoming booking
      // -- a separate system from the ad-hoc /api/meetings above (chatScheduleBtn),
      // which only ever knows about staff-created check-in calls, never a
      // student's actual booked call from the funnel. Soonest one first if
      // more than one somehow exists.
      const bookingsData = bookingsRes.ok ? await bookingsRes.json().catch(() => ({ bookings: [] })) : { bookings: [] };
      state.bookings = bookingsData.bookings || [];
      state.savedApplication = bookingsData.savedApplication || null;
      state.upcomingBooking = (bookingsData.bookings || [])
        .filter(b => b.status === 'confirmed' && new Date(b.startAt).getTime() > Date.now())
        .sort((a, b) => new Date(a.startAt) - new Date(b.startAt))[0] || null;
      if (state.contactId !== contactId) return;
      state.loading = false;
      autoPickReplyChannel(contactId);
      render();
      config.onThreadLoaded?.(state.threadItems);
      checkSignet(contactId);
      // A call summary is still coming: reload this thread in 30s so the
      // "Summary loading" note swaps for the summary without a page refresh.
      clearTimeout(summaryRecheckTimer);
      if (state.threadItems.some(i => i.itemType === 'call' && callSummaryPending(i))) {
        summaryRecheckTimer = setTimeout(() => { if (state.contactId === contactId) loadThread(); }, 30000);
      }
    }
    // Once per opened chat: agreements started, signed or voided inside SigNet
    // itself reach the header mark here. Swaps only the mark, not the thread.
    async function checkSignet(contactId) {
      if (!isFull || state.signetCheckedFor === contactId) return;
      state.signetCheckedFor = contactId;
      try {
        const r = await fetch('/api/signet/status?contactId=' + encodeURIComponent(contactId));
        if (!r.ok) return;
        const { mark } = await r.json();
        if (state.contactId !== contactId || JSON.stringify(mark || null) === JSON.stringify(state.signet)) return;
        state.signet = mark || null;
        const box = cq('.cph-status');
        box?.querySelector('.cph-signet')?.remove();
        if (box && mark) { const hist = box.querySelector('.sh-btn'); const html = signetMarkHtml(mark, 'cph-signet', 'button'); if (hist) hist.insertAdjacentHTML('afterend', html); else box.insertAdjacentHTML('afterbegin', html); }
        wireSignetMark();
      } catch { /* the mark stays as the thread had it */ }
    }
    function wireSignetMark() {
      const btn = cq('.cph-signet'), contactId = state.contactId;
      if (btn) btn.onclick = async (e) => {
        e.stopPropagation();
        try {
          if (!window.SignetPanel) await new Promise((ok, no) => { const sc = document.createElement('script'); sc.src = '/signet-panel.js?v=2'; sc.onload = ok; sc.onerror = no; document.head.appendChild(sc); });
          const r = await fetch('/api/signet/status?contactId=' + encodeURIComponent(contactId));
          const env = r.ok ? (await r.json()).envelope : null;
          if (!env?.docUrl) throw new Error('no agreement');
          window.SignetPanel.open(new URL(env.docUrl).pathname, { title: env.templateName || 'SigNet' });
        } catch { showToast('Could not open the SigNet agreement', true); }
      };
    }
    let summaryRecheckTimer = null;
    let loadCtrl = null, loadAttempt = 0;

    // inbox.html builds ONE panel instance and reuses it across every
    // conversation via switchContact -- config.contactId (which the state
    // init above reads the stored channel from) is never actually set for
    // that caller, only assigned later through here. Restoring the stored
    // channel on every switchContact call would fight the "stay on
    // whichever channel is already open" behavior the compose tabs
    // deliberately keep while working through several contacts in one
    // sitting -- so this only kicks in for the FIRST switchContact after a
    // real page load/refresh (still an unresponded contact if hasSwitchedOnce
    // is left false forever, i.e. contact-detail.html's single-contact case,
    // which already gets it from config.contactId at state-init time instead).
    let hasSwitchedOnce = false;
    function switchContact(contactId, opts) {
      opts = opts || {};
      state.contactId = contactId || null;
      state.threadItems = [];
      state.composeReplyTo = null;
      state.composeView = 'compose';
      state.aiAssistAvailable = false;
      state.upcomingBooking = null; // else the previous contact's booking shows in the instant render below
      state.bookings = [];
      state.savedApplication = null;
      state.openDrawer = null;
      state.lastAutoInboundKey = null; // auto-pick the reply channel again for this contact (autoPickReplyChannel)
      state.done = opts.done === undefined ? null : opts.done;
      state.replyPause = null;
      state.lowTicket = false;
      state.signet = null;
      state.signetCheckedFor = null;
      state.focusBooking = !!opts.focusBooking;
      state.bookingFlashed = false;
      state.accessLinks = null;
      state.highlightMid = opts.highlightMessageId || null;
      if (!hasSwitchedOnce) {
        hasSwitchedOnce = true;
        const stored = readStoredChannel(contactId);
        if (stored) state.composeChannel = stored;
      }
      // Draw the new contact's header + compose bar immediately, with a
      // "Loading..." thread, instead of leaving the previous contact's thread
      // (or the "Select a conversation" placeholder) on screen until
      // loadThread()'s four fetches finish -- on a phone that flash was the
      // first thing you saw after tapping a row or a push notification.
      state.loading = !!state.contactId;
      state.loadError = false;
      loadAttempt = 0;
      if (loadCtrl) { loadCtrl.abort(); loadCtrl = null; }
      if (state.contactId) render();
    }

    function handleRemoteUpdate(data) {
      if (!state.contactId || !data || data.contactId !== state.contactId) return;
      if (data.type === 'new_message') { loadThread(); return; }
      if (data.type === 'done') {
        state.done = data.done;
        // Cheap DOM patch, not a full render() -- deliberately, so an
        // in-progress compose draft in another tab/window isn't blown away
        // just because a teammate marked this same conversation done.
        const btn = cq('#chatMarkDoneBtn');
        if (btn) btn.textContent = markDoneLabel();
      }
      if (data.type === 'optOut') {
        // Same cheap-patch reasoning as 'done' above -- an opt-out set from
        // the sidebar's context menu (inbox.html's ctxEmailOptOutBtn/
        // ctxSmsOptOutBtn) while this same contact's thread happens to be
        // open shouldn't blow away an in-progress compose draft either.
        const c = getContact();
        if (c) c[data.field] = data.value;
        const pill = cq(`.chat-optout-pill[data-optout-field="${data.field}"]`);
        if (pill) {
          const label = data.field === 'emailOptOut' ? 'Email' : 'SMS';
          pill.classList.toggle('out', !!data.value);
          pill.textContent = `${label} ${data.value ? 'Opted' : 'Opt'} Out`;
          pill.title = `Click to ${data.value ? 'remove the' : 'set an'} opt-out`;
        }
      }
    }

    const instance = {
      loadThread,
      getThreadItems: () => state.threadItems,
      handleRemoteUpdate,
      switchContact,
      // Inbox message search on the conversation that's already open.
      highlightMessage(id) { state.highlightMid = id || null; render(); },
      // A booking notification tapped while this chat is already open.
      focusBooking() { state.focusBooking = true; state.bookingFlashed = false; render(); },
      render,
      // logs.html: open on Email or SMS (whichever was clicked) and keep it
      // through the first thread load instead of auto-following the latest inbound.
      setComposeChannel(ch) {
        if (ch !== 'email' && ch !== 'sms') return;
        state.composeChannel = ch; state.composeReplyTo = null; state.composeView = 'compose';
        state.lockChannelOnce = true;
      },
      get contactId() { return state.contactId; },
      get done() { return state.done; },
      // Exposed so _wireDelegatedPopoverHandler's page-level click listener
      // (registered once, dispatches via the instance registry -- see its
      // own comment) can actually reach these. Confirmed missing for the
      // pre-existing Task/Note/Schedule-meeting popovers too -- their
      // Cancel buttons and click-outside-to-close silently no-opped
      // (calling undefined()) before this; fixed here alongside adding the
      // new compose-schedule popover, which uses the identical pattern.
      _toggleTaskPanel, _submitNewTask,
      _toggleNotePanel, _submitNewNote,
      _toggleCallsPanel,
      _togglePurchasesPanel,
      _toggleSchedulePanel, _submitNewMeeting,
      _toggleComposeSchedulePanel, _submitScheduledSend,
      _toggleBookingPanel,
      _toggleComposeEmojiPanel, _toggleComposeGifPanel, _toggleMsgReactPanel, _closeComposeMk,
    };
    _instancesByRoot.set(container, instance);
    return instance;
  }

  window.ConversationPanel = { init, createdPillHtml, signetMarkHtml };

  // FlipSide / Send FlipSide outside the chat panel (Calendar event popup,
  // Logs Online Calls cards -- Lee, 2026-12-07). Same chooser, same room,
  // same Settings > FlipSide wording as the chat header pills.
  const fsToast = (m, err) => (window.showToast ? window.showToast(m, err) : alert(m));
  const fsRoom = async (cid) => {
    const r = await fetch('/api/zoome/room', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactId: cid }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Could not open a FlipSide room');
    return d;
  };
  async function fsOpen(anchor, contactId) {
    if (!contactId) return;
    if (zoomChoiceEl) { closeZoomChoice(); return; }
    const me = window.crmMe || {};
    const el = openZoomChoice(anchor, {
      title: 'Start a video call', crmLabel: 'FlipSide', crmSub: 'Opens your room, recorded to the sales call folder',
      zoomLabel: 'Zoom', zoomSub: 'Opens your Zoom room', zoomLink: me.zoomLink, zoomHref: me.zoomLink, crmHref: '#',
    });
    el.style.zIndex = '2500';
    const crmA = el.querySelector('.zc-crm');
    crmA.setAttribute('aria-disabled', 'true'); crmA.querySelector('span').textContent = 'Getting your room ready…';
    try {
      const d = await fsRoom(contactId);
      crmA.href = d.hostUrl; crmA.removeAttribute('aria-disabled');
      crmA.querySelector('span').textContent = 'Opens your room, recorded to the sales call folder';
    } catch (err) { crmA.querySelector('span').textContent = err.message; }
  }
  async function fsSendLink(btn, contactId, kind) {
    const me = window.crmMe || {};
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Sending…';
    try {
      const cr = await fetch('/api/contacts/' + encodeURIComponent(contactId));
      const cj = cr.ok ? await cr.json().catch(() => ({})) : {};
      const c = cj.contact || cj;
      let link = me.zoomLink;
      if (kind === 'crm') link = (await fsRoom(contactId)).url;
      if (!link) return;
      let fs = {};
      try { const r = await fetch('/api/flipside/settings'); if (r.ok) fs = (await r.json()).settings || {}; } catch {}
      const fill = (t) => String(t || '').replace(/\{me\}/g, (me.first || '').trim() || 'your coach').replace(/\{first\}/g, (c.first || c.firstName || '').trim()).replace(/\{link\}/g, link).replace(/Hey ,/g, 'Hey,');
      const pre = kind === 'crm' ? 'flipside' : 'zoom';
      const smsText = fill(fs[pre + 'Sms']) || `Here's the link for our meeting today: ${link}`;
      const emailBody = fill(fs[pre + 'EmailBody']) || smsText;
      const subject = fill(fs[pre + 'EmailSubject']) || 'Link for our meeting today';
      const jobs = [];
      if (c.phone && !c.smsOptOut) jobs.push(['text', { contactId, channel: 'sms', body: smsText }]);
      if (c.email && !c.emailOptOut) jobs.push(['email', { contactId, channel: 'email', subject, body: emailBody, ...(fs.footerTemplateId ? { footerTemplateId: fs.footerTemplateId } : {}) }]);
      if (!jobs.length) { fsToast('No phone or email to send to (or opted out)', true); return; }
      const sent = [], failed = [];
      await Promise.all(jobs.map(async ([l, payload]) => {
        try {
          const r = await fetch('/api/inbox/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
          const d = await r.json().catch(() => ({}));
          if (r.ok) sent.push(l); else failed.push(`${l} (${d.error === 'international_number_blocked' ? 'international number' : (d.error || 'failed')})`);
        } catch (err) { failed.push(`${l} (${err.message})`); }
      }));
      const what = kind === 'crm' ? 'FlipSide' : 'Zoom';
      fsToast(failed.length ? `${what} ${sent.length ? 'sent by ' + sent.join(' + ') + '; ' : ''}not sent: ${failed.join(', ')}` : `${what} link sent by ${sent.join(' + ')}`, !!failed.length);
    } catch (err) { fsToast(err.message, true); }
    finally { if (btn.isConnected) { btn.disabled = false; btn.textContent = label; } }
  }
  function fsSend(anchor, contactId) {
    if (!contactId || anchor.disabled) return;
    if (zoomChoiceEl) { closeZoomChoice(); return; }
    const me = window.crmMe || {};
    openZoomChoice(anchor, {
      title: 'Text + email the lead a link', crmLabel: 'FlipSide', crmSub: 'flipside.pacificrimathletics.com link (recorded)',
      zoomLabel: 'Zoom', zoomSub: 'Your Zoom link', zoomLink: me.zoomLink,
      onCrm: () => fsSendLink(anchor, contactId, 'crm'), onZoom: () => fsSendLink(anchor, contactId, 'zoom'),
    });
    zoomChoiceEl.style.zIndex = '2500';
  }
  window.FlipSideActions = { open: fsOpen, send: fsSend };
})();

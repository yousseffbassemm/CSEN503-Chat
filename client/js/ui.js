/**
 * ui.js — all DOM rendering for the mobile web client (no framework).
 *
 * Layer: Application (presentation). Grading item: "a responsive, functional, and clean user
 * interface displaying distinct chat logs for different users".
 *  - Chat list → conversation view (two panes side-by-side on wide screens, one at a time on phones)
 *  - Bubbles with time + status ticks (🕓 pending, ✓ stored, ✓✓ delivered, blue ✓✓ read, ⚠ failed)
 *  - Sender names/colours in groups, unread badges, presence dots, typing indicator
 *  - Connection banner (online / reconnecting / offline + queued count) and protocol badge
 * The UI never talks to the network; it calls `actions` (main.js) and re-renders on
 * `state` 'change' events. The message list is diffed by key, so new messages do not rebuild
 * the whole list (keeps scrolling smooth with hundreds of messages).
 */

const $ = (sel) => document.querySelector(sel);

/** Write innerHTML only when it changed (avoids needless DOM churn / lost taps). */
function setHtml(el, html) {
  if (el.__html !== html) {
    el.innerHTML = html;
    el.__html = html;
  }
}

/** Replace an element (by selector) only when its markup changed. */
function setOuter(sel, html) {
  const el = document.querySelector(sel);
  if (el && el.__outer !== html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const next = tpl.content.firstElementChild;
    next.__outer = html;
    el.replaceWith(next);
  }
}

/** Escape text for safe insertion into HTML (all user content goes through this). */
export function esc(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

/** Stable per-user colour (golden-angle hue spacing). */
export function userHue(userId) {
  return (userId * 137.508) % 360;
}

function initials(name) {
  return (
    (name || '?')
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 2)
      .toUpperCase() || '?'
  );
}

function avatarHtml(name, hue, extra = '') {
  return `<span class="avatar ${extra}" style="--hue:${hue}">${esc(initials(name))}</span>`;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(undefined, {
  weekday: 'long',
  day: 'numeric',
  month: 'short',
});

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return dayFmt.format(d);
}

function lastSeenText(u) {
  if (!u) return '';
  if (u.online) return 'online';
  if (!u.lastSeen) return 'offline';
  const mins = Math.round((Date.now() - u.lastSeen) / 60000);
  if (mins < 1) return 'last seen just now';
  if (mins < 60) return `last seen ${mins} min ago`;
  return `last seen ${timeFmt.format(new Date(u.lastSeen))}`;
}

const TICKS = { pending: '🕓', sent: '✓', delivered: '✓✓', read: '✓✓', failed: '⚠' };

/**
 * @param {object} deps
 * @param {import('./state.js').State} deps.state
 * @param {import('./connection.js').Connection} deps.conn
 * @param {object} deps.actions callbacks implemented in main.js
 */
export function createUI({ state, conn, actions }) {
  let openCid = null;
  let wasAtBottom = true;
  /** key → element for the open conversation's message list */
  let rendered = new Map();
  let renderedCid = null;
  let toastTimer = null;
  let typingSentAt = 0;
  let typingStopTimer = null;

  // ------------------------------------------------------------------ viewport (keyboard)

  // Keep the composer above the on-screen keyboard: size the app to the *visual* viewport.
  const vv = window.visualViewport;
  const fitViewport = () =>
    document.documentElement.style.setProperty('--vvh', `${vv ? vv.height : window.innerHeight}px`);
  vv?.addEventListener('resize', fitViewport);
  window.addEventListener('resize', fitViewport);
  fitViewport();

  // ------------------------------------------------------------------ theme

  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
  }
  applyTheme(actions.getSetting('theme', 'auto'));

  // ------------------------------------------------------------------ toast

  function toast(msg, ms = 2600) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), ms);
  }

  // ------------------------------------------------------------------ login view

  let loginMode = 'login';
  function showLogin(message = '') {
    $('#view-main').hidden = true;
    $('#view-login').hidden = false;
    $('#login-error').textContent = message;
    renderStatus();
  }

  $('#login-form').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (b) loginMode = b.dataset.mode;
  });
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const user = $('#login-user').value.trim();
    const pass = $('#login-pass').value;
    $('#login-error').textContent = '';
    const buttons = [...e.target.querySelectorAll('button[type=submit]')];
    buttons.forEach((b) => (b.disabled = true));
    try {
      await actions.login(user, pass, loginMode === 'register');
      $('#login-pass').value = '';
    } catch (err) {
      $('#login-error').textContent = err.message;
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  });
  $('#login-proto').addEventListener('click', (e) => {
    const b = e.target.closest('[data-proto]');
    if (b) actions.switchProtocol(b.dataset.proto);
  });

  // ------------------------------------------------------------------ main view

  function showMain() {
    $('#view-login').hidden = true;
    $('#view-main').hidden = false;
    render();
  }

  $('#btn-settings').addEventListener('click', () => openSheet('settings'));
  $('#fab-new').addEventListener('click', () => openSheet('new'));
  $('#btn-back').addEventListener('click', () => closeConversation());
  $('#btn-info').addEventListener('click', () => openSheet('info'));
  $('#chat-title-btn').addEventListener('click', () => openSheet('info'));
  $('#btn-lock').addEventListener('click', () => openSheet('info'));
  window.addEventListener('popstate', () => {
    if (openCid !== null) closeConversation(true);
  });

  $('#conv-list').addEventListener('click', (e) => {
    const li = e.target.closest('[data-cid]');
    if (li) openConversation(Number(li.dataset.cid));
  });

  // ------------------------------------------------------------------ status / banner

  function renderStatus() {
    const s = conn.status;
    const queued = actions.queuedCount();
    const label = {
      idle: 'idle',
      connecting: 'connecting…',
      open: 'authenticating…',
      ready: 'online',
      reconnecting: 'reconnecting…',
      offline: 'offline',
    }[s];
    const pill = $('#login-conn');
    pill.textContent = s === 'open' ? 'connected' : label;
    pill.dataset.state = s;
    for (const b of document.querySelectorAll('#login-proto [data-proto]'))
      b.classList.toggle('on', b.dataset.proto === conn.protocol);

    const badge = $('#proto-badge');
    badge.textContent = conn.label;
    badge.dataset.proto = conn.protocol;

    const syncing = actions.isSyncing();
    let bannerText = '';
    let bannerState = s;
    if (!(s === 'ready' && !syncing && queued === 0)) {
      const q = queued ? ` · ${queued} message${queued > 1 ? 's' : ''} queued` : '';
      if (s === 'ready') {
        bannerState = 'syncing';
        bannerText = syncing ? `Syncing…${q}` : `Sending${q}`;
      } else if (s === 'offline') {
        bannerText = `Offline — messages will be sent when you reconnect${q}`;
      } else {
        bannerText = `${label[0].toUpperCase()}${label.slice(1)}${q}`;
      }
    }
    // Same banner in the list pane and inside the open chat (phones show one pane at a time).
    for (const banner of [$('#conn-banner'), $('#chat-banner')]) {
      banner.hidden = !bannerText;
      banner.dataset.state = bannerState;
      banner.textContent = bannerText;
    }
    document.body.dataset.conn = s;
  }
  conn.addEventListener('status', () => renderStatus());

  // ------------------------------------------------------------------ conversation list

  function renderList() {
    const me = state.me;
    if (!me) return;
    $('#me-name').textContent =
      `${me.username} · ${conn.status === 'ready' ? 'online' : conn.status}`;
    setOuter('#me-avatar', avatarHtml(me.username, userHue(me.userId), 'sm" id="me-avatar'));
    const items = state.sortedConversations().map((c) => {
      const cid = c.conversationId;
      const last = state.lastMessage(cid);
      const pending = actions.pendingFor(cid);
      const unread = state.unread(cid);
      const peer = state.peerOf(c);
      const title = state.title(c);
      const hue = c.kind === 'group' ? (cid * 57) % 360 : userHue(peer?.userId ?? cid);
      let preview = 'No messages yet';
      let when = '';
      if (pending.length) {
        preview = `🕓 ${pending[pending.length - 1].text}`;
      } else if (last) {
        const { text } = actions.textOf(last);
        const who =
          last.kind === 'system'
            ? ''
            : last.senderId === me.userId
              ? 'You: '
              : c.kind === 'group'
                ? `${state.userName(last.senderId)}: `
                : '';
        preview = who + text;
        when = timeFmt.format(new Date(last.serverTs));
      }
      const typing = state.typingUsers(cid);
      if (typing.length) preview = `${typing.join(', ')} typing…`;
      return `<li class="conv ${cid === openCid ? 'active' : ''}" data-cid="${cid}">
        <div class="avatar-wrap">${avatarHtml(c.kind === 'group' ? `# ${title}` : title, hue)}${peer?.online ? '<span class="dot"></span>' : ''}</div>
        <div class="conv-main">
          <div class="conv-top"><span class="conv-title">${c.encrypted ? '🔒 ' : ''}${esc(title)}</span><span class="conv-time">${esc(when)}</span></div>
          <div class="conv-bottom"><span class="conv-preview ${typing.length ? 'typing-text' : ''}">${esc(preview)}</span>${unread ? `<span class="unread">${unread > 99 ? '99+' : unread}</span>` : ''}</div>
        </div></li>`;
    });
    setHtml(
      $('#conv-list'),
      items.join('') || '<li class="empty">No chats yet — tap ＋ to start one.</li>',
    );
    const totalUnread = state
      .sortedConversations()
      .reduce((a, c) => a + state.unread(c.conversationId), 0);
    document.title = totalUnread ? `(${totalUnread}) CSEN503 Chat` : 'CSEN503 Chat';
  }

  // ------------------------------------------------------------------ conversation view

  function openConversation(cid) {
    if (!state.convs.has(cid)) return;
    if (openCid === null) history.pushState({ chat: cid }, '');
    openCid = cid;
    actions.setOpenConversation(cid);
    document.body.classList.add('in-chat');
    rendered = new Map();
    renderedCid = null;
    $('#messages').innerHTML = '';
    wasAtBottom = true;
    render();
    actions.markRead(cid);
    if (window.matchMedia('(pointer: fine)').matches) $('#composer-input').focus();
  }

  function closeConversation(fromPopstate = false) {
    if (openCid === null) return;
    sendTyping(false);
    openCid = null;
    actions.setOpenConversation(null);
    document.body.classList.remove('in-chat');
    if (!fromPopstate && history.state?.chat) history.back();
    render();
  }

  function messageItems(cid) {
    const me = state.me.userId;
    const c = state.convs.get(cid);
    const out = [];
    const all = [
      ...state.log(cid),
      ...actions.pendingFor(cid).map((p) => ({ ...p, pending: true })),
    ];
    let lastDay = '';
    let prev = null;
    for (const m of all) {
      const ts = m.pending ? m.createdAt : m.serverTs;
      const day = dayLabel(ts);
      if (day !== lastDay) {
        out.push({ key: `day-${day}`, html: `<div class="day"><span>${esc(day)}</span></div>` });
        lastDay = day;
        prev = null;
      }
      if (m.kind === 'system') {
        out.push({
          key: `m${m.serverMsgId}`,
          html: `<div class="sys"><span>${esc(m.body ?? '')}</span></div>`,
        });
        prev = null;
        continue;
      }
      const mine = m.pending || m.senderId === me;
      const status = m.pending ? (m.failed ? 'failed' : 'pending') : mine ? state.statusOf(m) : '';
      const { text, locked } = m.pending ? { text: m.text } : actions.textOf(m);
      const encrypted = m.pending ? !!m.ciphertext : !!m.ciphertext;
      const cont =
        prev &&
        prev.senderId === m.senderId &&
        ts - prev.ts < 180000 &&
        !m.pending === !prev.pending;
      const showName = !mine && c?.kind === 'group' && !cont;
      const hue = userHue(m.senderId ?? me);
      const key = m.pending ? `p${m.clientMsgId}` : `m${m.serverMsgId}`;
      out.push({
        key,
        html: `<div class="msg ${mine ? 'mine' : 'theirs'} ${cont ? 'cont' : ''} ${m.pending ? 'pending' : ''} ${status}" data-key="${esc(key)}" ${m.pending ? `data-pending="${esc(m.clientMsgId)}"` : ''} style="--hue:${hue}">
          ${showName ? `<div class="sender">${esc(state.userName(m.senderId))}</div>` : ''}
          <div class="bubble ${locked ? 'locked' : ''}"><span class="text">${esc(text)}</span><span class="meta">${encrypted ? '<span class="lock" title="end-to-end encrypted">🔒</span>' : ''}${esc(timeFmt.format(new Date(ts)))}${mine ? ` <span class="tick ${status}" title="${status}">${TICKS[status]}</span>` : ''}</span></div>
          ${m.failed ? `<div class="failed-note">Not sent: ${esc(m.error ?? 'error')} · <button type="button" data-retry="${esc(m.clientMsgId)}">Retry</button> · <button type="button" data-discard="${esc(m.clientMsgId)}">Delete</button></div>` : ''}
        </div>`,
      });
      prev = { senderId: m.senderId ?? me, ts, pending: m.pending };
    }
    return out;
  }

  /** Keyed diff of the message list (only changed bubbles are replaced). */
  function renderMessages(cid) {
    const box = $('#messages');
    if (renderedCid !== cid) {
      box.innerHTML = '';
      rendered = new Map();
      renderedCid = cid;
    }
    // Anchor = first bubble visible at the top; after the update we shift scrollTop by however
    // much it moved, so prepending older history never makes the view jump.
    let anchor = null;
    let anchorTop = 0;
    if (!wasAtBottom) {
      for (const { el } of rendered.values()) {
        if (el.offsetTop + el.offsetHeight > box.scrollTop) {
          anchor = el;
          anchorTop = el.offsetTop;
          break;
        }
      }
    }
    const next = new Map();
    for (const it of messageItems(cid)) {
      let entry = rendered.get(it.key);
      if (!entry || entry.html !== it.html) {
        const tpl = document.createElement('template');
        tpl.innerHTML = it.html.trim();
        const el = tpl.content.firstElementChild;
        if (entry) {
          if (entry.el === anchor) anchor = el;
          entry.el.replaceWith(el);
        }
        entry = { html: it.html, el };
      }
      next.set(it.key, entry);
    }
    for (const [k, e] of rendered) if (!next.has(k)) e.el.remove();
    rendered = next;

    // "older history" hint row at the top
    let older = box.querySelector('.older');
    if (state.hasOlder.get(cid) !== false && state.log(cid).length > 0) {
      if (!older) {
        older = document.createElement('div');
        older.className = 'older';
      }
      older.textContent = actions.isLoadingOlder(cid)
        ? 'Loading older messages…'
        : 'Scroll up for older messages';
      if (box.firstElementChild !== older) box.prepend(older);
    } else if (older) older.remove();

    // Put elements in order (a no-op walk when nothing moved).
    let prevEl = older && older.isConnected ? older : null;
    for (const { el } of next.values()) {
      const want = prevEl ? prevEl.nextElementSibling : box.firstElementChild;
      if (want !== el) box.insertBefore(el, want);
      prevEl = el;
    }

    if (wasAtBottom) box.scrollTop = box.scrollHeight;
    else if (anchor?.isConnected) box.scrollTop += anchor.offsetTop - anchorTop;
  }

  const messagesBox = $('#messages');
  messagesBox.addEventListener('scroll', () => {
    wasAtBottom = messagesBox.scrollHeight - messagesBox.scrollTop - messagesBox.clientHeight < 80;
    if (openCid !== null && messagesBox.scrollTop < 120 && actions.loadOlder(openCid)) render();
    if (wasAtBottom && openCid !== null) actions.markRead(openCid);
  });
  messagesBox.addEventListener('click', (e) => {
    const r = e.target.closest('[data-retry]');
    if (r) actions.retry(r.dataset.retry);
    const d = e.target.closest('[data-discard]');
    if (d) actions.discard(d.dataset.discard);
  });

  function renderChat() {
    const c = state.convs.get(openCid);
    const show = !!c;
    $('#chat-empty').hidden = show;
    $('#chat-head').hidden = !show;
    $('#composer').hidden = !show;
    if (!show) {
      $('#messages').innerHTML = '';
      $('#enc-bar').hidden = true;
      $('#typing').textContent = '';
      renderedCid = null;
      return;
    }
    const peer = state.peerOf(c);
    const title = state.title(c);
    $('#chat-title').textContent = title;
    setOuter(
      '#chat-avatar',
      avatarHtml(
        c.kind === 'group' ? `# ${title}` : title,
        c.kind === 'group' ? (c.conversationId * 57) % 360 : userHue(peer?.userId ?? 0),
        'sm" id="chat-avatar',
      ),
    );
    const typing = state.typingUsers(c.conversationId);
    let sub;
    if (typing.length) sub = `${typing.join(', ')} typing…`;
    else if (c.kind === 'group') {
      const online = c.members.filter((m) => state.users.get(m.userId)?.online).length;
      sub = `${c.members.length} member${c.members.length === 1 ? '' : 's'} · ${online} online`;
    } else sub = lastSeenText(peer);
    $('#chat-sub').textContent = sub;
    $('#chat-sub').classList.toggle('typing-text', typing.length > 0);
    const hasKey = actions.hasKey(c.conversationId);
    $('#btn-lock').textContent = c.encrypted ? (hasKey ? '🔒' : '🔐') : '🔓';
    $('#btn-lock').title = c.encrypted
      ? hasKey
        ? 'Encrypted (key set)'
        : 'Encrypted — passphrase needed'
      : 'Not encrypted';
    $('#enc-bar').hidden = !(c.encrypted && !hasKey);
    $('#typing').textContent = typing.length
      ? `${typing.join(', ')} ${typing.length > 1 ? 'are' : 'is'} typing…`
      : '';
    renderMessages(c.conversationId);
  }

  $('#enc-bar').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pass = $('#enc-pass').value;
    if (!pass) return;
    $('#enc-pass').value = '';
    toast('Deriving key…');
    await actions.setPassphrase(openCid, pass);
  });

  // composer: Enter sends on devices with a keyboard; on phones the ➤ button sends.
  const input = $('#composer-input');
  const autosize = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  };
  input.addEventListener('input', () => {
    autosize();
    if (input.value.trim()) sendTyping(true);
    clearTimeout(typingStopTimer);
    typingStopTimer = setTimeout(() => sendTyping(false), 4000);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer: fine)').matches) {
      e.preventDefault();
      $('#composer').requestSubmit();
    }
  });
  $('#composer').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value;
    if (!text.trim() || openCid === null) return;
    // Clear synchronously: anything typed while the outbox write is in flight belongs to the
    // NEXT message and must not be wiped when this one completes.
    input.value = '';
    autosize();
    sendTyping(false);
    wasAtBottom = true;
    const ok = await actions.send(openCid, text);
    if (ok === false && !input.value) {
      input.value = text; // not queued (e.g. passphrase missing) → give the text back
      autosize();
    }
    render();
    input.focus();
  });

  function sendTyping(on) {
    if (openCid === null) return;
    const now = Date.now();
    if (on && now - typingSentAt < 3000) return; // throttle: at most one TYPING every 3 s
    if (!on && typingSentAt === 0) return;
    typingSentAt = on ? now : 0;
    actions.typing(openCid, on);
  }

  // ------------------------------------------------------------------ sheets

  let openSheetName = null;
  function openSheet(name) {
    closeSheet();
    openSheetName = name;
    $('#backdrop').hidden = false;
    $(`#sheet-${name}`).hidden = false;
    renderSheet();
  }
  function closeSheet() {
    if (!openSheetName) return;
    $(`#sheet-${openSheetName}`).hidden = true;
    $('#backdrop').hidden = true;
    openSheetName = null;
  }
  $('#backdrop').addEventListener('click', closeSheet);
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) closeSheet();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheet();
  });

  function renderSheet() {
    if (openSheetName === 'new') renderNewChat();
    if (openSheetName === 'info') renderInfo();
    if (openSheetName === 'settings') renderSettings();
    if (openSheetName === 'diag') actions.renderDiagnostics($('#diag-body'));
  }

  // --- new chat
  let newTab = 'direct';
  $('#new-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    newTab = b.dataset.tab;
    renderNewChat();
  });
  function userRows(withCheckbox) {
    const me = state.me?.userId;
    const users = [...state.users.values()]
      .filter((u) => u.userId !== me)
      .sort(
        (a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || a.username.localeCompare(b.username),
      );
    return (
      users
        .map(
          (u) => `<li><label class="pick" data-uid="${u.userId}">
            ${withCheckbox ? `<input type="checkbox" value="${u.userId}" />` : ''}
            <span class="avatar-wrap">${avatarHtml(u.username, userHue(u.userId), 'sm')}${u.online ? '<span class="dot"></span>' : ''}</span>
            <span class="grow"><b>${esc(u.username)}</b><br /><span class="muted small">${esc(lastSeenText(u))}</span></span></label></li>`,
        )
        .join('') || '<li class="muted">No other users yet. Ask your teammates to register.</li>'
    );
  }
  function renderNewChat() {
    for (const b of document.querySelectorAll('#new-tabs [data-tab]'))
      b.classList.toggle('on', b.dataset.tab === newTab);
    $('#new-direct').hidden = newTab !== 'direct';
    $('#new-group').hidden = newTab !== 'group';
    if (newTab === 'direct') $('#new-users').innerHTML = userRows(false);
    else $('#group-users').innerHTML = userRows(true);
  }
  $('#new-users').addEventListener('click', (e) => {
    const p = e.target.closest('[data-uid]');
    if (!p) return;
    actions.openDirect(Number(p.dataset.uid));
    closeSheet();
  });
  $('#new-group').addEventListener('submit', (e) => {
    e.preventDefault();
    const ids = [...document.querySelectorAll('#group-users input:checked')].map((i) =>
      Number(i.value),
    );
    actions.createGroup($('#group-name').value.trim(), ids);
    $('#group-name').value = '';
    closeSheet();
  });

  // --- conversation info (members, presence, receipts, group admin, encryption)
  function renderInfo() {
    const c = state.convs.get(openCid);
    if (!c) return closeSheet();
    const me = state.me.userId;
    const isGroup = c.kind === 'group';
    const owner = c.ownerId === me;
    $('#info-title').textContent = state.title(c);
    const members = c.members
      .map((m) => {
        const u = state.users.get(m.userId) ?? { username: `user ${m.userId}` };
        return `<li class="pick">
          <span class="avatar-wrap">${avatarHtml(u.username, userHue(m.userId), 'sm')}${u.online ? '<span class="dot"></span>' : ''}</span>
          <span class="grow"><b>${esc(u.username)}</b>${m.userId === me ? ' (you)' : ''}${c.ownerId === m.userId ? ' <span class="badge">owner</span>' : ''}<br />
          <span class="muted small">${esc(lastSeenText(u))} · received ≤ #${m.deliveredSeq} · read ≤ #${m.readSeq}</span></span>
          ${isGroup && owner && m.userId !== me ? `<button class="btn small danger" data-remove="${m.userId}">Remove</button>` : ''}
        </li>`;
      })
      .join('');
    const nonMembers = [...state.users.values()].filter(
      (u) => !c.members.some((m) => m.userId === u.userId),
    );
    const hasKey = actions.hasKey(c.conversationId);
    $('#info-body').innerHTML = `
      ${isGroup ? `<form id="rename-form" class="row"><input id="rename-input" maxlength="64" value="${esc(c.name ?? '')}" /><button class="btn">Rename</button></form>` : ''}
      <h3>${isGroup ? `Members (${c.members.length})` : 'Participants'}</h3>
      <ul class="pick-list">${members}</ul>
      ${isGroup && nonMembers.length ? `<form id="add-form" class="row"><select id="add-select">${nonMembers.map((u) => `<option value="${u.userId}">${esc(u.username)}</option>`).join('')}</select><button class="btn">Add member</button></form>` : ''}
      <h3>End-to-end encryption</h3>
      <label class="switch-row"><input type="checkbox" id="enc-toggle" ${c.encrypted ? 'checked' : ''} /> <span>Encrypt new messages in this chat (all members)</span></label>
      <p class="muted small">Messages are encrypted on this phone with XSalsa20-Poly1305. The key comes from a passphrase you share in person; the server only stores ciphertext.</p>
      <form id="key-form" class="row"><input id="key-pass" type="password" autocomplete="off" placeholder="${hasKey ? 'change passphrase' : 'shared passphrase'}" /><button class="btn">${hasKey ? 'Change' : 'Set key'}</button></form>
      ${hasKey ? `<p class="small">Key ID <code>${esc(actions.keyId(c.conversationId))}</code> — compare with the others; same ID = same key. <button type="button" class="linkish" id="key-forget">Forget key</button></p>` : ''}
      <p class="muted small">Conversation #${c.conversationId} · ${c.kind} · last seq ${c.lastSeq}</p>
      ${isGroup ? '<button id="leave-btn" class="btn danger block">Leave group</button>' : ''}`;
    $('#rename-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      actions.renameGroup(c.conversationId, $('#rename-input').value.trim());
    });
    $('#add-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      actions.addMember(c.conversationId, Number($('#add-select').value));
    });
    $('#info-body')
      .querySelectorAll('[data-remove]')
      .forEach((b) =>
        b.addEventListener('click', () =>
          actions.removeMember(c.conversationId, Number(b.dataset.remove)),
        ),
      );
    $('#enc-toggle').addEventListener('change', (e) =>
      actions.setEncrypted(c.conversationId, e.target.checked),
    );
    $('#key-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const p = $('#key-pass').value;
      if (!p) return;
      toast('Deriving key…');
      await actions.setPassphrase(c.conversationId, p);
      renderInfo();
    });
    $('#key-forget')?.addEventListener('click', () => {
      actions.forgetKey(c.conversationId);
      renderInfo();
    });
    $('#leave-btn')?.addEventListener('click', () => {
      actions.leaveGroup(c.conversationId);
      closeSheet();
      closeConversation();
    });
  }

  // --- settings
  function renderSettings() {
    const st = conn.stats;
    const theme = actions.getSetting('theme', 'auto');
    $('#settings-body').innerHTML = `
      <h3>Application-layer protocol</h3>
      <div class="seg block" id="set-proto">
        <button type="button" data-proto="json" class="${conn.protocol === 'json' ? 'on' : ''}">JSON-WS<small>text frames, self-describing</small></button>
        <button type="button" data-proto="lmp" class="${conn.protocol === 'lmp' ? 'on' : ''}">LMP<small>binary, TLV + CRC-32</small></button>
      </div>
      <p class="muted small">Switching reconnects with the other WebSocket subprotocol; queued messages are re-sent and missed ones are synced — nothing is lost.</p>
      <h3>Connection</h3>
      <table class="kv">
        <tr><td>Status</td><td>${esc(conn.status)}</td></tr>
        <tr><td>Server</td><td>${esc(location.host)}</td></tr>
        <tr><td>RTT</td><td>${conn.rttMs == null ? '–' : `${conn.rttMs.toFixed(1)} ms`}</td></tr>
        <tr><td>Clock offset</td><td>${conn.offsetMs} ms</td></tr>
        <tr><td>Frames in / out</td><td>${st.framesIn} / ${st.framesOut}</td></tr>
        <tr><td>Bytes in / out</td><td>${st.bytesIn.toLocaleString()} / ${st.bytesOut.toLocaleString()}</td></tr>
        <tr><td>Reconnects</td><td>${st.reconnects}</td></tr>
        <tr><td>Queued (outbox)</td><td>${actions.queuedCount()}</td></tr>
        <tr><td>Sync</td><td>${esc(actions.syncStats())}</td></tr>
        <tr><td>Device</td><td><code>${esc(actions.deviceId())}</code></td></tr>
      </table>
      <button id="btn-diag" class="btn block">Network diagnostics (near / far test)</button>
      <h3>Theme</h3>
      <div class="seg block" id="set-theme">
        ${['auto', 'light', 'dark'].map((t) => `<button type="button" data-theme="${t}" class="${theme === t ? 'on' : ''}">${t}</button>`).join('')}
      </div>
      <h3>Account</h3>
      <p>Signed in as <b>${esc(state.me?.username ?? '')}</b></p>
      <button id="btn-logout" class="btn danger block">Log out</button>
      <p class="muted small center">CSEN 503 · <a href="/dashboard/" target="_blank">server dashboard</a></p>`;
    $('#set-proto').addEventListener('click', (e) => {
      const b = e.target.closest('[data-proto]');
      if (b) {
        actions.switchProtocol(b.dataset.proto);
        setTimeout(renderSettings, 50);
      }
    });
    $('#set-theme').addEventListener('click', (e) => {
      const b = e.target.closest('[data-theme]');
      if (!b) return;
      actions.setSetting('theme', b.dataset.theme);
      applyTheme(b.dataset.theme);
      renderSettings();
    });
    $('#btn-diag').addEventListener('click', () => openSheet('diag'));
    $('#btn-logout').addEventListener('click', () => {
      closeSheet();
      actions.logout();
    });
  }

  // ------------------------------------------------------------------ render loop

  function render() {
    renderStatus();
    if ($('#view-main').hidden) return;
    renderList();
    renderChat();
    if (openSheetName === 'info' || openSheetName === 'settings') {
      // re-render info only when no input is being edited
      if (!document.activeElement?.closest('.sheet input, .sheet select')) renderSheet();
    }
  }
  state.addEventListener('change', render);
  conn.addEventListener('rtt', () => {
    if (openSheetName === 'settings') renderSettings();
  });

  return {
    showLogin,
    showMain,
    render,
    toast,
    openConversation,
    closeConversation,
    get openCid() {
      return openCid;
    },
    get isAtBottom() {
      return wasAtBottom;
    },
  };
}

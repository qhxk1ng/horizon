const CAR_NAMES = {
  gt: 'Ferrari 458 Italia',
  shelby: 'Ford Mustang Shelby GT500',
  gt3: 'Porsche 911 GT3',
  fastback: '1967 Mustang Fastback',
  f1: 'McLaren MCL60',
  sf23: 'Ferrari SF23',
  rb19: 'Red Bull RB19',
};

const state = {
  tab: 'overview',
  auth: { googleEnabled: false, googleClientId: null },
  overview: null,
  users: { q: '', filter: 'all', offset: 0, limit: 50, total: 0, rows: [] },
  chat: { q: '', authType: 'all', worldId: '', offset: 0, limit: 100, total: 0, rows: [] },
  pollTimer: null,
};

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeColor(c) {
  return /^#[0-9a-fA-F]{6}$/.test(String(c || '')) ? c : '#ff2d87';
}

function fmtTime(v) {
  if (!v) return '—';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtAgo(v) {
  if (!v) return '—';
  const ms = Date.now() - new Date(v).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function authBadge(type) {
  const t = type === 'google' ? 'google' : type === 'admin' ? 'admin' : 'guest';
  return `<span class="badge ${t}">${esc(t)}</span>`;
}

async function api(url, opts = {}) {
  const res = await fetch(url, { credentials: 'same-origin', ...opts });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) {
    showLogin(data.error || 'Admin access requires authorized Google sign-in.');
    throw new Error('Unauthorized');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function showLogin(errMsg = '') {
  stopPolling();
  $('dashboard-view').classList.add('hidden');
  $('login-view').classList.remove('hidden');
  const errEl = $('login-error');
  if (errMsg) {
    errEl.textContent = errMsg;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }
}

function showDashboard(admin = null) {
  $('login-view').classList.add('hidden');
  $('dashboard-view').classList.remove('hidden');
  const idEl = $('admin-identity');
  if (admin?.email) {
    idEl.textContent = `${admin.name || 'admin'} (${admin.email})`;
    idEl.classList.remove('hidden');
  }
  refreshAll();
  startPolling();
}

function startPolling() {
  stopPolling();
  if (!$('auto-refresh').checked) return;
  state.pollTimer = setInterval(() => {
    refreshActiveTab();
  }, 5000);
}

function stopPolling() {
  clearInterval(state.pollTimer);
  state.pollTimer = null;
}

function switchTab(tab) {
  state.tab = tab;
  for (const btn of document.querySelectorAll('#nav-tabs .tab')) {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  }
  for (const view of document.querySelectorAll('.panel-view')) {
    view.classList.toggle('hidden', view.id !== `tab-${tab}`);
  }
  refreshActiveTab();
}

function displayName(u) {
  return u?.name ? esc(u.name) : '<span class="muted">(pending username)</span>';
}

function showToast(msg, isErr = false) {
  const el = $('admin-toast');
  el.textContent = msg;
  el.classList.toggle('err', isErr);
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

function askConfirm(title, text, okLabel = 'Delete') {
  return new Promise((resolve) => {
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = text;
    const okBtn = $('confirm-ok');
    const cancelBtn = $('confirm-cancel');
    okBtn.textContent = okLabel;
    const modal = $('confirm-modal');
    modal.classList.remove('hidden');
    const finish = (val) => {
      modal.classList.add('hidden');
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      modal.onclick = null;
      resolve(val);
    };
    okBtn.onclick = () => finish(true);
    cancelBtn.onclick = () => finish(false);
    modal.onclick = (e) => {
      if (e.target === modal) finish(false);
    };
  });
}

function wireDeleteButtons(container) {
  for (const btn of container.querySelectorAll('[data-del-user]')) {
    btn.onclick = async () => {
      const id = btn.dataset.delUser;
      const name = btn.dataset.delName || 'this user';
      const yes = await askConfirm('Delete User', `Permanently delete "${name}" and all their sessions & saved progress?`, 'Delete User');
      if (!yes) return;
      btn.disabled = true;
      try {
        await api(`/api/admin/players/${encodeURIComponent(id)}`, { method: 'DELETE' });
        $('user-modal').classList.add('hidden');
        showToast(`Deleted user "${name}"`);
        await refreshAll();
      } catch (err) {
        btn.disabled = false;
        showToast(err.message || 'Failed to delete user', true);
      }
    };
  }
}

function renderOnlineTable(users, compact = false) {
  if (!users.length) return '<p class="muted">No drivers currently connected.</p>';
  const rows = (compact ? users.slice(0, 10) : users)
    .map(
      (u) => `<tr>
        <td><b>${displayName(u)}</b></td>
        <td>${authBadge(u.authType)}</td>
        <td>World ${esc(u.worldId)}</td>
        <td><span class="swatch" style="background:${safeColor(u.paint)}"></span>${esc(CAR_NAMES[u.car] || u.car)}</td>
        ${compact ? '' : `<td class="mono">${esc(u.podId)}</td>`}
        <td title="${esc(fmtTime(u.connectedAt))}">${esc(fmtAgo(u.connectedAt))}</td>
        <td>${u.playerId ? `<button class="btn small danger" data-del-user="${esc(u.playerId)}" data-del-name="${esc(u.name || 'Driver')}" type="button">Delete</button>` : '<span class="muted">—</span>'}</td>
      </tr>`
    )
    .join('');
  return `<table>
    <thead><tr><th>Driver</th><th>Account</th><th>World</th><th>Car</th>${compact ? '' : '<th>Pod</th>'}<th>Connected</th><th>Action</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function renderNewUsersTable(users) {
  if (!users.length) return '<p class="muted">No players recorded yet.</p>';
  const rows = users
    .slice(0, 10)
    .map(
      (u) => `<tr>
        <td><b>${displayName(u)}</b>${u.email ? `<br><span class="muted mono">${esc(u.email)}</span>` : ''}</td>
        <td>${authBadge(u.authType)}</td>
        <td>Lv ${esc(u.level)}</td>
        <td>${Number(u.credits).toLocaleString()} CR</td>
        <td title="${esc(fmtTime(u.createdAt))}">${esc(fmtAgo(u.createdAt))}</td>
        <td><button class="btn small danger" data-del-user="${esc(u.id)}" data-del-name="${esc(u.name || u.email || u.id)}" type="button">Delete</button></td>
      </tr>`
    )
    .join('');
  return `<table>
    <thead><tr><th>Driver</th><th>Auth</th><th>Level</th><th>Credits</th><th>Joined</th><th>Action</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function renderOverviewChat(messages) {
  if (!messages.length) return '<p class="muted">No chat messages yet.</p>';
  const rows = messages
    .slice(0, 12)
    .map(
      (m) => `<tr>
        <td class="muted">${esc(fmtTime(m.ts))}</td>
        <td>${authBadge(m.authType)}</td>
        <td><b>${esc(m.name)}</b></td>
        <td>${m.world ? `World ${esc(m.world)}` : 'Global'}</td>
        <td class="msg-cell">${esc(m.m)}</td>
      </tr>`
    )
    .join('');
  return `<table>
    <thead><tr><th>Time</th><th>Type</th><th>Sender</th><th>Origin</th><th>Message</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function renderUsersTable(rows) {
  if (!rows.length) return '<p class="muted">No matching players found.</p>';
  return `<table>
    <thead><tr><th>Driver</th><th>Account</th><th>Level / XP</th><th>Credits</th><th>Races</th><th>Cars</th><th>Joined</th><th>Last Seen</th><th>Actions</th></tr></thead>
    <tbody>${rows
      .map(
        (u) => `<tr>
          <td><b>${displayName(u)}</b>${u.email ? `<br><span class="muted mono">${esc(u.email)}</span>` : ''}</td>
          <td>${authBadge(u.authType)}</td>
          <td>Lv ${esc(u.level)} · ${Number(u.xp).toLocaleString()} XP</td>
          <td>${Number(u.credits).toLocaleString()} CR</td>
          <td>${esc(u.racesWon)}/${esc(u.racesDone)}</td>
          <td>${esc(u.carsCount)}</td>
          <td title="${esc(fmtTime(u.createdAt))}">${esc(fmtTime(u.createdAt))}</td>
          <td title="${esc(fmtTime(u.lastSeenAt))}">${esc(fmtAgo(u.lastSeenAt))}</td>
          <td>
            <button class="btn small" data-inspect="${esc(u.id)}" type="button">Inspect</button>
            <button class="btn small danger" data-del-user="${esc(u.id)}" data-del-name="${esc(u.name)}" type="button">Delete</button>
          </td>
        </tr>`
      )
      .join('')}</tbody>
  </table>`;
}

function renderChatTable(rows) {
  if (!rows.length) return '<p class="muted">No chat messages match these filters.</p>';
  return `<table>
    <thead><tr><th>ID</th><th>Time</th><th>Type</th><th>Sender</th><th>Origin</th><th>Message</th><th>Moderation</th></tr></thead>
    <tbody>${rows
      .map(
        (m) => `<tr>
          <td class="mono muted">#${esc(m.id)}</td>
          <td>${esc(fmtTime(m.ts))}</td>
          <td>${authBadge(m.authType)}</td>
          <td><b>${esc(m.name)}</b></td>
          <td>${m.world ? `World ${esc(m.world)}` : 'Global'}</td>
          <td class="msg-cell">${esc(m.m)}</td>
          <td><button class="btn small danger" data-del-chat="${esc(m.id)}" type="button">Delete</button></td>
        </tr>`
      )
      .join('')}</tbody>
  </table>`;
}

function renderPager(el, total, offset, limit, onPage) {
  const from = total === 0 ? 0 : offset + 1;
  const to = Math.min(total, offset + limit);
  el.innerHTML = `
    <span>Showing ${from}–${to} of ${total}</span>
    <div class="pager-btns">
      <button class="btn small" data-dir="prev" ${offset <= 0 ? 'disabled' : ''} type="button">Prev</button>
      <button class="btn small" data-dir="next" ${offset + limit >= total ? 'disabled' : ''} type="button">Next</button>
    </div>`;
  el.querySelector('[data-dir="prev"]').onclick = () => onPage(Math.max(0, offset - limit));
  el.querySelector('[data-dir="next"]').onclick = () => onPage(offset + limit);
}

function downloadCsv(filename, headers, rows) {
  const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
  const lines = [headers.map(escapeCsv).join(','), ...rows.map((r) => r.map(escapeCsv).join(','))];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function loadOverview() {
  const [ov, latestChat] = await Promise.all([
    api('/api/admin/overview'),
    api('/api/admin/chat?limit=12&offset=0'),
  ]);
  state.overview = ov;
  $('stat-online').textContent = String(ov.onlineCount);
  $('stat-online-sub').textContent = ov.onlineCount === 1 ? '1 active driver' : `${ov.onlineCount} active drivers`;
  $('stat-new-24h').textContent = String(ov.newUsers24h);
  $('stat-new-7d').textContent = `${ov.newUsers7d} in last 7 days`;
  $('stat-total-users').textContent = String(ov.totalPlayers);
  $('stat-auth-split').textContent = `${ov.googlePlayers} Google · ${ov.guestPlayers} Guest`;
  $('stat-total-chat').textContent = String(ov.totalMessages);
  $('stat-chat-24h').textContent = `${ov.messages24h} in last 24h`;

  $('pill-online').textContent = String(ov.onlineCount);
  $('pill-users').textContent = String(ov.totalPlayers);
  $('pill-chat').textContent = String(ov.totalMessages);

  $('overview-online').innerHTML = renderOnlineTable(ov.onlineUsers, true);
  $('overview-new').innerHTML = renderNewUsersTable(ov.newUsers);
  $('overview-chat').innerHTML = renderOverviewChat(latestChat.messages || []);
  $('online-table').innerHTML = renderOnlineTable(ov.onlineUsers, false);
  $('online-updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
  wireDeleteButtons($('overview-online'));
  wireDeleteButtons($('overview-new'));
  wireDeleteButtons($('online-table'));
}

async function loadUsers() {
  const params = new URLSearchParams({
    q: state.users.q,
    filter: state.users.filter,
    limit: String(state.users.limit),
    offset: String(state.users.offset),
  });
  const data = await api(`/api/admin/players?${params.toString()}`);
  state.users.total = data.total;
  state.users.rows = data.players;
  const wrap = $('users-table');
  wrap.innerHTML = renderUsersTable(data.players);
  renderPager($('users-pager'), data.total, state.users.offset, state.users.limit, (nextOff) => {
    state.users.offset = nextOff;
    loadUsers();
  });

  for (const btn of wrap.querySelectorAll('[data-inspect]')) {
    btn.onclick = () => {
      const u = data.players.find((p) => p.id === btn.dataset.inspect);
      if (u) openUserModal(u);
    };
  }
  wireDeleteButtons(wrap);
}

async function loadChat() {
  const params = new URLSearchParams({
    q: state.chat.q,
    authType: state.chat.authType,
    limit: String(state.chat.limit),
    offset: String(state.chat.offset),
  });
  if (state.chat.worldId !== '') params.set('worldId', state.chat.worldId);
  const data = await api(`/api/admin/chat?${params.toString()}`);
  state.chat.total = data.total;
  state.chat.rows = data.messages;
  const wrap = $('chat-table');
  wrap.innerHTML = renderChatTable(data.messages);
  renderPager($('chat-pager'), data.total, state.chat.offset, state.chat.limit, (nextOff) => {
    state.chat.offset = nextOff;
    loadChat();
  });
  for (const btn of wrap.querySelectorAll('[data-del-chat]')) {
    btn.onclick = async () => {
      await api(`/api/admin/chat/${encodeURIComponent(btn.dataset.delChat)}`, { method: 'DELETE' });
      refreshAll();
    };
  }
}

function openUserModal(u) {
  $('modal-title').textContent = `${u.name || '(pending username)'} (${u.authType.toUpperCase()})`;
  const garageHtml = u.garage.length
    ? u.garage.map((g) => `<div class="garage-chip"><span class="swatch" style="background:${safeColor(g.color)}"></span>${esc(CAR_NAMES[g.id] || g.id)}</div>`).join('')
    : '<span class="muted">Default garage</span>';
  $('modal-body').innerHTML = `
    <div class="kv-grid">
      <div class="kv"><span>Player ID</span><b class="mono">${esc(u.id)}</b></div>
      <div class="kv"><span>Email</span><b>${esc(u.email || '—')}</b></div>
      <div class="kv"><span>Level / XP</span><b>Lv ${esc(u.level)} · ${Number(u.xp).toLocaleString()} XP</b></div>
      <div class="kv"><span>Credits</span><b>${Number(u.credits).toLocaleString()} CR</b></div>
      <div class="kv"><span>Races Won / Done</span><b>${esc(u.racesWon)} / ${esc(u.racesDone)}</b></div>
      <div class="kv"><span>Top Speed / Distance</span><b>${esc(u.topSpeed)} km/h · ${esc(u.distance)} m</b></div>
      <div class="kv"><span>Joined</span><b>${esc(fmtTime(u.createdAt))}</b></div>
      <div class="kv"><span>Last Seen</span><b>${esc(fmtTime(u.lastSeenAt))}</b></div>
    </div>
    <div class="stat-label" style="margin-bottom:8px;">Garage (${u.garage.length} cars)</div>
    <div class="garage-list">${garageHtml}</div>
  `;
  const foot = $('modal-foot');
  foot.innerHTML = `<button class="btn small danger" data-del-user="${esc(u.id)}" data-del-name="${esc(u.name || u.email || u.id)}" type="button">Delete User</button>`;
  wireDeleteButtons(foot);
  $('user-modal').classList.remove('hidden');
}

async function refreshActiveTab() {
  try {
    await loadOverview();
    if (state.tab === 'users') await loadUsers();
    else if (state.tab === 'chat') await loadChat();
  } catch (err) {
    if (err.message !== 'Unauthorized') console.error(err);
  }
}

async function refreshAll() {
  try {
    await Promise.all([loadOverview(), loadUsers(), loadChat()]);
  } catch (err) {
    if (err.message !== 'Unauthorized') console.error(err);
  }
}

// Event wiring
function setLoginBusy(busy) {
  const btn = $('google-login-btn');
  btn.disabled = busy;
  const span = btn.querySelector('span');
  if (span) span.textContent = busy ? 'SIGNING IN WITH GOOGLE…' : 'SIGN IN WITH GOOGLE';
}

function setLoginError(msg = '') {
  const errEl = $('login-error');
  if (msg) {
    errEl.textContent = msg;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }
}

async function submitAdminGoogleCode(code) {
  const res = await fetch('/api/admin/google', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

$('google-login-btn').addEventListener('click', () => {
  if (!state.auth.googleEnabled) {
    setLoginError('Google sign-in is not configured on this server.');
    return;
  }
  setLoginError('');
  setLoginBusy(true);
  const gis = window.google?.accounts?.oauth2;
  if (gis && state.auth.googleClientId) {
    try {
      const client = gis.initCodeClient({
        client_id: state.auth.googleClientId,
        scope: 'openid email profile',
        ux_mode: 'popup',
        callback: async (resp) => {
          if (!resp?.code) {
            setLoginBusy(false);
            setLoginError('Google sign-in was cancelled.');
            return;
          }
          try {
            const result = await submitAdminGoogleCode(resp.code);
            setLoginBusy(false);
            showDashboard(result.admin);
          } catch (err) {
            setLoginBusy(false);
            setLoginError(err.message || 'Google sign-in failed.');
          }
        },
        error_callback: (err) => {
          if (err?.type === 'popup_failed_to_open') {
            location.href = '/api/auth/google?next=/admin/';
            return;
          }
          setLoginBusy(false);
          setLoginError('Google sign-in cancelled.');
        },
      });
      client.requestCode();
      return;
    } catch {
      // fall back to full redirect OAuth below
    }
  }
  location.href = '/api/auth/google?next=/admin/';
});

$('logout-btn').addEventListener('click', async () => {
  await fetch('/api/admin/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  showLogin();
});

$('refresh-btn').addEventListener('click', () => refreshAll());
$('auto-refresh').addEventListener('change', () => startPolling());

for (const btn of document.querySelectorAll('#nav-tabs .tab')) {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
}
for (const btn of document.querySelectorAll('[data-jump]')) {
  btn.addEventListener('click', () => switchTab(btn.dataset.jump));
}

let usersDebounce = null;
$('users-search').addEventListener('input', (e) => {
  state.users.q = e.target.value;
  state.users.offset = 0;
  clearTimeout(usersDebounce);
  usersDebounce = setTimeout(loadUsers, 250);
});
$('users-filter').addEventListener('change', (e) => {
  state.users.filter = e.target.value;
  state.users.offset = 0;
  loadUsers();
});
$('users-export').addEventListener('click', () => {
  downloadCsv(
    'horizon-users.csv',
    ['ID', 'Name', 'Auth', 'Email', 'Level', 'XP', 'Credits', 'Cars', 'RacesWon', 'RacesDone', 'CreatedAt', 'LastSeenAt'],
    state.users.rows.map((u) => [u.id, u.name, u.authType, u.email || '', u.level, u.xp, u.credits, u.carsCount, u.racesWon, u.racesDone, u.createdAt, u.lastSeenAt])
  );
});

let chatDebounce = null;
$('chat-search').addEventListener('input', (e) => {
  state.chat.q = e.target.value;
  state.chat.offset = 0;
  clearTimeout(chatDebounce);
  chatDebounce = setTimeout(loadChat, 250);
});
$('chat-auth-filter').addEventListener('change', (e) => {
  state.chat.authType = e.target.value;
  state.chat.offset = 0;
  loadChat();
});
$('chat-world-filter').addEventListener('input', (e) => {
  state.chat.worldId = e.target.value.trim();
  state.chat.offset = 0;
  clearTimeout(chatDebounce);
  chatDebounce = setTimeout(loadChat, 250);
});
$('chat-export').addEventListener('click', () => {
  downloadCsv(
    'horizon-chat-logs.csv',
    ['ID', 'Timestamp', 'Type', 'Sender', 'World', 'Channel', 'Message'],
    state.chat.rows.map((m) => [m.id, new Date(m.ts).toISOString(), m.authType, m.name, m.world, m.channel, m.m])
  );
});

$('admin-chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const inp = $('admin-chat-msg');
  const message = inp.value.trim();
  if (!message) return;
  await api('/api/admin/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message }),
  });
  inp.value = '';
  refreshAll();
});

$('modal-close').addEventListener('click', () => $('user-modal').classList.add('hidden'));
$('user-modal').addEventListener('click', (e) => {
  if (e.target === $('user-modal')) $('user-modal').classList.add('hidden');
});

// Boot
(async () => {
  const params = new URLSearchParams(location.search);
  const authFlag = params.get('auth');
  if (authFlag) history.replaceState(null, '', '/admin/');
  try {
    const me = await fetch('/api/admin/me', { credentials: 'same-origin' }).then((r) => r.json());
    state.auth = me;
    if (me.authenticated) {
      showDashboard(me.admin);
    } else if (authFlag === 'forbidden') {
      showLogin('Access denied. Only the authorized admin Google account can sign in.');
    } else if (authFlag === 'error') {
      showLogin('Google sign-in failed or was cancelled.');
    } else if (!me.configured) {
      showLogin('Google sign-in is not configured on this server.');
    } else if (me.signedInEmail) {
      showLogin(`Signed in as ${me.signedInEmail}, which is not authorized for the Admin Portal.`);
    } else {
      showLogin();
    }
  } catch {
    showLogin('Unable to contact server.');
  }
})();

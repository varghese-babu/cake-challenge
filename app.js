'use strict';
/* Cake Challenge order tracker.
 * The site holds no order data. Orders live in orders.json in a PRIVATE GitHub repo
 * and are read/written through the GitHub Contents API using a fine-grained access key
 * saved in this browser only. Every change is one commit, so the repo keeps full history. */

const DEFAULTS = { owner: 'varghese-babu', repo: 'cake-challenge-data', path: 'orders.json', branch: 'main', user: '', token: '' };
const LS_KEY = 'cc-config-v1';
const store = typeof localStorage !== 'undefined' ? localStorage : { getItem() { return null; }, setItem() {}, removeItem() {} };
const DEMO = typeof location !== 'undefined' && new URLSearchParams(location.search).has('demo');

let cfg = loadCfg();
function loadCfg() {
  try { return Object.assign({}, DEFAULTS, JSON.parse(store.getItem(LS_KEY) || '{}')); }
  catch { return { ...DEFAULTS }; }
}
function saveCfg() { store.setItem(LS_KEY, JSON.stringify(cfg)); }
function setCfg(o) { Object.assign(cfg, o); }

/* ---------- encoding (UTF-8 safe base64) ---------- */
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/* ---------- GitHub API ---------- */
class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function friendly(e) {
  if (e.status === 0) return 'No internet connection. The change was not saved.';
  if (e.status === 401) return 'The access key is wrong or has expired. Open ⚙︎ Settings and paste a new one.';
  if (e.status === 404) return `Can't find the orders. Check that the access key has access to ${cfg.owner}/${cfg.repo}.`;
  if (e.status === 403) return 'GitHub refused the change. The access key needs Contents: Read and write.';
  if (e.status === 409) return e.message;
  return 'Something went wrong: ' + (e.message || 'unknown error').slice(0, 140);
}

async function api(path, opts = {}) {
  try {
    return await fetch('https://api.github.com' + path, {
      cache: 'no-store',
      ...opts,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + cfg.token,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
  } catch {
    throw new ApiError(0, 'offline');
  }
}
const repoPath = () => `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
const contentsPath = () => repoPath() + '/contents/' + cfg.path.split('/').map(encodeURIComponent).join('/');

async function errorOf(r) {
  let msg = r.statusText;
  try { msg = (await r.json()).message || msg; } catch {}
  return new ApiError(r.status, msg);
}

async function fetchFile() {
  const r = await api(contentsPath() + '?ref=' + encodeURIComponent(cfg.branch));
  if (!r.ok) throw await errorOf(r);
  const j = await r.json();
  return { data: JSON.parse(b64decode(j.content)), sha: j.sha };
}

async function putFile(obj, sha, message) {
  const r = await api(contentsPath(), {
    method: 'PUT',
    body: JSON.stringify({ message, content: b64encode(JSON.stringify(obj, null, 2) + '\n'), sha, branch: cfg.branch }),
  });
  if (r.ok) return { ok: true, sha: (await r.json()).content.sha };
  if (r.status === 409 || r.status === 422) return { ok: false };   // file changed since we read it
  throw await errorOf(r);
}

async function fetchActivity() {
  if (DEMO) return demoActivity.slice(0, 12);
  const r = await api(`${repoPath()}/commits?path=${encodeURIComponent(cfg.path)}&sha=${encodeURIComponent(cfg.branch)}&per_page=12`);
  if (!r.ok) return [];
  return (await r.json()).map(c => ({ msg: c.commit.message.split('\n')[0], at: c.commit.committer.date }));
}

/* ---------- sync engine ----------
 * server = last version known to be on GitHub. data = what the screen shows
 * (server + changes still being saved). Each change is a function applied to the
 * latest server copy; if someone else saved first, we re-read and re-apply it. */
let server = null;
let data = null;
let pending = 0;
let queue = Promise.resolve();
const hooks = { render() {}, status() {}, error() {}, saved() {} };
const demoActivity = [];

const clone = o => JSON.parse(JSON.stringify(o));
const stamp = d => { d.updatedAt = new Date().toISOString(); };

function mutate(message, fn) {
  data = clone(data); fn(data); hooks.render();
  pending++;
  const p = queue
    .then(() => persist(message, fn))
    .then(() => true, e => { hooks.error(friendly(e), e.status); return false; })
    .then(ok => {
      pending--;
      if (pending === 0) { data = clone(server.data); hooks.render(); if (ok) hooks.saved(); }
      return ok;
    });
  queue = p;
  return p;
}

async function persist(message, fn) {
  hooks.status('saving');
  const msg = (cfg.user ? cfg.user + ': ' : '') + message;
  if (DEMO) {
    const next = clone(server.data); fn(next); stamp(next);
    server = { data: next, sha: 'demo' };
    demoActivity.unshift({ msg, at: new Date().toISOString() });
    hooks.status('saved');
    return;
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const next = clone(server.data); fn(next); stamp(next);
    const res = await putFile(next, server.sha, msg);
    if (res.ok) { server = { data: next, sha: res.sha }; hooks.status('saved'); return; }
    server = await fetchFile();            // someone else saved: get theirs, re-apply ours
  }
  throw new ApiError(409, 'Others were saving at the same moment. Please try again.');
}

async function refresh() {
  if (pending) return;
  hooks.status('loading');
  try {
    if (!DEMO) server = await fetchFile();
    if (!pending) data = clone(server.data);
    hooks.status('saved');
    hooks.render();
    hooks.saved();
    return true;
  } catch (e) {
    hooks.error(friendly(e), e.status);
    return false;
  }
}

/* ---------- domain helpers ---------- */
const cakeById = (d, id) => d.cakes.find(c => c.id === id) || { id, name: id, price: 0, emoji: '🎂', color: '#999' };
const amountOf = (d, o) => o.qty * cakeById(d, o.cake).price;
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const nextNo = (d, cake) => Math.max(0, ...d.orders.filter(o => o.cake === cake).map(o => o.no || 0)) + 1;

function stats(d, orders) {
  const s = { orders: orders.length, cakes: 0, amount: 0, paidAmt: 0, paidOrders: 0, paidCakes: 0, given: 0, givenOrders: 0, done: 0 };
  for (const o of orders) {
    const a = amountOf(d, o);
    s.cakes += o.qty; s.amount += a;
    if (o.paid) { s.paidAmt += a; s.paidOrders++; s.paidCakes += o.qty; }
    if (o.given) { s.given += o.qty; s.givenOrders++; }
    if (o.paid && o.given) s.done++;
  }
  return s;
}

if (typeof module !== 'undefined') {
  module.exports = {
    setCfg, fetchFile, putFile, mutate, refresh, hooks, stats, nextNo, newId, b64encode, b64decode,
    getServer: () => server, getData: () => data, setServer: s => { server = s; data = clone(s.data); },
    idle: () => queue,
  };
}

/* =================================================================== UI */
if (typeof document !== 'undefined') boot();

function boot() {
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inr = n => '₹' + Number(n).toLocaleString('en-IN');
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  const filters = { cake: 'all', status: 'all', q: '' };
  let view = 'dashboard';
  let editingId = null;
  let activity = null;
  let lastSync = null;

  /* ----- status + toast ----- */
  const syncEl = $('#sync');
  hooks.status = st => {
    syncEl.className = 'sync ' + st;
    if (st === 'saving') syncEl.textContent = 'Saving…';
    else if (st === 'loading') syncEl.textContent = 'Loading…';
    else { lastSync = new Date(); syncEl.textContent = DEMO ? 'Demo' : 'Synced ' + lastSync.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  };
  hooks.error = (msg, status) => {
    syncEl.className = 'sync error'; syncEl.textContent = 'Not saved';
    toast(msg, true);
    if (status === 401 || status === 404) openSetup(msg);
  };
  hooks.render = render;
  hooks.saved = loadActivity;

  let toastTimer;
  function toast(msg, isError) {
    const t = $('#toast');
    t.textContent = msg; t.className = 'toast' + (isError ? ' error' : ''); t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), isError ? 6000 : 2200);
  }

  /* ----- views ----- */
  function setView(v) {
    view = v;
    document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
    document.querySelectorAll('.view').forEach(s => s.classList.toggle('active', s.id === 'view-' + v));
    window.scrollTo(0, 0);
  }
  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));

  function render() {
    if (!data) return;
    $('#ordersCount').textContent = data.orders.length;
    renderDashboard();
    renderOrders();
  }

  /* ----- dashboard ----- */
  function kpi(label, val, sub, cls = '') {
    return `<div class="kpi ${cls}"><div class="k-label">${label}</div><div class="k-val">${val}</div><div class="k-sub">${sub || '&nbsp;'}</div></div>`;
  }
  function meter(label, a, b, text, cls = '') {
    return `<div class="meter"><div class="m-row"><span>${label}</span><b>${text}</b></div>
      <div class="track"><div class="fill ${cls}" style="width:${pct(a, b)}%"></div></div></div>`;
  }
  function renderDashboard() {
    const s = stats(data, data.orders);
    const unpaid = data.orders.filter(o => !o.paid).length;
    const notGiven = data.orders.filter(o => !o.given).length;
    let html = `<div class="kpis">
      ${kpi('Cakes ordered', s.cakes, `${s.orders} orders`)}
      ${kpi('Total value', inr(s.amount), `${data.cakes.length} cakes`)}
      ${kpi('Collected', inr(s.paidAmt), `${s.paidOrders} of ${s.orders} orders paid`, 'paid')}
      ${kpi('To collect', inr(s.amount - s.paidAmt), `${unpaid} orders unpaid`, 'warn')}
      ${kpi('Cakes given', `${s.given}<small style="font-size:15px;color:var(--muted)"> / ${s.cakes}</small>`, `${pct(s.given, s.cakes)}% delivered`, 'given')}
      ${kpi('Completed', s.done, 'paid and given')}
    </div>
    <div class="quick">
      <button class="q-unpaid" data-goto="unpaid"><b>${unpaid}</b><span>orders not paid →</span></button>
      <button class="q-notgiven" data-goto="notgiven"><b>${notGiven}</b><span>orders not given →</span></button>
    </div>
    <h2>By cake</h2><div class="cakes">`;
    for (const c of data.cakes) {
      const cs = stats(data, data.orders.filter(o => o.cake === c.id));
      html += `<div class="cake-card" style="--accent:${esc(c.color)}" data-cake="${esc(c.id)}">
        <div class="c-head"><span class="c-name">${esc(c.emoji)} ${esc(c.name)}</span><span class="c-price">${inr(c.price)} · ${esc(c.weight || '')}</span></div>
        <div class="c-nums"><span><b>${cs.cakes}</b>cakes</span><span><b>${cs.orders}</b>orders</span><span><b>${inr(cs.amount)}</b>value</span></div>
        ${meter('Payment', cs.paidAmt, cs.amount, `${inr(cs.paidAmt)} of ${inr(cs.amount)}`)}
        ${meter('Given', cs.given, cs.cakes, `${cs.given} of ${cs.cakes} cakes`, 'given')}
      </div>`;
    }
    html += `</div><h2>Recent updates</h2><ul class="activity" id="activity">${activityHtml()}</ul>`;
    $('#view-dashboard').innerHTML = html;
  }
  function activityHtml() {
    if (!activity) return '<li><span class="muted">Loading…</span></li>';
    if (!activity.length) return '<li><span class="muted">No updates yet.</span></li>';
    return activity.map(a => `<li><span>${esc(a.msg)}</span><time>${timeAgo(a.at)}</time></li>`).join('');
  }
  function timeAgo(iso) {
    const s = (Date.now() - new Date(iso)) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    return new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short' });
  }
  let actTimer;
  function loadActivity() {
    clearTimeout(actTimer);
    actTimer = setTimeout(async () => {
      try { activity = await fetchActivity(); } catch { activity = []; }
      const el = $('#activity'); if (el) el.innerHTML = activityHtml();
    }, 600);
  }
  $('#view-dashboard').addEventListener('click', e => {
    const q = e.target.closest('[data-goto]');
    const c = e.target.closest('[data-cake]');
    if (q) { filters.status = q.dataset.goto; filters.cake = 'all'; }
    else if (c) { filters.cake = c.dataset.cake; filters.status = 'all'; }
    else return;
    filters.q = ''; $('#search').value = '';
    renderOrders(); setView('orders');
  });

  /* ----- orders list ----- */
  function matches(o) {
    if (filters.cake !== 'all' && o.cake !== filters.cake) return false;
    if (filters.status === 'unpaid' && o.paid) return false;
    if (filters.status === 'notgiven' && o.given) return false;
    if (filters.status === 'done' && !(o.paid && o.given)) return false;
    if (filters.q) {
      const hay = (o.name + ' ' + (o.phone || '') + ' ' + (o.notes || '')).toLowerCase();
      if (!filters.q.split(/\s+/).every(w => hay.includes(w))) return false;
    }
    return true;
  }
  function orderHtml(o, showCake) {
    const c = cakeById(data, o.cake);
    const bits = [];
    if (showCake) bits.push(`${esc(c.emoji)} ${esc(c.name)}`);
    bits.push(inr(amountOf(data, o)));
    if (o.phone) bits.push(`<a href="tel:${esc(o.phone.replace(/[^\d+]/g, ''))}">📞 ${esc(o.phone)}</a>`);
    if (o.notes) bits.push(esc(o.notes));
    return `<div class="order${o.paid && o.given ? ' done' : ''}" data-id="${esc(o.id)}" style="--accent:${esc(c.color)}">
      <div class="o-main">
        <div class="o-top"><span class="o-no">${o.no ?? ''}</span><span class="o-name">${esc(o.name)}</span>${o.qty > 1 ? `<span class="qty">×${o.qty}</span>` : ''}</div>
        <div class="o-sub">${bits.join(' · ')}</div>
      </div>
      <div class="o-actions">
        <button class="tog paid${o.paid ? ' on' : ''}" data-act="paid">${o.paid ? '✓ Paid' : 'Paid?'}</button>
        <button class="tog given${o.given ? ' on' : ''}" data-act="given">${o.given ? '✓ Given' : 'Given?'}</button>
        <button class="icon" data-act="edit" aria-label="Edit">✎</button>
      </div>
    </div>`;
  }
  function renderOrders() {
    $('#cakeChips').innerHTML = [`<button data-cake="all" class="${filters.cake === 'all' ? 'active' : ''}">All cakes</button>`]
      .concat(data.cakes.map(c => `<button data-cake="${esc(c.id)}" class="${filters.cake === c.id ? 'active' : ''}">${esc(c.emoji)} ${esc(c.name)}</button>`)).join('');
    document.querySelectorAll('#statusChips button').forEach(b => b.classList.toggle('active', b.dataset.status === filters.status));

    const list = data.orders.filter(matches);
    const s = stats(data, list);
    $('#summary').textContent = list.length
      ? `${list.length} orders · ${s.cakes} cakes · ${inr(s.amount)} (${inr(s.paidAmt)} paid)`
      : '';
    let html = '';
    if (!list.length) html = '<div class="empty">No orders match.</div>';
    for (const c of data.cakes) {
      const group = list.filter(o => o.cake === c.id).sort((a, b) => (a.no || 0) - (b.no || 0));
      if (!group.length) continue;
      if (filters.cake === 'all') html += `<div class="group-h">${esc(c.emoji)} ${esc(c.name)} <span>${group.length} orders</span></div>`;
      html += group.map(o => orderHtml(o, false)).join('');
    }
    const orphans = list.filter(o => !data.cakes.some(c => c.id === o.cake));
    html += orphans.map(o => orderHtml(o, true)).join('');
    $('#list').innerHTML = html;
  }
  $('#cakeChips').addEventListener('click', e => { const b = e.target.closest('[data-cake]'); if (b) { filters.cake = b.dataset.cake; renderOrders(); } });
  $('#statusChips').addEventListener('click', e => { const b = e.target.closest('[data-status]'); if (b) { filters.status = b.dataset.status; renderOrders(); } });
  $('#search').addEventListener('input', e => { filters.q = e.target.value.trim().toLowerCase(); renderOrders(); });

  $('#list').addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const id = b.closest('[data-id]').dataset.id;
    const o = data.orders.find(x => x.id === id); if (!o) return;
    const act = b.dataset.act;
    if (act === 'edit') return openOrder(o);
    const val = !o[act];
    const cake = cakeById(data, o.cake).name;
    mutate(`${val ? 'Marked' : 'Unmarked'} ${act}: ${o.name} (${cake})`, d => {
      const x = d.orders.find(x => x.id === id);
      if (x) { x[act] = val; x[act + 'At'] = val ? new Date().toISOString() : null; }
    });
  });

  /* ----- add / edit dialog ----- */
  const dlg = $('#orderDlg'), form = $('#orderForm');
  function cakeSeg(selected) {
    $('#cakeSeg').innerHTML = data.cakes.map(c =>
      `<label><input type="radio" name="cake" value="${esc(c.id)}" ${c.id === selected ? 'checked' : ''}>${esc(c.emoji)} ${esc(c.name)}<small>${inr(c.price)}</small></label>`).join('');
  }
  function updateAmount() {
    const cake = form.cake?.value;
    const qty = Math.max(1, parseInt(form.qty.value, 10) || 1);
    const c = data.cakes.find(c => c.id === cake);
    $('#orderAmount').textContent = c ? inr(c.price * qty) : '';
  }
  function openOrder(o) {
    if (!data) return;
    editingId = o ? o.id : null;
    $('#orderTitle').textContent = o ? 'Edit order' : 'New order';
    cakeSeg(o ? o.cake : (filters.cake !== 'all' ? filters.cake : data.cakes[0].id));
    form.name.value = o?.name || '';
    form.phone.value = o?.phone || '';
    form.qty.value = o?.qty || 1;
    form.notes.value = o?.notes || '';
    form.paid.checked = !!o?.paid;
    form.given.checked = !!o?.given;
    $('#delBtn').style.display = o ? '' : 'none';
    $('#orderErr').textContent = '';
    updateAmount();
    dlg.showModal();
    if (!o) setTimeout(() => form.name.focus(), 50);
  }
  $('#fab').addEventListener('click', () => openOrder(null));
  $('#orderCancel').addEventListener('click', () => dlg.close());
  form.addEventListener('input', updateAmount);
  form.addEventListener('click', e => {
    const b = e.target.closest('[data-step]'); if (!b) return;
    form.qty.value = Math.max(1, (parseInt(form.qty.value, 10) || 1) + Number(b.dataset.step));
    updateAmount();
  });
  form.addEventListener('submit', e => {
    e.preventDefault();
    const v = {
      cake: form.cake.value,
      name: form.name.value.trim().replace(/\s+/g, ' '),
      phone: form.phone.value.trim(),
      qty: Math.max(1, parseInt(form.qty.value, 10) || 1),
      notes: form.notes.value.trim(),
      paid: form.paid.checked,
      given: form.given.checked,
    };
    if (!v.name) { $('#orderErr').textContent = 'Please enter a name.'; form.name.focus(); return; }
    const cakeName = cakeById(data, v.cake).name;
    const now = new Date().toISOString();
    if (editingId) {
      const id = editingId;
      mutate(`Edited: ${v.name} (${cakeName})`, d => {
        const x = d.orders.find(x => x.id === id); if (!x) return;
        if (x.cake !== v.cake) x.no = nextNo(d, v.cake);
        for (const k of ['paid', 'given']) if (x[k] !== v[k]) x[k + 'At'] = v[k] ? now : null;
        Object.assign(x, v);
      });
      toast('Order updated');
    } else {
      const id = newId();
      mutate(`New order: ${v.name} – ${cakeName} ×${v.qty}`, d => {
        if (d.orders.some(x => x.id === id)) return;
        d.orders.push({ id, no: nextNo(d, v.cake), ...v, paidAt: v.paid ? now : null, givenAt: v.given ? now : null, createdAt: now });
      });
      toast('Order added');
    }
    dlg.close();
  });
  $('#delBtn').addEventListener('click', () => {
    const o = data.orders.find(x => x.id === editingId); if (!o) return;
    if (!confirm(`Delete the order for ${o.name}? This can't be undone here.`)) return;
    const id = o.id;
    mutate(`Deleted: ${o.name} (${cakeById(data, o.cake).name})`, d => { d.orders = d.orders.filter(x => x.id !== id); });
    dlg.close();
    toast('Order deleted');
  });

  /* ----- setup / settings ----- */
  const sdlg = $('#setupDlg'), sform = $('#setupForm');
  function openSetup(err) {
    if (DEMO) return toast('Demo mode: settings are turned off.');
    sform.user.value = cfg.user || '';
    sform.token.value = '';
    sform.token.placeholder = cfg.token ? 'Saved. Leave blank to keep it.' : 'github_pat_…';
    sform.owner.value = cfg.owner; sform.repo.value = cfg.repo;
    $('#setupErr').textContent = err || '';
    $('#setupForget').style.display = cfg.token ? '' : 'none';
    $('#setupCancel').style.display = cfg.token ? '' : 'none';
    if (!sdlg.open) sdlg.showModal();
  }
  sdlg.addEventListener('cancel', e => { if (!cfg.token) e.preventDefault(); });
  $('#settingsBtn').addEventListener('click', () => openSetup());
  $('#setupCancel').addEventListener('click', () => sdlg.close());
  $('#setupForget').addEventListener('click', () => {
    if (!confirm('Remove the access key from this device?')) return;
    cfg.token = ''; saveCfg(); server = data = null;
    $('#view-dashboard').innerHTML = '<div class="empty">Not connected.</div>'; $('#list').innerHTML = '';
    openSetup();
  });
  sform.addEventListener('submit', async e => {
    e.preventDefault();
    const user = sform.user.value.trim();
    const token = sform.token.value.trim() || cfg.token;
    if (!user) { $('#setupErr').textContent = 'Please enter your name.'; return; }
    if (!token) { $('#setupErr').textContent = 'Please paste the access key.'; return; }
    const prev = { ...cfg };
    Object.assign(cfg, { user, token, owner: sform.owner.value.trim() || DEFAULTS.owner, repo: sform.repo.value.trim() || DEFAULTS.repo });
    $('#setupSubmit').disabled = true; $('#setupErr').textContent = 'Checking…';
    try {
      server = await fetchFile();
      data = clone(server.data);
      saveCfg(); sdlg.close(); hooks.status('saved'); render(); loadActivity();
      toast('Connected. Welcome, ' + user + '!');
    } catch (err) {
      Object.assign(cfg, prev);
      $('#setupErr').textContent = friendly(err);
    } finally { $('#setupSubmit').disabled = false; }
  });

  /* ----- refresh + CSV ----- */
  $('#refreshBtn').addEventListener('click', async () => { if (await refresh()) toast('Up to date'); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && cfg.token && server && !DEMO && Date.now() - (lastSync || 0) > 20000) refresh();
  });
  $('#exportBtn').addEventListener('click', () => {
    if (!data) return;
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [['Cake', 'No', 'Name', 'Phone', 'Qty', 'Price', 'Amount', 'Paid', 'Given', 'Notes']];
    for (const c of data.cakes) for (const o of data.orders.filter(o => o.cake === c.id).sort((a, b) => a.no - b.no))
      rows.push([c.name, o.no, o.name, o.phone, o.qty, c.price, amountOf(data, o), o.paid ? 'Yes' : 'No', o.given ? 'Yes' : 'No', o.notes]);
    const blob = new Blob(['﻿' + rows.map(r => r.map(q).join(',')).join('\r\n')], { type: 'text/csv' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `cake-orders-${new Date().toISOString().slice(0, 10)}.csv` });
    a.click(); URL.revokeObjectURL(a.href);
  });

  /* ----- start ----- */
  if (DEMO) {
    document.body.classList.add('demo');
    server = { data: demoData(), sha: 'demo' };
    data = clone(server.data);
    hooks.status('saved'); render(); loadActivity();
  } else if (!cfg.token) {
    $('#view-dashboard').innerHTML = '<div class="empty">Not connected.</div>';
    openSetup();
  } else {
    refresh();
  }
}

function demoData() {
  const cakes = [
    { id: 'pineapple', name: 'Pineapple Pudding', emoji: '🍍', price: 390, weight: '700 g', color: '#e0a100' },
    { id: 'plum', name: 'Plum', emoji: '🎄', price: 340, weight: '700 g', color: '#7b2d5b' },
    { id: 'dates', name: 'Dates & Carrot', emoji: '🥕', price: 350, weight: '700 g', color: '#d0641c' },
  ];
  const names = ['Anil Kumar', 'Beena Joseph', 'Cyriac Mathew', 'Deepa Thomas', 'Eapen George', 'Fathima N.', 'Gigi Paul', 'Hari Menon', 'Indu Raj', 'Jomon K.', 'Kavya S.', 'Lal Varghese'];
  const orders = names.map((n, i) => {
    const cake = cakes[i % 3].id;
    return { id: 'demo' + i, no: Math.floor(i / 3) + 1, cake, name: n, phone: '', qty: i % 5 === 0 ? 2 : 1, notes: '', paid: i % 3 === 0, given: i % 4 === 0, createdAt: new Date().toISOString() };
  });
  return { version: 1, cakes, orders };
}

'use strict';
/* Cake Challenge order tracker.
 * - Orders live in orders.json in a PRIVATE GitHub repo (cake-challenge-data).
 * - Logins live in users.json in this (public) site repo. Each entry holds a GitHub
 *   access key locked (AES-GCM) with a key derived from that person's password
 *   (PBKDF2-SHA256, 600k rounds). Without the password the entry is useless.
 *   Helpers get the "helper key" (orders repo only). The owner also gets the
 *   "owner key", which can update users.json.
 * - Every change is one commit, so GitHub keeps the full history. */

const DATA = { owner: 'varghese-babu', repo: 'cake-challenge-data', path: 'orders.json', branch: 'main' };
const SITE = { owner: 'varghese-babu', repo: 'cake-challenge', path: 'users.json', branch: 'main' };
const PBKDF2_ITER = 600000;
const LS_KEY = 'cc-session-v2';
const store = typeof localStorage !== 'undefined' ? localStorage : { getItem() { return null; }, setItem() {}, removeItem() {} };
const DEMO = typeof location !== 'undefined' && new URLSearchParams(location.search).has('demo');

/* session: { username, role, entryId, token, ownerKey, helperKey, usersSeenAt } */
let cfg = loadSession();
function loadSession() { try { return JSON.parse(store.getItem(LS_KEY) || '{}'); } catch { return {}; } }
function saveSession() { store.setItem(LS_KEY, JSON.stringify(cfg)); }
function clearSession() { cfg = {}; store.removeItem(LS_KEY); }
function setCfg(o) { Object.assign(cfg, o); }

/* ---------- encoding ---------- */
const enc = new TextEncoder();
function bytesToB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const b64ToBytes = b64 => { const bin = atob(b64.replace(/\s/g, '')); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
const b64encode = str => bytesToB64(enc.encode(str));
const b64decode = b64 => new TextDecoder().decode(b64ToBytes(b64));

/* ---------- password locking ---------- */
async function deriveKey(password, salt, iter) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(username, password, payload) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, PBKDF2_ITER);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(username) }, key, enc.encode(JSON.stringify(payload)));
  return { salt: bytesToB64(salt), iv: bytesToB64(iv), iter: PBKDF2_ITER, ct: bytesToB64(new Uint8Array(ct)) };
}
async function unseal(entry, password) {
  const key = await deriveKey(password, b64ToBytes(entry.salt), entry.iter);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(entry.iv), additionalData: enc.encode(entry.username) }, key, b64ToBytes(entry.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
async function makeEntry(username, password, role, payload) {
  return { username, role, id: newId(), setAt: new Date().toISOString(), ...(await seal(username, password, payload)) };
}
function generatePassword() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';      // no look-alikes (i, l, o, 0, 1)
  const r = crypto.getRandomValues(new Uint8Array(12));
  const s = Array.from(r, b => abc[b % abc.length]).join('');
  return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8);
}
const normUser = u => String(u || '').trim().toLowerCase();
const validUser = u => /^[a-z0-9._-]{2,30}$/.test(u);

/* ---------- GitHub API ---------- */
class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function friendly(e) {
  if (e.status === -1) return e.message;                     // already a plain message
  if (e.status === 0) return 'No internet connection. The change was not saved.';
  if (e.status === 401) return 'Your login no longer works (the access key was replaced or expired). Ask the owner for a new password.';
  if (e.status === 404) return "Can't reach the orders. The access key may not have access. Ask the owner.";
  if (e.status === 403) return 'GitHub refused the change (missing permission or too many requests). Try again in a minute.';
  if (e.status === 409) return e.message;
  return 'Something went wrong: ' + (e.message || 'unknown error').slice(0, 140);
}

async function api(path, opts = {}, token = cfg.token) {
  try {
    return await fetch('https://api.github.com' + path, {
      cache: 'no-store',
      ...opts,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
  } catch {
    throw new ApiError(0, 'offline');
  }
}
const repoPath = t => `/repos/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.repo)}`;
const contentsPath = t => repoPath(t) + '/contents/' + t.path.split('/').map(encodeURIComponent).join('/');
async function errorOf(r) {
  let msg = r.statusText;
  try { msg = (await r.json()).message || msg; } catch {}
  return new ApiError(r.status, msg);
}
async function getJson(t, token) {
  const r = await api(contentsPath(t) + '?ref=' + encodeURIComponent(t.branch), {}, token);
  if (!r.ok) throw await errorOf(r);
  const j = await r.json();
  return { data: JSON.parse(b64decode(j.content)), sha: j.sha };
}
async function putJson(t, token, obj, sha, message) {
  const r = await api(contentsPath(t), {
    method: 'PUT',
    body: JSON.stringify({ message, content: b64encode(JSON.stringify(obj, null, 2) + '\n'), sha, branch: t.branch }),
  }, token);
  if (r.ok) return { ok: true, sha: (await r.json()).content.sha };
  if (r.status === 409 || r.status === 422) return { ok: false };   // changed since we read it
  throw await errorOf(r);
}
const fetchFile = () => getJson(DATA, cfg.token);
const putFile = (obj, sha, message) => putJson(DATA, cfg.token, obj, sha, message);

async function fetchActivity() {
  if (DEMO) return demoActivity.slice(0, 12);
  const r = await api(`${repoPath(DATA)}/commits?path=${encodeURIComponent(DATA.path)}&sha=${encodeURIComponent(DATA.branch)}&per_page=12`);
  if (!r.ok) return [];
  return (await r.json()).map(c => ({ msg: c.commit.message.split('\n')[0], at: c.commit.committer.date }));
}

/* ---------- users file ---------- */
const EMPTY_USERS = () => ({ version: 1, users: [] });
async function loadUsers() {
  // Freshest copy from the API (works without a key for a public repo)…
  try { return (await getJson(SITE, cfg.ownerKey || '')).data; }
  catch (e) { if (e.status === 404) return EMPTY_USERS(); }
  // …or, if the API is busy, the copy GitHub Pages serves (can be a minute old).
  if (typeof location !== 'undefined') {
    try {
      const r = await fetch('users.json?t=' + Date.now(), { cache: 'no-store' });
      if (r.status === 404) return EMPTY_USERS();
      if (r.ok) return await r.json();
    } catch {}
  }
  throw new ApiError(0, 'offline');
}
async function saveUsers(message, fn) {
  for (let attempt = 0; attempt < 5; attempt++) {
    let cur;
    try { cur = await getJson(SITE, cfg.ownerKey); }
    catch (e) { if (e.status !== 404) throw e; cur = { data: EMPTY_USERS(), sha: undefined }; }
    const next = clone(cur.data);
    if (fn(next) === false) return cur.data;      // nothing to change
    next.updatedAt = new Date().toISOString();
    const res = await putJson(SITE, cfg.ownerKey, next, cur.sha, (cfg.username ? cfg.username + ': ' : '') + message);
    if (res.ok) {
      cfg.usersSeenAt = next.updatedAt;
      const me = next.users.find(u => u.username === cfg.username);
      if (me) cfg.entryId = me.id;
      saveSession();
      return next;
    }
  }
  throw new ApiError(409, 'Someone else was changing logins at the same moment. Please try again.');
}

async function login(username, password) {
  username = normUser(username);
  const users = await loadUsers();
  const entry = users.users.find(u => u.username === username);
  if (entry && !entry.ct) throw new ApiError(-1, 'Your password needs to be reset. Ask the owner for a new one.');
  let p = null;
  if (entry) { try { p = await unseal(entry, password); } catch {} }
  if (!p) throw new ApiError(-1, 'Wrong username or password.');
  const isOwner = entry.role === 'owner';
  const session = {
    username, role: entry.role, entryId: entry.id, usersSeenAt: users.updatedAt || '',
    token: isOwner ? p.ownerKey : p.helperKey,
    ownerKey: isOwner ? p.ownerKey : '', helperKey: isOwner ? p.helperKey : '',
  };
  const prev = cfg; cfg = session;
  try { await fetchFile(); }                        // make sure the key still works
  catch (e) { cfg = prev; if (e.status === 401 || e.status === 404) throw new ApiError(-1, 'Your login no longer works. Ask the owner for a new password.'); throw e; }
  saveSession();
  return session;
}

/* Still allowed? false when the person was removed or their password was changed. */
async function checkSession() {
  try {
    const u = await loadUsers();
    if (cfg.usersSeenAt && (!u.updatedAt || u.updatedAt < cfg.usersSeenAt)) return true; // older copy, can't tell
    const me = u.users.find(x => x.username === cfg.username);
    return !!(me && me.id === cfg.entryId);
  } catch { return true; }
}

async function setupOwner(username, password, ownerKey, helperKey) {
  username = normUser(username);
  if (!validUser(username)) throw new ApiError(-1, 'Username: 2–30 letters, numbers, dot, dash or underscore.');
  if (password.length < 10) throw new ApiError(-1, 'Password must be at least 10 characters.');
  const check = async (key, label) => {
    try { await getJson(DATA, key); }
    catch (e) { throw new ApiError(-1, `${label} can't read the orders (${e.status === 0 ? 'offline' : 'GitHub said ' + e.status}). Check it has access to cake-challenge-data.`); }
  };
  await check(ownerKey, 'The owner key');
  await check(helperKey, 'The helper key');
  const existing = await loadUsers();
  if (existing.users.some(u => u.role === 'owner')) throw new ApiError(-1, 'An owner account already exists. Log in instead.');
  const entry = await makeEntry(username, password, 'owner', { ownerKey, helperKey });
  cfg = { username, role: 'owner', entryId: entry.id, token: ownerKey, ownerKey, helperKey };
  try {
    await saveUsers('Owner account created', d => { d.users = d.users.filter(u => u.username !== username); d.users.unshift(entry); });
  } catch (e) {
    cfg = {};
    if (e.status === 401 || e.status === 403 || e.status === 404) throw new ApiError(-1, "The owner key can't save logins. Check it also has Contents: Read and write on cake-challenge.");
    throw e;
  }
  return cfg;
}

async function addUser(username, password) {
  username = normUser(username);
  if (!validUser(username)) throw new ApiError(-1, 'Username: 2–30 letters, numbers, dot, dash or underscore.');
  if (password.length < 10) throw new ApiError(-1, 'Password must be at least 10 characters. Tap Generate for a strong one.');
  const entry = await makeEntry(username, password, 'helper', { helperKey: cfg.helperKey });
  let clash = false;
  await saveUsers(`Added ${username}`, d => {
    if (d.users.some(u => u.username === username)) { clash = true; return false; }
    d.users.push(entry);
  });
  if (clash) throw new ApiError(-1, `${username} already exists. Use "New password" on their row instead.`);
}
async function resetPassword(username, password) {
  const users = await loadUsers();
  const u = users.users.find(x => x.username === username);
  if (!u) throw new ApiError(-1, 'That person no longer exists.');
  const payload = u.role === 'owner' ? { ownerKey: cfg.ownerKey, helperKey: cfg.helperKey } : { helperKey: cfg.helperKey };
  const entry = await makeEntry(username, password, u.role, payload);
  await saveUsers(`New password for ${username}`, d => { d.users = d.users.map(x => (x.username === username ? entry : x)); });
}
async function removeUser(username) {
  await saveUsers(`Removed ${username}`, d => { d.users = d.users.filter(x => x.username !== username || x.role === 'owner'); });
}
async function replaceHelperKey(newKey, ownerPassword) {
  const users = await loadUsers();
  const me = users.users.find(u => u.username === cfg.username);
  try { await unseal(me, ownerPassword); } catch { throw new ApiError(-1, 'Your password is not right.'); }
  try { await getJson(DATA, newKey); } catch { throw new ApiError(-1, "The new helper key can't read the orders. Check it has access to cake-challenge-data."); }
  const mine = await makeEntry(cfg.username, ownerPassword, 'owner', { ownerKey: cfg.ownerKey, helperKey: newKey });
  await saveUsers('Replaced the helper key', d => {
    d.users = d.users.map(u => {
      if (u.username === cfg.username) return mine;
      if (u.role === 'owner') return u;
      return { username: u.username, role: u.role, id: newId(), needsReset: true };
    });
  });
  cfg.helperKey = newKey; saveSession();
}

/* ---------- order sync engine ----------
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
      if (pending === 0 && server) { data = clone(server.data); hooks.render(); if (ok) hooks.saved(); }
      return ok;
    });
  queue = p;
  return p;
}

async function persist(message, fn) {
  hooks.status('saving');
  const msg = (cfg.username ? cfg.username + ': ' : '') + message;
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
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const nextNo = (d, cake) => Math.max(0, ...d.orders.filter(o => o.cake === cake).map(o => o.no || 0)) + 1;

function stats(d, orders) {
  const s = { orders: orders.length, cakes: 0, amount: 0, profit: 0, cashAmt: 0, gpayAmt: 0, paidAmt: 0, paidOrders: 0, paidCakes: 0, given: 0, givenOrders: 0, done: 0 };
  for (const o of orders) {
    const a = amountOf(d, o);
    s.cakes += o.qty; s.amount += a; s.profit += o.qty * (cakeById(d, o.cake).profit || 0);
    if (o.paid) {
      s.paidAmt += a; s.paidOrders++; s.paidCakes += o.qty;
      if (o.payMethod === 'cash') s.cashAmt += a; else if (o.payMethod === 'gpay') s.gpayAmt += a;
    }
    if (o.given) { s.given += o.qty; s.givenOrders++; }
    if (o.paid && o.given) s.done++;
  }
  return s;
}

if (typeof module !== 'undefined') {
  module.exports = {
    DATA, SITE, setCfg, getCfg: () => cfg, fetchFile, putFile, mutate, refresh, hooks, stats, nextNo, newId,
    b64encode, b64decode, seal, unseal, generatePassword, loadUsers, saveUsers, login, checkSession,
    setupOwner, addUser, resetPassword, removeUser, replaceHelperKey,
    getServer: () => server, getData: () => data, setServer: s => { server = s; data = clone(s.data); },
  };
}

/* =================================================================== UI */
if (typeof document !== 'undefined') boot();

function boot() {
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inr = n => '₹' + Number(n).toLocaleString('en-IN');
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  const isOwner = () => cfg.role === 'owner';
  const filters = { cake: 'all', status: 'all', q: '' };
  let editingId = null;
  let activity = null;
  let lastSync = null;
  const siteUrl = location.origin + location.pathname.replace(/index\.html$/, '');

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
    if (status === 401) return logout(msg);
    toast(msg, true);
  };
  hooks.render = render;
  hooks.saved = loadActivity;

  let toastTimer;
  function toast(msg, isError) {
    const t = $('#toast');
    t.textContent = msg; t.className = 'toast' + (isError ? ' error' : ''); t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), isError ? 6000 : 2200);
  }
  async function busy(btn, fn) {
    btn.disabled = true;
    try { return await fn(); } finally { btn.disabled = false; }
  }

  /* ----- views ----- */
  function setView(v) {
    if (v === 'users' && !isOwner() && !DEMO) v = 'dashboard';
    document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
    document.querySelectorAll('.view').forEach(s => s.classList.toggle('active', s.id === 'view-' + v));
    $('#fab').style.display = v === 'users' ? 'none' : '';
    if (v === 'users') renderUsers();
    window.scrollTo(0, 0);
  }
  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));

  function applyRole() {
    document.body.classList.toggle('owner', isOwner() || DEMO);
    document.body.classList.toggle('locked', !cfg.token && !DEMO);
  }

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
      ${kpi('Our profit', inr(s.profit), `on sales of ${inr(s.amount)}`, 'paid')}
      ${kpi('Collected', inr(s.paidAmt), `💵 ${inr(s.cashAmt)} · 📱 ${inr(s.gpayAmt)}${s.paidAmt - s.cashAmt - s.gpayAmt ? ` · ? ${inr(s.paidAmt - s.cashAmt - s.gpayAmt)}` : ''}`, 'paid')}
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
        <div class="c-nums"><span><b>${cs.cakes}</b>cakes</span><span><b>${cs.orders}</b>orders</span><span><b>${inr(cs.profit)}</b>profit</span></div>
        <div class="muted" style="margin-top:-4px">Sales ${inr(cs.amount)} · profit ${inr(c.profit || 0)} per cake</div>
        ${meter('Payment', cs.paidAmt, cs.amount, `${inr(cs.paidAmt)} of ${inr(cs.amount)}`)}
        ${meter('Given', cs.given, cs.cakes, `${cs.given} of ${cs.cakes} cakes`, 'given')}
      </div>`;
    }
    html += `</div><h2>Recent updates</h2><ul class="activity" id="activity">${activityHtml()}</ul>
      <h2>Members' page</h2>
      <div class="card"><p class="muted" style="margin:0 0 8px">A view-only page for JSOYA members: names, cakes, quantities and profit. No phone numbers or payments.</p>
      <div class="dlg-actions"><a class="ghost" href="${esc(siteUrl)}jsoya/" target="_blank" rel="noopener" style="text-decoration:none;color:inherit">Open</a><button class="primary" data-copy-members>Copy link</button></div></div>`;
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
    if (e.target.closest('[data-copy-members]')) {
      navigator.clipboard.writeText(siteUrl + 'jsoya/').then(() => toast("Members' page link copied"), () => toast(siteUrl + 'jsoya/'));
      return;
    }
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
    if (filters.status === 'paid' && !o.paid) return false;
    if (filters.status === 'cash' && !(o.paid && o.payMethod === 'cash')) return false;
    if (filters.status === 'gpay' && !(o.paid && o.payMethod === 'gpay')) return false;
    if (filters.status === 'given' && !o.given) return false;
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
        <button class="tog paid${o.paid ? ' on ' + esc(o.payMethod || '') : ''}" data-act="paid">${!o.paid ? 'Paid?' : o.payMethod === 'cash' ? '✓ Cash' : o.payMethod === 'gpay' ? '✓ GPay' : '✓ Paid'}</button>
        <button class="tog given${o.given ? ' on' : ''}" data-act="given">${o.given ? '✓ Given' : 'Given?'}</button>
        <button class="icon" data-act="edit" aria-label="Edit or delete" title="Edit or delete">✎</button>
      </div>
    </div>`;
  }
  function renderOrders() {
    $('#cakeChips').innerHTML = [`<button data-cake="all" class="${filters.cake === 'all' ? 'active' : ''}">All cakes</button>`]
      .concat(data.cakes.map(c => `<button data-cake="${esc(c.id)}" class="${filters.cake === c.id ? 'active' : ''}">${esc(c.emoji)} ${esc(c.name)}</button>`)).join('');
    document.querySelectorAll('#statusChips button').forEach(b => b.classList.toggle('active', b.dataset.status === filters.status));
    const list = data.orders.filter(matches);
    const s = stats(data, list);
    $('#summary').textContent = list.length ? `${list.length} orders · ${s.cakes} cakes · ${inr(s.amount)} (${inr(s.paidAmt)} paid)` : '';
    let html = list.length ? '' : '<div class="empty">No orders match.</div>';
    for (const c of data.cakes) {
      const group = list.filter(o => o.cake === c.id).sort((a, b) => (a.no || 0) - (b.no || 0));
      if (!group.length) continue;
      if (filters.cake === 'all') html += `<div class="group-h">${esc(c.emoji)} ${esc(c.name)} <span>${group.length} orders</span></div>`;
      html += group.map(o => orderHtml(o, false)).join('');
    }
    html += list.filter(o => !data.cakes.some(c => c.id === o.cake)).map(o => orderHtml(o, true)).join('');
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
    if (act === 'paid') return openPay(o);
    const val = !o[act];
    mutate(`${val ? 'Marked' : 'Unmarked'} ${act}: ${o.name} (${cakeById(data, o.cake).name})`, d => {
      const x = d.orders.find(x => x.id === id);
      if (x) { x[act] = val; x[act + 'At'] = val ? new Date().toISOString() : null; }
    });
  });

  /* ----- payment: cash or GPay ----- */
  const pdlg = $('#payDlg');
  let payId = null;
  const PAY_NAMES = { cash: 'Cash', gpay: 'GPay' };
  function setPayment(id, method) {
    const o = data.orders.find(x => x.id === id); if (!o) return;
    const what = method === 'none' ? 'Marked not paid' : `Marked paid (${PAY_NAMES[method]})`;
    mutate(`${what}: ${o.name} (${cakeById(data, o.cake).name})`, d => {
      const x = d.orders.find(x => x.id === id); if (!x) return;
      if (method === 'none') { x.paid = false; x.payMethod = null; x.paidAt = null; return; }
      if (!x.paid) x.paidAt = new Date().toISOString();
      x.paid = true; x.payMethod = method;
    });
  }
  function openPay(o) {
    payId = o.id;
    $('#payWho').textContent = `${o.name} · ${inr(amountOf(data, o))}`;
    pdlg.querySelectorAll('.pay-btn').forEach(b => b.classList.toggle('current', !!o.paid && b.dataset.pay === o.payMethod));
    $('#payClear').hidden = !o.paid;
    pdlg.showModal();
  }
  pdlg.addEventListener('click', e => {
    const b = e.target.closest('[data-pay]'); if (!b || !payId) return;
    setPayment(payId, b.dataset.pay);
    pdlg.close();
  });

  /* ----- add / edit order ----- */
  const dlg = $('#orderDlg'), form = $('#orderForm');
  function updateAmount() {
    const c = data.cakes.find(c => c.id === form.cake?.value);
    const qty = Math.max(1, parseInt(form.qty.value, 10) || 1);
    $('#orderAmount').textContent = c ? inr(c.price * qty) : '';
  }
  function openOrder(o) {
    if (!data) return;
    editingId = o ? o.id : null;
    $('#orderTitle').textContent = o ? 'Edit order' : 'New order';
    const sel = o ? o.cake : (filters.cake !== 'all' ? filters.cake : data.cakes[0].id);
    $('#cakeSeg').innerHTML = data.cakes.map(c =>
      `<label><input type="radio" name="cake" value="${esc(c.id)}" ${c.id === sel ? 'checked' : ''}>${esc(c.emoji)} ${esc(c.name)}<small>${inr(c.price)}</small></label>`).join('');
    form.name.value = o?.name || '';
    form.phone.value = o?.phone || '';
    form.qty.value = o?.qty || 1;
    form.notes.value = o?.notes || '';
    const pay = o?.paid ? (o.payMethod || 'unknown') : 'none';
    form.querySelectorAll('input[name=pay]').forEach(r => { r.checked = r.value === pay; });
    form.given.checked = !!o?.given;
    $('#delBtn').hidden = !o;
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
      given: form.given.checked,
    };
    const pay = form.querySelector('input[name=pay]:checked')?.value;          // none | cash | gpay | (unset = paid, method unknown)
    const editing = editingId && data.orders.find(x => x.id === editingId);
    if (pay === undefined && editing?.paid) { v.paid = true; v.payMethod = editing.payMethod || null; }
    else { v.paid = pay === 'cash' || pay === 'gpay'; v.payMethod = v.paid ? pay : null; }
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
    if (!confirm(`Delete the order for ${o.name} (${cakeById(data, o.cake).name} ×${o.qty})?\n\nIt will be removed for everyone. The update history keeps a record.`)) return;
    const id = o.id;
    mutate(`Deleted: ${o.name} (${cakeById(data, o.cake).name})`, d => { d.orders = d.orders.filter(x => x.id !== id); });
    dlg.close();
    toast('Order deleted');
  });

  /* ----- login ----- */
  const ldlg = $('#loginDlg'), lform = $('#loginForm');
  async function showLogin(msg) {
    applyRole();
    $('#loginErr').textContent = msg || '';
    lform.password.value = '';
    if (!ldlg.open) ldlg.showModal();
    $('#ownerSetupLink').hidden = true;
    try { const u = await loadUsers(); $('#ownerSetupLink').hidden = u.users.some(x => x.role === 'owner'); } catch {}
  }
  ldlg.addEventListener('cancel', e => e.preventDefault());
  lform.addEventListener('submit', e => {
    e.preventDefault();
    const u = lform.username.value, p = lform.password.value;
    if (!u.trim() || !p) { $('#loginErr').textContent = 'Enter your username and password.'; return; }
    $('#loginErr').textContent = 'Checking…';
    busy($('#loginBtn'), async () => {
      try { await login(u, p); }
      catch (err) { $('#loginErr').textContent = friendly(err); return; }
      ldlg.close();
      afterLogin();
      toast('Welcome, ' + cfg.username + '!');
    });
  });
  function afterLogin() {
    applyRole();
    data = server = null; activity = null;
    $('#view-dashboard').innerHTML = '<div class="empty">Loading orders…</div>';
    refresh();
  }
  function logout(msg) {
    clearSession();
    data = server = null;
    $('#view-dashboard').innerHTML = ''; $('#list').innerHTML = ''; $('#ordersCount').textContent = '';
    syncEl.textContent = ''; syncEl.className = 'sync';
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    setView('dashboard');
    showLogin(msg);
  }

  /* ----- owner setup ----- */
  const odlg = $('#ownerDlg'), oform = $('#ownerForm');
  $('#ownerSetupLink').addEventListener('click', () => { ldlg.close(); $('#ownerErr').textContent = ''; odlg.showModal(); });
  $('#ownerCancel').addEventListener('click', () => { odlg.close(); showLogin(); });
  odlg.addEventListener('cancel', e => { e.preventDefault(); odlg.close(); showLogin(); });
  oform.addEventListener('submit', e => {
    e.preventDefault();
    const f = { u: oform.username.value, p: oform.password.value, ok: oform.ownerKey.value.trim(), hk: oform.helperKey.value.trim() };
    if (!f.u.trim() || !f.p || !f.ok || !f.hk) { $('#ownerErr').textContent = 'Please fill in all four boxes.'; return; }
    if (f.ok === f.hk) { $('#ownerErr').textContent = 'The owner key and helper key must be two different keys.'; return; }
    $('#ownerErr').textContent = 'Checking the keys…';
    busy($('#ownerBtn'), async () => {
      try { await setupOwner(f.u, f.p, f.ok, f.hk); }
      catch (err) { $('#ownerErr').textContent = friendly(err); return; }
      oform.reset(); odlg.close();
      afterLogin();
      toast('Owner account ready. Add helpers in the People tab.');
    });
  });

  /* ----- account ----- */
  $('#accountBtn').addEventListener('click', () => {
    if (DEMO) return toast('Demo mode: you are not logged in.');
    if (!cfg.token) return showLogin();
    $('#accName').textContent = cfg.username;
    $('#accRole').textContent = cfg.role; $('#accRole').className = 'badge ' + cfg.role;
    $('#accountDlg').showModal();
  });
  $('#logoutBtn').addEventListener('click', () => { if (confirm('Log out on this device?')) logout(); });

  /* ----- people (owner) ----- */
  async function renderUsers() {
    const el = $('#userList');
    if (DEMO) { el.innerHTML = '<div class="empty">Logins are not available in demo mode.</div>'; return; }
    el.innerHTML = '<div class="empty">Loading…</div>';
    let u;
    try { u = await loadUsers(); } catch (e) { el.innerHTML = `<div class="empty">${esc(friendly(e))}</div>`; return; }
    el.innerHTML = u.users.map(x => {
      const me = x.username === cfg.username;
      return `<div class="user-row" data-user="${esc(x.username)}">
        <span class="u-name">${esc(x.username)}${me ? ' <span class="muted">(you)</span>' : ''}</span>
        <span class="badge ${esc(x.role)}">${esc(x.role)}</span>
        ${x.needsReset ? '<span class="badge reset">needs new password</span>' : ''}
        <button class="ghost" data-uact="reset">New password</button>
        ${me || x.role === 'owner' ? '' : '<button class="danger" data-uact="remove">Remove</button>'}
      </div>`;
    }).join('') || '<div class="empty">No one yet.</div>';
  }
  function showShare(username, password) {
    const text = `Cake Challenge orders\n${siteUrl}\nUsername: ${username}\nPassword: ${password}\n(Log in once. You'll stay logged in on that phone.)`;
    $('#shareText').textContent = text;
    $('#shareBox').hidden = false;
    $('#nativeShare').hidden = !navigator.share;
    $('#shareBox').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  $('#copyShare').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('#shareText').textContent); toast('Copied. Paste it in a private message.'); }
    catch { toast('Could not copy. Select the text and copy it.', true); }
  });
  $('#nativeShare').addEventListener('click', () => navigator.share({ text: $('#shareText').textContent }).catch(() => {}));
  $('#closeShare').addEventListener('click', () => { $('#shareBox').hidden = true; $('#shareText').textContent = ''; });
  const aform = $('#addUserForm');
  $('#genPw').addEventListener('click', () => { aform.password.value = generatePassword(); });
  aform.addEventListener('submit', e => {
    e.preventDefault();
    const username = normUser(aform.username.value), password = aform.password.value.trim() || generatePassword();
    if (DEMO) return showShare(username || 'anu', password);
    $('#addUserErr').textContent = 'Saving…';
    busy($('#addUserBtn'), async () => {
      try { await addUser(username, password); }
      catch (err) { $('#addUserErr').textContent = friendly(err); return; }
      $('#addUserErr').textContent = '';
      aform.reset();
      showShare(username, password);
      renderUsers();
    });
  });
  $('#userList').addEventListener('click', async e => {
    const b = e.target.closest('[data-uact]'); if (!b) return;
    const username = b.closest('[data-user]').dataset.user;
    if (b.dataset.uact === 'remove') {
      if (!confirm(`Remove ${username}? The site stops working for them the next time they open it.`)) return;
      await busy(b, async () => {
        try { await removeUser(username); toast(`${username} removed`); renderUsers(); }
        catch (err) { toast(friendly(err), true); }
      });
    } else {
      const me = username === cfg.username;
      const pw = me ? prompt('Type your new password (at least 10 characters):') : generatePassword();
      if (pw === null) return;
      if (me && pw.length < 10) return toast('Password must be at least 10 characters.', true);
      if (!me && !confirm(`Give ${username} a new password? Their current login stops working.`)) return;
      await busy(b, async () => {
        try { await resetPassword(username, pw); }
        catch (err) { return toast(friendly(err), true); }
        if (me) toast('Your password was changed.'); else showShare(username, pw);
        renderUsers();
      });
    }
  });
  const rform = $('#rotateForm');
  rform.addEventListener('submit', e => {
    e.preventDefault();
    const key = rform.helperKey.value.trim(), pw = rform.password.value;
    if (!key || !pw) { $('#rotateErr').textContent = 'Fill in both boxes.'; return; }
    if (key === cfg.ownerKey) { $('#rotateErr').textContent = 'That is the owner key. Paste a new helper key.'; return; }
    $('#rotateErr').textContent = 'Checking…';
    busy($('#rotateBtn'), async () => {
      try { await replaceHelperKey(key, pw); }
      catch (err) { $('#rotateErr').textContent = friendly(err); return; }
      rform.reset();
      $('#rotateErr').textContent = '';
      alert('Helper key replaced.\n\n1. Delete the OLD helper key on GitHub (Settings → Developer settings → Fine-grained tokens).\n2. Tap "New password" for each helper and send them their new login.');
      renderUsers();
    });
  });

  /* ----- refresh + CSV ----- */
  $('#refreshBtn').addEventListener('click', async () => { if (cfg.token || DEMO) { if (await refresh()) toast('Up to date'); } });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && cfg.token && server && !DEMO && Date.now() - (lastSync || 0) > 20000) refresh();
  });
  $('#exportBtn').addEventListener('click', async e => {
    if (!data) return;
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Making PDF…';
    try {
      await window.buildOrdersPdf({ base: '', title: 'Cake Challenge orders (full)', cakes: data.cakes, orders: data.orders, admin: true, filename: `cake-orders-full-${new Date().toISOString().slice(0, 10)}.pdf` });
    } catch (err) { toast(err.message, true); }
    finally { b.disabled = false; b.textContent = '⬇ Download PDF'; }
  });

  /* ----- start ----- */
  store.removeItem('cc-config-v1');                 // old key-only setup
  if (DEMO) {
    document.body.classList.add('demo');
    applyRole();
    server = { data: demoData(), sha: 'demo' };
    data = clone(server.data);
    hooks.status('saved'); render(); loadActivity();
  } else if (!cfg.token) {
    showLogin();
  } else {
    applyRole();
    refresh();
    checkSession().then(ok => { if (!ok) logout('Your login was removed or your password was changed. Please log in again.'); });
  }
}

function demoData() {
  const cakes = [
    { id: 'pineapple', name: 'Pineapple Pudding', emoji: '🍍', price: 390, profit: 60, weight: '700 g', color: '#e0a100' },
    { id: 'plum', name: 'Plum', emoji: '🎄', price: 340, profit: 80, weight: '700 g', color: '#7b2d5b' },
    { id: 'dates', name: 'Dates & Carrot', emoji: '🥕', price: 350, profit: 70, weight: '700 g', color: '#d0641c' },
  ];
  const names = ['Anil Kumar', 'Beena Joseph', 'Cyriac Mathew', 'Deepa Thomas', 'Eapen George', 'Fathima N.', 'Gigi Paul', 'Hari Menon', 'Indu Raj', 'Jomon K.', 'Kavya S.', 'Lal Varghese'];
  const orders = names.map((n, i) => ({
    id: 'demo' + i, no: Math.floor(i / 3) + 1, cake: cakes[i % 3].id, name: n, phone: '', qty: i % 5 === 0 ? 2 : 1,
    notes: '', paid: i % 3 === 0, payMethod: i % 3 === 0 ? (i % 2 ? 'gpay' : 'cash') : null, given: i % 4 === 0, createdAt: new Date().toISOString(),
  }));
  return { version: 1, cakes, orders };
}

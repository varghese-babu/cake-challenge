'use strict';
/* JSOYA members' page: read-only. Reads the public summary (names, cakes, quantities,
 * prices, profit) that a GitHub Action copies from the private orders after every change. */
(function () {
  const SRC = { owner: 'varghese-babu', repo: 'cake-challenge-public', path: 'orders.json' };
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inr = n => '₹' + Number(n || 0).toLocaleString('en-IN');
  const filters = { cake: 'all', status: 'all', q: '' };
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  const meter = (label, a, b, text, cls = '') => `<div class="meter"><div class="m-row"><span>${label}</span><b>${text}</b></div>
    <div class="track"><div class="fill ${cls}" style="width:${pct(a, b)}%"></div></div></div>`;
  let data = null;

  function b64decode(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
  }
  async function load() {
    // Freshest copy from the GitHub API; if it's busy, the raw file (may be up to 5 minutes old).
    try {
      const r = await fetch(`https://api.github.com/repos/${SRC.owner}/${SRC.repo}/contents/${SRC.path}`, { cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } });
      if (r.ok) return JSON.parse(b64decode((await r.json()).content));
    } catch {}
    const r = await fetch(`https://raw.githubusercontent.com/${SRC.owner}/${SRC.repo}/main/${SRC.path}`, { cache: 'no-store' });
    if (!r.ok) throw new Error('Could not load the orders.');
    return r.json();
  }

  let toastTimer;
  function toast(msg, isError) {
    const t = $('#toast');
    t.textContent = msg; t.className = 'toast' + (isError ? ' error' : ''); t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), isError ? 6000 : 2200);
  }
  function timeAgo(iso) {
    if (!iso) return '';
    const s = (Date.now() - new Date(iso)) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    return new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  const cakeStats = c => {
    const list = data.orders.filter(o => o.cake === c.id);
    const qty = list.reduce((a, o) => a + (o.qty || 1), 0);
    return {
      list, n: list.length, qty, profit: qty * (c.profit || 0),
      paid: list.filter(o => o.paid).length,
      givenQty: list.filter(o => o.given).reduce((a, o) => a + (o.qty || 1), 0),
      done: list.filter(o => o.paid && o.given).length,
    };
  };

  function renderDash() {
    const per = data.cakes.map(c => ({ c, ...cakeStats(c) }));
    const sum = k => per.reduce((a, r) => a + r[k], 0);
    const total = { n: data.orders.length, qty: sum('qty'), profit: sum('profit'), paid: sum('paid'), givenQty: sum('givenQty'), done: sum('done') };
    let html = `<div class="kpis three">
      <div class="kpi"><div class="k-label">Orders</div><div class="k-val">${total.n}</div><div class="k-sub">people</div></div>
      <div class="kpi given"><div class="k-label">Cakes</div><div class="k-val">${total.qty}</div><div class="k-sub">to bake</div></div>
      <div class="kpi profit"><div class="k-label">Our profit</div><div class="k-val">${inr(total.profit)}</div><div class="k-sub">so far</div></div>
    </div>
    <div class="kpis three" style="margin-top:10px">
      <div class="kpi paid" data-status="unpaid"><div class="k-label">Paid</div><div class="k-val">${total.paid}<small style="font-size:14px;color:var(--muted)"> / ${total.n}</small></div><div class="k-sub">${total.n - total.paid} orders not paid →</div></div>
      <div class="kpi given" data-status="notgiven"><div class="k-label">Given</div><div class="k-val">${total.givenQty}<small style="font-size:14px;color:var(--muted)"> / ${total.qty}</small></div><div class="k-sub">${total.qty - total.givenQty} cakes to give →</div></div>
      <div class="kpi" data-status="done"><div class="k-label">Completed</div><div class="k-val">${total.done}</div><div class="k-sub">paid and given →</div></div>
    </div>
    <div class="card" style="margin-top:12px">
      <div class="share-bar">${per.map(r => `<span style="width:${total.qty ? (r.qty / total.qty) * 100 : 0}%;background:${esc(r.c.color)}" title="${esc(r.c.name)}"></span>`).join('')}</div>
      <div class="legend">${per.map(r => `<span><i style="background:${esc(r.c.color)}"></i>${esc(r.c.name)} ${r.qty}</span>`).join('')}</div>
    </div>
    <h2>By cake</h2><div class="cakes">`;
    for (const r of per) {
      html += `<div class="cake-card" style="--accent:${esc(r.c.color)};cursor:pointer" data-cake="${esc(r.c.id)}">
        <div class="c-head"><span class="c-name">${esc(r.c.emoji)} ${esc(r.c.name)}</span><span class="c-price">${inr(r.c.price)} · ${esc(r.c.weight || '')}</span></div>
        <div class="c-nums"><span><b>${r.qty}</b>cakes</span><span><b>${r.n}</b>orders</span><span><b>${inr(r.profit)}</b>profit</span></div>
        <div class="muted">Profit ${inr(r.c.profit)} per cake</div>
        ${meter('Paid', r.paid, r.n, `${r.paid} of ${r.n} orders`)}
        ${meter('Given', r.givenQty, r.qty, `${r.givenQty} of ${r.qty} cakes`, 'given')}
      </div>`;
    }
    $('#dash').innerHTML = html + '</div>';
  }

  function renderList() {
    $('#cakeChips').innerHTML = [`<button data-cake="all" class="${filters.cake === 'all' ? 'active' : ''}">All cakes</button>`]
      .concat(data.cakes.map(c => `<button data-cake="${esc(c.id)}" class="${filters.cake === c.id ? 'active' : ''}">${esc(c.emoji)} ${esc(c.name)}</button>`)).join('');
    const words = filters.q.split(/\s+/).filter(Boolean);
    document.querySelectorAll('#statusChips button').forEach(b => b.classList.toggle('active', b.dataset.status === filters.status));
    const okStatus = o => filters.status === 'all'
      || (filters.status === 'unpaid' && !o.paid) || (filters.status === 'notgiven' && !o.given) || (filters.status === 'done' && o.paid && o.given);
    const list = data.orders.filter(o => (filters.cake === 'all' || o.cake === filters.cake) && okStatus(o) && words.every(w => o.name.toLowerCase().includes(w)));
    const qty = list.reduce((a, o) => a + (o.qty || 1), 0);
    $('#summary').textContent = list.length ? `${list.length} orders · ${qty} cakes` : '';
    let html = list.length ? '' : '<div class="empty">No orders match.</div>';
    for (const c of data.cakes) {
      const group = list.filter(o => o.cake === c.id);
      if (!group.length) continue;
      const gq = group.reduce((a, o) => a + (o.qty || 1), 0);
      html += `<div class="group-h">${esc(c.emoji)} ${esc(c.name)} <span>${gq} cakes · ${group.length} orders</span></div>`;
      html += group.map(o => `<div class="m-order" style="--accent:${esc(c.color)}"><span class="o-no">${o.no ?? ''}</span><span class="o-name">${esc(o.name)}</span>${o.qty > 1 ? `<span class="qty">×${o.qty}</span>` : ''}<span class="sts"><span class="st ${o.paid ? 'paid on' : ''}">${o.paid ? '✓ Paid' : 'Not paid'}</span><span class="st ${o.given ? 'given on' : ''}">${o.given ? '✓ Given' : 'Not given'}</span></span></div>`).join('');
    }
    $('#list').innerHTML = html;
  }

  function render() { renderDash(); renderList(); $('#updated').textContent = 'Last order update ' + timeAgo(data.updatedAt); }

  async function refresh(showToast) {
    try { data = await load(); render(); if (showToast) toast('Up to date'); }
    catch (e) { if (!data) $('#dash').innerHTML = `<div class="empty">${esc(e.message)} Pull down or tap ⟳ to try again.</div>`; toast(e.message, true); }
  }

  $('#cakeChips').addEventListener('click', e => { const b = e.target.closest('[data-cake]'); if (b && data) { filters.cake = b.dataset.cake; renderList(); } });
  $('#statusChips').addEventListener('click', e => { const b = e.target.closest('[data-status]'); if (b && data) { filters.status = b.dataset.status; renderList(); } });
  $('#search').addEventListener('input', e => { filters.q = e.target.value.trim().toLowerCase(); if (data) renderList(); });
  $('#dash').addEventListener('click', e => {
    const st = e.target.closest('[data-status]');
    const c = e.target.closest('[data-cake]');
    if (st) { filters.status = st.dataset.status; filters.cake = 'all'; }
    else if (c) { filters.cake = c.dataset.cake; filters.status = 'all'; }
    else return;
    renderList();
    $('#search').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('#refreshBtn').addEventListener('click', () => refresh(true));
  $('#pdfBtn').addEventListener('click', async e => {
    if (!data) return;
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Making PDF…';
    try {
      await window.buildOrdersPdf({ base: '../', title: 'JSOYA Mambra - Cake Challenge orders', cakes: data.cakes, orders: data.orders, admin: false, filename: `jsoya-cake-orders-${new Date().toISOString().slice(0, 10)}.pdf` });
    } catch (err) { toast(err.message, true); }
    finally { b.disabled = false; b.textContent = '⬇ Download PDF'; }
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
  setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 120000);
  refresh();
})();

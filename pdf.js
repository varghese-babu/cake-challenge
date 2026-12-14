'use strict';
/* Builds the orders PDF. Shared by the tracker (admin: true) and the members' page.
 * jsPDF is loaded only when someone taps Download, so pages stay fast. */
(function () {
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('Could not load the PDF maker. Check the internet connection.'));
      document.head.appendChild(s);
    });
  }
  async function ensurePdf(base) {
    if (!window.jspdf) await loadScript(base + 'vendor/jspdf.umd.min.js');
    if (!window.jspdf.jsPDF.API.autoTable) await loadScript(base + 'vendor/jspdf.plugin.autotable.min.js');
    return window.jspdf.jsPDF;
  }
  const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const rs = n => 'Rs. ' + Number(n || 0).toLocaleString('en-IN');
  // Built-in PDF fonts are Latin only, so drop emoji and other symbols.
  const clean = s => String(s ?? '').replace(/[^\x20-\x7E -ÿ]/g, '').replace(/\s+/g, ' ').trim();
  const rgb = hex => { const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex || ''); return m ? m.slice(1).map(x => parseInt(x, 16)) : [122, 52, 24]; };
  const BRAND = [122, 52, 24];

  /* opts: { base, title, cakes, orders, admin, filename }
   * admin rows may have phone, paid, given; members' rows only name and qty. */
  async function buildOrdersPdf(opts) {
    const { base = '', title, subtitle, cakes, orders, admin = false, filename } = opts;
    const jsPDF = await ensurePdf(base);
    const doc = new jsPDF({ unit: 'pt', format: 'a4' });
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), M = 40;

    doc.setFont('helvetica', 'bold'); doc.setFontSize(18); doc.setTextColor(...BRAND);
    doc.text(clean(title), M, 50);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(110);
    doc.text((subtitle ? clean(subtitle) + '   |   ' : '') + 'As of ' + new Date().toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }), M, 67);
    doc.setTextColor(20);

    const per = cakes.map(c => {
      const list = orders.filter(o => o.cake === c.id);
      const qty = list.reduce((a, o) => a + (o.qty || 1), 0);
      const r = { c, list, n: list.length, qty, profit: qty * (c.profit || 0), value: qty * (c.price || 0) };
      r.paid = list.filter(o => o.paid).reduce((a, o) => a + (o.qty || 1) * (c.price || 0), 0);
      r.paidN = list.filter(o => o.paid).length;
      r.given = list.filter(o => o.given).reduce((a, o) => a + (o.qty || 1), 0);
      return r;
    });
    const sum = k => per.reduce((a, r) => a + r[k], 0);
    const head = admin ? ['Cake', 'Orders', 'Cakes', 'Profit', 'Value', 'Collected', 'Given'] : ['Cake', 'Orders', 'Cakes', 'Paid (orders)', 'Not paid (orders)', 'Given (cakes)'];
    const row = r => admin
      ? [clean(r.c.name), r.n, r.qty, rs(r.profit), rs(r.value), rs(r.paid), `${r.given} / ${r.qty}`]
      : [clean(r.c.name), r.n, r.qty, r.paidN, r.n - r.paidN, `${r.given} / ${r.qty}`];
    const total = admin
      ? ['Total', sum('n'), sum('qty'), rs(sum('profit')), rs(sum('value')), rs(sum('paid')), `${sum('given')} / ${sum('qty')}`]
      : ['Total', sum('n'), sum('qty'), sum('paidN'), sum('n') - sum('paidN'), `${sum('given')} / ${sum('qty')}`];
    const right = {}; for (let i = 1; i < head.length; i++) right[i] = { halign: 'right' };
    doc.autoTable({
      startY: 80, head: [head], body: per.map(row), foot: [total], theme: 'grid', margin: { left: M, right: M },
      styles: { fontSize: 10, cellPadding: 5 }, headStyles: { fillColor: BRAND }, columnStyles: right,
      footStyles: { fillColor: [245, 236, 228], textColor: 20, fontStyle: 'bold', halign: 'right' },
    });
    if (admin) {
      const by = m => orders.filter(o => o.paid && (m ? o.payMethod === m : !o.payMethod))
        .reduce((a, o) => a + (o.qty || 1) * ((cakes.find(c => c.id === o.cake) || {}).price || 0), 0);
      const unknown = by(null);
      doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
      doc.text(`Collected: Cash ${rs(by('cash'))}   |   GPay ${rs(by('gpay'))}${unknown ? `   |   method not set ${rs(unknown)}` : ''}`, M, doc.lastAutoTable.finalY + 16);
      doc.setFont('helvetica', 'normal');
      doc.lastAutoTable.finalY += 16;
    }

    for (const r of per) {
      if (!r.list.length) continue;
      let y = doc.lastAutoTable.finalY + 30;
      if (y > H - 120) { doc.addPage(); y = 50; }
      doc.setFont('helvetica', 'bold'); doc.setFontSize(13); doc.setTextColor(...rgb(r.c.color));
      doc.text(`${clean(r.c.name)}  -  ${pl(r.qty, 'cake')}, ${pl(r.n, 'order')}`, M, y);
      doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(110);
      const priceLine = `${rs(r.c.price)} each${r.c.weight ? ' (' + clean(r.c.weight) + ')' : ''}`;
      const statusLine = `paid ${r.paidN} of ${pl(r.n, 'order')}, given ${r.given} of ${pl(r.qty, 'cake')}`;
      doc.text(admin ? `${priceLine}  |  profit ${rs(r.c.profit)} per cake = ${rs(r.profit)}  |  ${statusLine}` : `${priceLine}  |  ${statusLine}`, M, y + 13);
      doc.setTextColor(20);
      const list = [...r.list].sort((a, b) => (a.no || 0) - (b.no || 0));
      const h = admin ? ['#', 'Name', 'Phone', 'Qty', 'Amount', 'Paid', 'Given'] : ['#', 'Name', 'Qty', 'Paid', 'Given'];
      const body = list.map(o => admin
        ? [o.no ?? '', clean(o.name), clean(o.phone), o.qty, rs((o.qty || 1) * (r.c.price || 0)), o.paid ? ({ cash: 'Cash', gpay: 'GPay' }[o.payMethod] || 'Yes') : '-', o.given ? 'Yes' : '-']
        : [o.no ?? '', clean(o.name), o.qty, o.paid ? 'Yes' : '-', o.given ? 'Yes' : '-']);
      const cs = admin
        ? { 0: { cellWidth: 26 }, 3: { halign: 'right', cellWidth: 34 }, 4: { halign: 'right' }, 5: { halign: 'center' }, 6: { halign: 'center' } }
        : { 0: { cellWidth: 30 }, 2: { halign: 'right', cellWidth: 40 }, 3: { halign: 'center', cellWidth: 55 }, 4: { halign: 'center', cellWidth: 55 } };
      doc.autoTable({
        startY: y + 20, head: [h], body, theme: 'striped', margin: { left: M, right: M },
        styles: { fontSize: 10, cellPadding: 4 }, headStyles: { fillColor: rgb(r.c.color) }, columnStyles: cs,
      });
    }

    const pages = doc.getNumberOfPages();
    for (let i = 1; i <= pages; i++) {
      doc.setPage(i); doc.setFontSize(8); doc.setTextColor(140);
      doc.text('JSOYA Mambra - Cake Challenge', M, H - 20);
      doc.text(`Page ${i} of ${pages}`, W - M, H - 20, { align: 'right' });
    }
    doc.save(filename || `cake-orders-${new Date().toISOString().slice(0, 10)}.pdf`);
  }

  window.buildOrdersPdf = buildOrdersPdf;
})();

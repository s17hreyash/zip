/* Browser print view for 58mm/80mm receipts & KOT. Strictly textContent (no raw HTML). */
(function () {
  const { el, clear, formatPaise, api, channelLabel, paymentStatusLabel, paymentMethodLabel } = window.ZipTest;
  const $ = (id) => document.getElementById(id);

  const params = new URLSearchParams(window.location.search);
  const target = params.get('target') === 'session' ? 'session' : 'order';
  const id = params.get('id') || '';
  const rawType = params.get('type');
  const type = rawType === 'REPRINT_KOT' ? 'REPRINT_KOT' : (rawType === 'KOT' ? 'KOT' : 'RECEIPT');
  const width = params.get('width') === '58' ? 58 : 80;

  $('printNowBtn').addEventListener('click', () => window.print());
  $('closeBtn').addEventListener('click', () => window.close());

  function renderTicket(d) {
    const root = $('ticket');
    clear(root);
    root.className = `print-wrap ${width === 58 ? 'w58' : 'w80'}`;

    // Load dedicated external @page stylesheet (100% compliant with CSP style-src 'self')
    const existingLink = document.getElementById('pageSizeCss');
    if (existingLink) existingLink.remove();
    const linkTag = document.createElement('link');
    linkTag.id = 'pageSizeCss';
    linkTag.rel = 'stylesheet';
    linkTag.href = width === 58 ? '/test/print-58.css' : '/test/print-80.css';
    document.head.appendChild(linkTag);

    if (d.isDuplicate) {
      root.appendChild(el('div', { class: 'print-dup', text: 'DUPLICATE' }));
    }

    if (d.type === 'KOT') {
      const chText = Array.isArray(d.channels) && d.channels.length > 0
        ? d.channels.map(channelLabel).join(' / ')
        : channelLabel(d.channel);
      root.appendChild(el('div', { class: 'print-center', text: 'KITCHEN ORDER TICKET' }));
      root.appendChild(el('div', { class: 'print-center', text: `#${d.orderNumber} (${chText})` }));
      if (d.tableLabel) root.appendChild(el('div', { class: 'print-center', text: `Table: ${d.tableLabel}` }));
      root.appendChild(el('div', { class: 'print-center', text: new Date(d.printedAt).toLocaleString() }));
      root.appendChild(el('div', { class: 'print-line' }));
      for (const it of d.items) {
        root.appendChild(el('div', { class: 'print-row' }, [
          el('strong', { text: `${it.quantity}x ${it.name}` }),
        ]));
        for (const m of it.modifiers || []) {
          root.appendChild(el('div', { text: `  + ${m.optionName}` }));
        }
        if (it.itemNote) root.appendChild(el('div', { text: `  Note: ${it.itemNote}` }));
      }
      if (d.customerNote) {
        root.appendChild(el('div', { class: 'print-line' }));
        root.appendChild(el('div', { text: `Order Note: ${d.customerNote}` }));
      }
      return;
    }

    root.appendChild(el('div', { class: 'print-center', text: d.cafe.name }));
    if (d.cafe.address) root.appendChild(el('div', { class: 'print-center', text: d.cafe.address }));
    if (d.cafe.phone) root.appendChild(el('div', { class: 'print-center', text: d.cafe.phone }));
    root.appendChild(el('div', { class: 'print-notice', text: d.billNotice }));

    root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: 'Order:' }), el('span', { text: `#${d.orderNumber}` })]));
    const recChText = Array.isArray(d.channels) && d.channels.length > 0
      ? d.channels.map(channelLabel).join(' / ')
      : channelLabel(d.channel);
    if (recChText) root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: 'Type:' }), el('span', { text: recChText })]));
    if (d.tableLabel) root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: 'Table:' }), el('span', { text: d.tableLabel })]));
    if (d.invoiceNumber) root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: 'Bill No:' }), el('span', { text: d.invoiceNumber })]));
    root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: 'Date:' }), el('span', { text: new Date(d.issuedAt).toLocaleString() })]));
    root.appendChild(el('div', { class: 'print-line' }));

    for (const it of d.items) {
      root.appendChild(el('div', { class: 'print-row' }, [
        el('span', { text: `${it.quantity}x ${it.name}` }),
        el('span', { text: formatPaise(it.lineTotalPaise) }),
      ]));
      for (const m of it.modifiers || []) {
        root.appendChild(el('div', { text: `  + ${m.optionName}` }));
      }
      if (it.itemNote) root.appendChild(el('div', { text: `  Note: ${it.itemNote}` }));
    }

    root.appendChild(el('div', { class: 'print-line' }));
    root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: 'Subtotal' }), el('span', { text: formatPaise(d.subtotalPaise) })]));
    if (d.discountPaise > 0) root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: 'Discount' }), el('span', { text: `-${formatPaise(d.discountPaise)}` })]));
    if (d.taxTotalPaise > 0) {
      root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: 'CGST' }), el('span', { text: formatPaise(d.cgstPaise) })]));
      root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: 'SGST' }), el('span', { text: formatPaise(d.sgstPaise) })]));
    }
    root.appendChild(el('div', { class: 'print-row' }, [el('strong', { text: 'TOTAL' }), el('strong', { text: formatPaise(d.totalPaise) })]));
    root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: 'Status:' }), el('span', { text: paymentStatusLabel(d.paymentStatus) })]));

    if (d.payments && d.payments.length > 0) {
      root.appendChild(el('div', { class: 'print-line' }));
      for (const p of d.payments) {
        root.appendChild(el('div', { class: 'print-row' }, [el('span', { text: `${paymentMethodLabel(p.method)} (${paymentStatusLabel(p.status)})` }), el('span', { text: formatPaise(p.amountPaise) })]));
      }
    }
    if (d.customerNote) {
      root.appendChild(el('div', { class: 'print-line' }));
      root.appendChild(el('div', { text: `Note: ${d.customerNote}` }));
    }
    root.appendChild(el('div', { class: 'print-center', text: 'Thank you!' }));
  }

  async function run() {
    if (!id) {
      $('printStatus').textContent = 'Missing order/session id.';
      return;
    }
    const url = target === 'session'
      ? (type === 'REPRINT_KOT'
          ? `/api/v1/staff/table-sessions/${encodeURIComponent(id)}/reprint-last-kot`
          : (type === 'KOT'
              ? `/api/v1/staff/table-sessions/${encodeURIComponent(id)}/print-kot`
              : `/api/v1/staff/table-sessions/${encodeURIComponent(id)}/print`))
      : `/api/v1/staff/orders/${encodeURIComponent(id)}/print`;
    const body = target === 'session' ? { paperWidthMm: width } : { type: type === 'REPRINT_KOT' ? 'KOT' : type, paperWidthMm: width };
    const data = await api(url, { method: 'POST', body });
    renderTicket(data);
    $('printStatus').textContent = data.isDuplicate ? 'DUPLICATE copy ready (audit logged).' : 'Ticket ready.';
    if (params.get('autoPrint') === '1') {
      setTimeout(() => window.print(), 200);
    }
  }

  run().catch((e) => {
    $('printStatus').textContent = e.message;
  });
})();

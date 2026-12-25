(function () {
  const { el, clear, formatPaise, uuid, api, showStatus } = window.ZipTest;
  const $ = (id) => document.getElementById(id);

  let currentCafeSlug = '';
  let cachedCategories = [];

  function todayLocal() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  $('dayEndDate').value = todayLocal();

  function parseRupeesToPaise(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) throw new Error('Enter a positive rupee amount.');
    return Math.round(num * 100);
  }

  async function refreshTableSessions() {
    const unpaidOnly = $('unpaidOnlyToggle').checked;
    const data = await api(`/api/v1/staff/table-sessions?unpaidOnly=${unpaidOnly ? 'true' : 'false'}`);
    const box = $('tableSessionsBox');
    clear(box);
    const list = data.sessions || [];
    if (list.length === 0) {
      box.textContent = unpaidOnly ? 'No unpaid table bills right now.' : 'No table sessions found.';
      return;
    }
    for (const s of list) {
      const amtInput = el('input', { type: 'number', step: '0.01', min: '0', placeholder: 'Rs amount', value: s.remainingPaise > 0 ? (s.remainingPaise / 100).toFixed(2) : '' });
      const methodSel = el('select', {}, [el('option', { value: 'CASH', text: 'CASH' }), el('option', { value: 'UPI', text: 'UPI' })]);
      const card = el('div', { class: 'card' }, [
        el('div', {}, [
          el('strong', { text: `Table ${s.tableLabel} ` }),
          el('span', { class: 'badge', text: s.paymentStatus }),
          s.closedAt ? el('span', { class: 'badge', text: `CLOSED (${s.closedReason || 'closed'})` }) : el('span', { class: 'badge', text: 'OPEN' }),
          s.invoice ? el('span', { class: 'badge', text: `Invoice ${s.invoice.invoiceNumber}` }) : null,
        ]),
        el('div', { class: 'muted', text: `Orders: ${s.orders.map((o) => '#' + o.orderNumber).join(', ') || 'none'} | Total ${formatPaise(s.totalPaise)} | Paid ${formatPaise(s.paidPaise)} | Discount ${formatPaise(s.discountPaise)} | Remaining ${formatPaise(s.remainingPaise)}` }),
        el('div', { class: 'row' }, [
          methodSel,
          amtInput,
          el('button', {
            class: 'primary',
            text: 'Record Payment',
            onclick: async () => {
              try {
                await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/payments`, {
                  method: 'POST',
                  headers: { 'Idempotency-Key': uuid() },
                  body: { method: methodSel.value, amountPaise: parseRupeesToPaise(amtInput.value) },
                });
                showStatus($('status'), `Payment recorded for Table ${s.tableLabel}.`, 'ok');
                await refreshAll();
              } catch (e) { showStatus($('status'), e.message, 'err'); }
            },
          }),
          el('button', {
            text: 'Issue Bill',
            onclick: async () => {
              try {
                const res = await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/bill`, {
                  method: 'POST',
                  headers: { 'Idempotency-Key': uuid() },
                  body: { deviceId: $('deviceSelect').value || undefined },
                });
                showStatus($('status'), `Issued invoice ${res.invoice.invoiceNumber}`, 'ok');
                await refreshAll();
              } catch (e) { showStatus($('status'), e.message, 'err'); }
            },
          }),
          el('button', {
            text: 'Discount (10%)',
            onclick: async () => {
              try {
                const reason = window.prompt('Discount reason:') || '';
                await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/discount`, {
                  method: 'POST',
                  body: { discountType: 'PERCENT_BPS', discountValue: 1000, reason },
                });
                showStatus($('status'), '10% discount applied.', 'ok');
                await refreshAll();
              } catch (e) { showStatus($('status'), e.message, 'err'); }
            },
          }),
          el('button', {
            class: 'danger',
            text: 'Waive',
            onclick: async () => {
              try {
                const reason = window.prompt('Waive reason (Manager/Owner only):') || '';
                await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/waive`, { method: 'POST', body: { reason } });
                showStatus($('status'), 'Balance waived.', 'ok');
                await refreshAll();
              } catch (e) { showStatus($('status'), e.message, 'err'); }
            },
          }),
          el('button', {
            text: 'UPI Link',
            onclick: async () => {
              try {
                const qr = await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/upi-qr`);
                showStatus($('status'), `UPI (${formatPaise(qr.amountPaise)}): ${qr.qrPayload}`, 'ok');
              } catch (e) { showStatus($('status'), e.message, 'err'); }
            },
          }),
        ]),
      ]);
      box.appendChild(card);
    }
  }

  async function refreshOrders() {
    const data = await api('/api/v1/staff/orders');
    const box = $('ordersBox');
    clear(box);
    const list = data.orders || [];
    if (list.length === 0) {
      box.textContent = 'No orders yet.';
      return;
    }
    for (const o of list.slice(0, 30)) {
      const amtInput = el('input', { type: 'number', step: '0.01', min: '0', placeholder: 'Rs', value: (o.totalPaise / 100).toFixed(2) });
      const methodSel = el('select', {}, [el('option', { value: 'CASH', text: 'CASH' }), el('option', { value: 'UPI', text: 'UPI' })]);
      const card = el('div', { class: 'card' }, [
        el('div', {}, [
          el('strong', { text: `#${o.orderNumber} ` }),
          el('span', { class: 'badge', text: o.channel }),
          el('span', { class: 'badge', text: o.orderStatus }),
          el('span', { class: 'badge', text: o.paymentStatus }),
          o.tableLabel ? el('span', { class: 'badge', text: `Table ${o.tableLabel}` }) : null,
        ]),
        el('div', { class: 'muted', text: `${formatPaise(o.totalPaise)}${o.customerName ? ' · ' + o.customerName : ''}${o.customerPhone ? ' · ' + o.customerPhone : ''}` }),
        el('div', { class: 'row' }, [
          methodSel,
          amtInput,
          el('button', {
            class: 'primary',
            text: 'Pay',
            onclick: async () => {
              try {
                await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/payments`, {
                  method: 'POST',
                  headers: { 'Idempotency-Key': uuid() },
                  body: { method: methodSel.value, amountPaise: parseRupeesToPaise(amtInput.value) },
                });
                showStatus($('status'), `Payment recorded for #${o.orderNumber}.`, 'ok');
                await refreshAll();
              } catch (e) { showStatus($('status'), e.message, 'err'); }
            },
          }),
          el('button', {
            text: 'Invoice',
            onclick: async () => {
              try {
                const res = await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/invoice`, {
                  method: 'POST',
                  body: { deviceId: $('deviceSelect').value || undefined },
                });
                showStatus($('status'), `Invoice ${res.invoice.invoiceNumber}`, 'ok');
                await refreshAll();
              } catch (e) { showStatus($('status'), e.message, 'err'); }
            },
          }),
          el('button', {
            text: 'Complete',
            onclick: async () => {
              try {
                await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/complete`, { method: 'POST' });
                await refreshAll();
              } catch (e) { showStatus($('status'), e.message, 'err'); }
            },
          }),
          el('button', {
            class: 'danger',
            text: 'Waive',
            onclick: async () => {
              try {
                const reason = window.prompt('Waive reason:') || '';
                await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/waive`, { method: 'POST', body: { reason } });
                await refreshAll();
              } catch (e) { showStatus($('status'), e.message, 'err'); }
            },
          }),
          el('button', {
            text: 'UPI Link',
            onclick: async () => {
              try {
                const qr = await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/upi-qr`);
                showStatus($('status'), `UPI (${formatPaise(qr.amountPaise)}): ${qr.qrPayload}`, 'ok');
              } catch (e) { showStatus($('status'), e.message, 'err'); }
            },
          }),
        ]),
      ]);
      box.appendChild(card);
    }
  }

  async function refreshWalkInMenu() {
    if (!currentCafeSlug) return;
    const data = await api(`/api/v1/public/${encodeURIComponent(currentCafeSlug)}/menu`);
    const box = $('menuBox');
    clear(box);
    const items = (data && data.menu && data.menu.items) || [];
    const liveAvail = (data && data.liveAvailability) || {};
    if (items.length === 0) {
      box.textContent = 'No published items yet. Use Quick Setup below.';
      return;
    }
    const row = el('div', { class: 'row' });
    for (const it of items) {
      const avail = liveAvail[it.id] !== undefined ? liveAvail[it.id] : it.isAvailable;
      if (!avail) continue;
      row.appendChild(
        el('button', {
          text: `+ ${it.name} (${formatPaise(it.basePricePaise)})`,
          onclick: async () => {
            try {
              const ord = await api('/api/v1/staff/orders', {
                method: 'POST',
                headers: { 'Idempotency-Key': uuid() },
                body: {
                  deviceId: $('deviceSelect').value || undefined,
                  customerPhone: $('walkPhone').value.trim() || undefined,
                  customerName: $('walkName').value.trim() || undefined,
                  items: [{ menuItemId: it.id, quantity: 1, modifierOptionIds: [] }],
                },
              });
              showStatus($('status'), `Counter order #${ord.orderNumber} created.`, 'ok');
              await refreshAll();
            } catch (e) { showStatus($('status'), e.message, 'err'); }
          },
        }),
      );
    }
    box.appendChild(row);
  }

  async function refreshDevicesAndCategories() {
    const [devs, snap] = await Promise.all([
      api('/api/v1/staff/devices'),
      api('/api/v1/staff/menu/categories').catch(() => ({ categories: [] })),
    ]);
    const sel = $('deviceSelect');
    const prevDev = sel.value;
    clear(sel);
    for (const d of devs.devices || []) {
      if (d.status === 'ACTIVE') sel.appendChild(el('option', { value: d.id, text: `${d.label} (${d.deviceCode})` }));
    }
    if (prevDev) sel.value = prevDev;

    cachedCategories = snap.categories || [];
    const catSel = $('setupCatSelect');
    clear(catSel);
    for (const c of cachedCategories) {
      catSel.appendChild(el('option', { value: c.id, text: c.name }));
    }
  }

  async function refreshAll() {
    await refreshDevicesAndCategories();
    await Promise.all([refreshTableSessions(), refreshOrders(), refreshWalkInMenu()]);
  }

  async function onAuthenticated(me) {
    $('loginSection').classList.add('hidden');
    $('appSection').classList.remove('hidden');
    $('staffWho').textContent = `${me.user.fullName} (${me.role || 'STAFF'})`;
    const cafeData = await api('/api/v1/staff/cafe');
    currentCafeSlug = cafeData.cafe.slug;
    await refreshAll();
  }

  $('loginBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/auth/staff/login', { method: 'POST', body: { identifier: $('loginEmail').value.trim(), password: $('loginPass').value } });
      const me = await api('/api/v1/auth/staff/me');
      await onAuthenticated(me);
      showStatus($('status'), 'Signed in.', 'ok');
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('refreshAllBtn').addEventListener('click', () => refreshAll().catch((e) => showStatus($('status'), e.message, 'err')));
  $('refreshTablesBtn').addEventListener('click', () => refreshTableSessions().catch((e) => showStatus($('status'), e.message, 'err')));
  $('unpaidOnlyToggle').addEventListener('change', () => refreshTableSessions().catch((e) => showStatus($('status'), e.message, 'err')));

  $('previewDayEndBtn').addEventListener('click', async () => {
    try {
      const d = await api(`/api/v1/staff/day-end/${encodeURIComponent($('dayEndDate').value)}`);
      const box = $('dayEndPreviewBox');
      clear(box);
      box.className = 'card';
      box.appendChild(el('div', { text: `Status: ${d.status} | Sales: ${formatPaise(d.totalSalesPaise)} | Tax: ${formatPaise(d.totalTaxPaise)}` }));
      box.appendChild(el('div', { text: `Expected Cash: ${formatPaise(d.expectedCashPaise)} | Expected UPI: ${formatPaise(d.expectedUpiPaise)} | Refunds: ${formatPaise(d.totalRefundsPaise)} | Waived: ${formatPaise(d.totalWaivedPaise)}` }));
      box.appendChild(el('div', { text: `Open orders: ${d.unclosedOrdersCount} | Unsettled sessions: ${d.unsettledSessionsCount} | Unacked mismatches: ${d.unacknowledgedMismatchCount}` }));
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('closeDayEndBtn').addEventListener('click', async () => {
    try {
      const countedPaise = Math.round(Number($('countedCashRs').value || 0) * 100);
      const res = await api(`/api/v1/staff/day-end/${encodeURIComponent($('dayEndDate').value)}/close`, {
        method: 'POST',
        body: {
          countedCashPaise: countedPaise,
          overrideReason: $('overrideReason').value.trim() || null,
        },
      });
      showStatus($('status'), `Day-end closed! Variance: ${formatPaise(res.cashVariancePaise)}`, 'ok');
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('addDevBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/staff/devices', {
        method: 'POST',
        body: {
          deviceCode: $('setupDevCode').value.trim().toUpperCase(),
          label: $('setupDevLabel').value.trim(),
          deviceType: 'SHARED_POS_KITCHEN',
          osPlatform: 'windows',
        },
      });
      showStatus($('status'), 'Device registered.', 'ok');
      await refreshDevicesAndCategories();
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('addTblBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/v1/staff/tables', { method: 'POST', body: { tableLabel: $('setupTblLabel').value.trim() } });
      const qrBox = $('tblQrResult');
      clear(qrBox);
      const url = `${window.location.origin}/test/customer?cafe=${encodeURIComponent(currentCafeSlug)}&table=${encodeURIComponent(res.qrToken)}`;
      qrBox.appendChild(el('a', { href: url, text: url }));
      showStatus($('status'), `Table ${res.tableLabel} created.`, 'ok');
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('saveUpiBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/staff/cafe/upi', { method: 'PATCH', body: { upiId: $('setupUpiId').value.trim(), upiPayeeName: $('setupUpiName').value.trim() } });
      showStatus($('status'), 'UPI settings saved.', 'ok');
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('addCatBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/staff/menu/categories', { method: 'POST', body: { name: $('setupCatName').value.trim() } });
      showStatus($('status'), 'Category added.', 'ok');
      await refreshDevicesAndCategories();
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('addItemBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/staff/menu/items', {
        method: 'POST',
        body: {
          categoryId: $('setupCatSelect').value,
          name: $('setupItemName').value.trim(),
          basePricePaise: parseRupeesToPaise($('setupItemRs').value),
          prepTimeMin: 3,
        },
      });
      showStatus($('status'), 'Item added (click Publish Menu to make it live).', 'ok');
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('publishMenuBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/v1/staff/menu/publish', { method: 'POST' });
      showStatus($('status'), `Menu v${res.versionNumber} published!`, 'ok');
      await refreshWalkInMenu();
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('logoutBtn').addEventListener('click', async () => {
    await api('/api/v1/auth/staff/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  });

  api('/api/v1/auth/staff/me').then(onAuthenticated).catch(() => {});
})();

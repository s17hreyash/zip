(function () {
  const { el, clear, formatPaise, uuid, api, showStatus } = window.ZipTest;
  const $ = (id) => document.getElementById(id);

  let currentCafeSlug = '';
  let menuSnapshot = { items: [], modifierGroups: [] };
  let liveAvail = {};
  let cart = []; // { menuItemId, name, unitPaise, quantity, modifierOptionIds, modifierLabels, itemNote }
  let selectedTableId = null;
  let pendingCartKey = uuid();

  function todayLocal() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  $('dayEndDate').value = todayLocal();

  function selectedWidth() {
    return $('paperWidthSelect').value === '58' ? 58 : 80;
  }

  function openPrint(target, id, type) {
    const w = selectedWidth();
    const url = `/test/print?target=${encodeURIComponent(target)}&id=${encodeURIComponent(id)}&type=${encodeURIComponent(type)}&width=${w}&autoPrint=1`;
    window.open(url, '_blank', 'noopener,width=420,height=640');
  }

  function showPostActionPrint(label, target, id, showKot) {
    const bar = $('postActionBar');
    clear(bar);
    bar.className = 'ok row';
    bar.appendChild(el('strong', { text: label }));
    bar.appendChild(el('button', { class: 'primary', text: `Print Receipt (${selectedWidth()}mm)`, onclick: () => openPrint(target, id, 'RECEIPT') }));
    if (showKot) {
      bar.appendChild(el('button', { text: `Print KOT (${selectedWidth()}mm)`, onclick: () => openPrint('order', id, 'KOT') }));
    }
    bar.appendChild(el('button', { text: 'Dismiss', onclick: () => { bar.className = 'hidden'; } }));
  }

  function parseRupeesToPaise(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) throw new Error('Enter a positive rupee amount.');
    return Math.round(num * 100);
  }

  function withBusy(btn, fn) {
    return async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        await fn();
      } catch (e) {
        showStatus($('status'), e.message, 'err');
      } finally {
        btn.disabled = false;
      }
    };
  }

  // --- Cart ---
  function renderCart() {
    const box = $('cartBox');
    clear(box);
    if (cart.length === 0) {
      box.textContent = 'Cart is empty. Tap items to add.';
      $('cartTotal').textContent = '';
      return;
    }
    let total = 0;
    for (let i = 0; i < cart.length; i++) {
      const c = cart[i];
      total += c.unitPaise * c.quantity;
      box.appendChild(el('div', { class: 'row' }, [
        el('span', { text: `${c.name}${c.modifierLabels.length ? ' (' + c.modifierLabels.join(', ') + ')' : ''} — ${formatPaise(c.unitPaise * c.quantity)}` }),
        el('button', { text: '-', onclick: () => { if (c.quantity > 1) c.quantity -= 1; else cart.splice(i, 1); renderCart(); } }),
        el('strong', { text: String(c.quantity) }),
        el('button', { text: '+', onclick: () => { c.quantity += 1; renderCart(); } }),
      ]));
    }
    $('cartTotal').textContent = `Est. Subtotal: ${formatPaise(total)} (final total & tax computed by server)`;
  }

  function addItemToCart(item, selectedOptions, itemNote) {
    const optIds = selectedOptions.map((o) => o.id).sort();
    const key = `${item.id}:${optIds.join(',')}:${itemNote || ''}`;
    const existing = cart.find((c) => `${c.menuItemId}:${c.modifierOptionIds.join(',')}:${c.itemNote || ''}` === key);
    if (existing) {
      existing.quantity += 1;
    } else {
      const modSum = selectedOptions.reduce((s, o) => s + o.priceDeltaPaise, 0);
      cart.push({
        menuItemId: item.id,
        name: item.name,
        unitPaise: item.basePricePaise + modSum,
        quantity: 1,
        modifierOptionIds: optIds,
        modifierLabels: selectedOptions.map((o) => o.name),
        itemNote: itemNote || '',
      });
    }
    pendingCartKey = uuid();
    renderCart();
  }

  function openModifierPicker(item) {
    const picker = $('modifierPicker');
    clear(picker);
    picker.className = 'card';
    picker.appendChild(el('h3', { text: `Customize ${item.name}` }));

    const selectedByGroup = new Map();
    const groupMap = new Map((menuSnapshot.modifierGroups || []).map((g) => [g.id, g]));
    for (const gid of item.modifierGroupIds || []) {
      const grp = groupMap.get(gid);
      if (!grp) continue;
      picker.appendChild(el('div', { class: 'muted', text: `${grp.name} (choose ${grp.minSelect}-${grp.maxSelect})` }));
      const row = el('div', { class: 'row' });
      for (const opt of grp.options || []) {
        if (!opt.isAvailable) continue;
        const cb = el('input', { type: 'checkbox' });
        cb.addEventListener('change', () => {
          const arr = selectedByGroup.get(gid) || [];
          if (cb.checked) arr.push(opt);
          else {
            const idx = arr.findIndex((x) => x.id === opt.id);
            if (idx >= 0) arr.splice(idx, 1);
          }
          selectedByGroup.set(gid, arr);
        });
        row.appendChild(el('label', {}, [cb, ` ${opt.name}${opt.priceDeltaPaise > 0 ? ' (+' + formatPaise(opt.priceDeltaPaise) + ')' : ''}`]));
      }
      picker.appendChild(row);
    }
    const noteInput = el('input', { placeholder: 'Item note (optional)' });
    picker.appendChild(el('div', { class: 'row' }, [
      noteInput,
      el('button', {
        class: 'primary',
        text: 'Add to cart',
        onclick: () => {
          const opts = [...selectedByGroup.values()].flat();
          addItemToCart(item, opts, noteInput.value.trim());
          picker.className = 'hidden';
        },
      }),
      el('button', { text: 'Cancel', onclick: () => { picker.className = 'hidden'; } }),
    ]));
  }

  async function refreshMenu() {
    if (!currentCafeSlug) return;
    const data = await api(`/api/v1/public/${encodeURIComponent(currentCafeSlug)}/menu`);
    menuSnapshot = data.menu || { items: [], modifierGroups: [] };
    liveAvail = data.liveAvailability || {};
    const box = $('menuBox');
    clear(box);
    const items = menuSnapshot.items || [];
    if (items.length === 0) {
      box.textContent = 'No published items yet. Open Setup to add items and publish.';
      return;
    }
    for (const it of items) {
      const avail = liveAvail[it.id] !== undefined ? liveAvail[it.id] : it.isAvailable;
      if (!avail) continue;
      const hasMods = Array.isArray(it.modifierGroupIds) && it.modifierGroupIds.length > 0;
      box.appendChild(el('button', {
        class: 'menu-btn',
        text: `${it.name} — ${formatPaise(it.basePricePaise)}${hasMods ? ' [+ options]' : ''}`,
        onclick: () => (hasMods ? openModifierPicker(it) : addItemToCart(it, [], '')),
      }));
    }
  }

  async function submitCart(mode) {
    if (cart.length === 0) throw new Error('Cart is empty.');
    if (mode === 'UPI' && !$('cartUpiConfirm').checked) {
      throw new Error('Tick "UPI money arrived" before settling by UPI.');
    }
    const order = await api('/api/v1/staff/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': pendingCartKey },
      body: {
        deviceId: $('deviceSelect').value || undefined,
        customerPhone: $('walkPhone').value.trim() || undefined,
        customerName: $('walkName').value.trim() || undefined,
        items: cart.map((c) => ({
          menuItemId: c.menuItemId,
          quantity: c.quantity,
          modifierOptionIds: c.modifierOptionIds,
          ...(c.itemNote ? { itemNote: c.itemNote } : {}),
        })),
      },
    });
    const orderId = order.orderId;
    if (mode === 'KITCHEN') {
      cart = [];
      $('cartUpiConfirm').checked = false;
      pendingCartKey = uuid();
      renderCart();
      showPostActionPrint(`Sent #${order.orderNumber} to kitchen!`, 'order', orderId, true);
      await refreshAll();
      return;
    }
    const settled = await api(`/api/v1/staff/orders/${encodeURIComponent(orderId)}/settle`, {
      method: 'POST',
      headers: { 'Idempotency-Key': uuid() },
      body: {
        method: mode,
        upiConfirmed: mode === 'UPI' ? true : undefined,
        deviceId: $('deviceSelect').value || undefined,
      },
    });
    cart = [];
    $('cartUpiConfirm').checked = false;
    pendingCartKey = uuid();
    renderCart();
    showPostActionPrint(
      `Settled #${order.orderNumber} (${settled.invoice ? settled.invoice.invoiceNumber : mode}) — stays in kitchen until Ready.`,
      'order',
      orderId,
      true,
    );
    await refreshAll();
  }

  // --- Table Grid ---
  function renderSessionActions(s) {
    const settleKeyCash = uuid();
    const settleKeyUpi = uuid();
    const upiCb = el('input', { type: 'checkbox' });
    const btnCash = el('button', { class: 'big primary', text: `Cash (${formatPaise(s.remainingPaise)})` });
    const btnUpi = el('button', { class: 'big', text: 'UPI received' });
    btnCash.addEventListener('click', withBusy(btnCash, async () => {
      const res = await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/settle`, {
        method: 'POST',
        headers: { 'Idempotency-Key': settleKeyCash },
        body: { method: 'CASH', deviceId: $('deviceSelect').value || undefined },
      });
      showPostActionPrint(`Table ${s.tableLabel} settled!`, 'session', s.id, false);
      await refreshAll();
      if (res.invoice) showStatus($('status'), `Invoice ${res.invoice.invoiceNumber} issued.`, 'ok');
    }));
    btnUpi.addEventListener('click', withBusy(btnUpi, async () => {
      if (!upiCb.checked) throw new Error('Tick "Money arrived" to confirm UPI.');
      const res = await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/settle`, {
        method: 'POST',
        headers: { 'Idempotency-Key': settleKeyUpi },
        body: { method: 'UPI', upiConfirmed: true, deviceId: $('deviceSelect').value || undefined },
      });
      showPostActionPrint(`Table ${s.tableLabel} settled (UPI)!`, 'session', s.id, false);
      await refreshAll();
      if (res.invoice) showStatus($('status'), `Invoice ${res.invoice.invoiceNumber} issued.`, 'ok');
    }));

    const splitAmt = el('input', { type: 'number', step: '0.01', placeholder: 'Split Rs' });
    const splitMethod = el('select', {}, [el('option', { value: 'CASH', text: 'CASH' }), el('option', { value: 'UPI', text: 'UPI' })]);
    const splitBtn = el('button', { text: 'Add split payment' });
    splitBtn.addEventListener('click', withBusy(splitBtn, async () => {
      await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/settle`, {
        method: 'POST',
        headers: { 'Idempotency-Key': uuid() },
        body: {
          method: splitMethod.value,
          upiConfirmed: splitMethod.value === 'UPI' ? true : undefined,
          amountPaise: parseRupeesToPaise(splitAmt.value),
          deviceId: $('deviceSelect').value || undefined,
        },
      });
      await refreshAll();
    }));

    const more = el('details', { class: 'more-box' }, [
      el('summary', { text: 'More (split, discount, waive, print)' }),
      el('div', { class: 'row' }, [splitMethod, splitAmt, splitBtn]),
      el('div', { class: 'row' }, [
        el('button', { text: 'Discount (10%)', onclick: async () => {
          try {
            const reason = window.prompt('Discount reason:') || '';
            await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/discount`, { method: 'POST', body: { discountType: 'PERCENT_BPS', discountValue: 1000, reason } });
            await refreshAll();
          } catch (e) { showStatus($('status'), e.message, 'err'); }
        } }),
        el('button', { class: 'danger', text: 'Waive', onclick: async () => {
          try {
            const reason = window.prompt('Waive reason (Manager/Owner only):') || '';
            await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/waive`, { method: 'POST', body: { reason } });
            await refreshAll();
          } catch (e) { showStatus($('status'), e.message, 'err'); }
        } }),
        el('button', { text: 'Print Receipt', onclick: () => openPrint('session', s.id, 'RECEIPT') }),
        el('button', { text: 'UPI Link', onclick: async () => {
          try {
            const qr = await api(`/api/v1/staff/table-sessions/${encodeURIComponent(s.id)}/upi-qr`);
            showStatus($('status'), `UPI (${formatPaise(qr.amountPaise)}): ${qr.qrPayload}`, 'ok');
          } catch (e) { showStatus($('status'), e.message, 'err'); }
        } }),
      ]),
    ]);

    return el('div', { class: 'card' }, [
      el('div', {}, [
        el('strong', { text: s.closedAt ? `Closed Bill (${s.closedReason || 'closed'}) ` : 'Open Session ' }),
        el('span', { class: `badge ${s.paymentStatus === 'PAID' ? 'paid' : 'unpaid'}`, text: s.paymentStatus }),
        s.invoice ? el('span', { class: 'badge', text: s.invoice.invoiceNumber }) : null,
      ]),
      el('div', { class: 'muted', text: `Orders: ${s.orders.map((o) => '#' + o.orderNumber + ' (' + o.orderStatus + ')').join(', ')} | Total ${formatPaise(s.totalPaise)} | Paid ${formatPaise(s.paidPaise)} | Remaining ${formatPaise(s.remainingPaise)}` }),
      s.remainingPaise > 0 ? el('div', { class: 'row' }, [btnCash, el('label', {}, [upiCb, ' Money arrived']), btnUpi]) : null,
      more,
    ]);
  }

  async function refreshTables() {
    const data = await api('/api/v1/staff/tables/overview');
    const grid = $('tableGrid');
    const detail = $('tableDetailBox');
    clear(grid);
    const tables = data.tables || [];
    if (tables.length === 0) {
      grid.appendChild(el('div', { class: 'muted', text: 'No tables yet. Open Setup to add tables.' }));
      detail.className = 'hidden';
      return;
    }

    for (const t of tables) {
      const tile = el('button', {
        class: `table-tile ${t.state.toLowerCase()}`,
        onclick: () => {
          selectedTableId = t.id;
          refreshTables().catch(() => {});
        },
      }, [
        el('div', {}, [el('strong', { text: `Table ${t.tableLabel}` })]),
        el('div', { class: 'muted', text: t.state }),
        t.totalUnpaidPaise > 0 ? el('div', { text: formatPaise(t.totalUnpaidPaise) }) : null,
      ]);
      grid.appendChild(tile);
    }

    const picked = tables.find((t) => t.id === selectedTableId);
    if (!picked) {
      detail.className = 'hidden';
      return;
    }
    clear(detail);
    detail.className = 'card';
    detail.appendChild(el('h3', { text: `Table ${picked.tableLabel} — ${picked.state}` }));
    const list = [];
    if (picked.activeSession) list.push(picked.activeSession);
    for (const us of picked.unpaidSessions || []) {
      if (!list.some((x) => x.id === us.id)) list.push(us);
    }
    if (list.length === 0) {
      detail.appendChild(el('div', { class: 'muted', text: 'Table is free — no active or unpaid bills.' }));
    } else {
      for (const s of list) detail.appendChild(renderSessionActions(s));
    }
  }

  // --- Orders List (One Big Next Action, Rare Actions Behind "More") ---
  function renderOrderCard(o) {
    const primaryRow = el('div', { class: 'row' });
    const addBig = (label, cls, fn) => {
      const b = el('button', { class: `big ${cls || ''}`, text: label });
      b.addEventListener('click', withBusy(b, fn));
      primaryRow.appendChild(b);
    };

    const isUnpaid = ['UNPAID', 'PARTIALLY_PAID', 'PENDING_VERIFICATION', 'FAILED'].includes(o.paymentStatus);
    const isDineIn = Boolean(o.tableLabel);

    if (o.orderStatus === 'PENDING_ACK') {
      addBig('ACK Order', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/ack`, { method: 'POST', body: { deviceId: $('deviceSelect').value || undefined } });
        await refreshAll();
      });
    } else if (o.orderStatus === 'PENDING_ACCEPTANCE') {
      addBig('Accept Order', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/accept`, { method: 'POST' });
        await refreshAll();
      });
    } else if (o.orderStatus === 'PREPARING') {
      addBig('READY', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/ready`, { method: 'POST' });
        await refreshAll();
      });
    } else if (!isDineIn && isUnpaid && o.orderStatus !== 'CANCELLED' && o.orderStatus !== 'REJECTED' && o.orderStatus !== 'EXPIRED') {
      const cashKey = uuid();
      const upiKey = uuid();
      const upiCb = el('input', { type: 'checkbox' });
      addBig(`Cash (${formatPaise(o.totalPaise)})`, 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/settle`, {
          method: 'POST',
          headers: { 'Idempotency-Key': cashKey },
          body: { method: 'CASH', deviceId: $('deviceSelect').value || undefined },
        });
        showPostActionPrint(`Settled #${o.orderNumber}!`, 'order', o.orderId, true);
        await refreshAll();
      });
      primaryRow.appendChild(el('label', {}, [upiCb, ' UPI arrived']));
      addBig('UPI received', '', async () => {
        if (!upiCb.checked) throw new Error('Tick "UPI arrived" first.');
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/settle`, {
          method: 'POST',
          headers: { 'Idempotency-Key': upiKey },
          body: { method: 'UPI', upiConfirmed: true, deviceId: $('deviceSelect').value || undefined },
        });
        showPostActionPrint(`Settled #${o.orderNumber} (UPI)!`, 'order', o.orderId, true);
        await refreshAll();
      });
    } else if (o.orderStatus === 'READY') {
      addBig('Complete', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/complete`, { method: 'POST' });
        await refreshAll();
      });
    }

    const splitAmt = el('input', { type: 'number', step: '0.01', placeholder: 'Split Rs' });
    const splitMethod = el('select', {}, [el('option', { value: 'CASH', text: 'CASH' }), el('option', { value: 'UPI', text: 'UPI' })]);
    const more = el('details', { class: 'more-box' }, [
      el('summary', { text: 'More' }),
      el('div', { class: 'row' }, [
        el('button', { text: `Print Receipt (${selectedWidth()}mm)`, onclick: () => openPrint('order', o.orderId, 'RECEIPT') }),
        el('button', { text: `Print KOT (${selectedWidth()}mm)`, onclick: () => openPrint('order', o.orderId, 'KOT') }),
      ]),
      !isDineIn ? el('div', { class: 'row' }, [
        splitMethod,
        splitAmt,
        el('button', { text: 'Split pay', onclick: async () => {
          try {
            await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/settle`, {
              method: 'POST',
              headers: { 'Idempotency-Key': uuid() },
              body: {
                method: splitMethod.value,
                upiConfirmed: splitMethod.value === 'UPI' ? true : undefined,
                amountPaise: parseRupeesToPaise(splitAmt.value),
                deviceId: $('deviceSelect').value || undefined,
              },
            });
            await refreshAll();
          } catch (e) { showStatus($('status'), e.message, 'err'); }
        } }),
        el('button', { text: 'Discount (10%)', onclick: async () => {
          try {
            const reason = window.prompt('Discount reason:') || '';
            await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/discount`, { method: 'POST', body: { discountType: 'PERCENT_BPS', discountValue: 1000, reason } });
            await refreshAll();
          } catch (e) { showStatus($('status'), e.message, 'err'); }
        } }),
        el('button', { class: 'danger', text: 'Waive', onclick: async () => {
          try {
            const reason = window.prompt('Waive reason (Manager/Owner only):') || '';
            await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/waive`, { method: 'POST', body: { reason } });
            await refreshAll();
          } catch (e) { showStatus($('status'), e.message, 'err'); }
        } }),
      ]) : el('div', { class: 'muted', text: 'Dine-in order — settle/discount/waive from Tables grid above.' }),
    ]);

    return el('div', { class: 'card' }, [
      el('div', {}, [
        el('strong', { text: `#${o.orderNumber} ` }),
        el('span', { class: 'badge', text: o.channel }),
        el('span', { class: 'badge running', text: o.orderStatus }),
        el('span', { class: `badge ${o.paymentStatus === 'PAID' ? 'paid' : 'unpaid'}`, text: o.paymentStatus }),
        o.tableLabel ? el('span', { class: 'badge', text: `Table ${o.tableLabel}` }) : null,
      ]),
      el('div', { class: 'muted', text: `${formatPaise(o.totalPaise)} — ${(o.items || []).map((i) => i.quantity + 'x ' + i.name).join(', ')}` }),
      primaryRow,
      more,
    ]);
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
    for (const o of list.slice(0, 25)) box.appendChild(renderOrderCard(o));
  }

  async function refreshDevices() {
    const devs = await api('/api/v1/staff/devices');
    const sel = $('deviceSelect');
    const prev = sel.value;
    clear(sel);
    for (const d of devs.devices || []) {
      if (d.status === 'ACTIVE') sel.appendChild(el('option', { value: d.id, text: `${d.label} (${d.deviceCode})` }));
    }
    if (prev) sel.value = prev;
  }

  async function refreshAll() {
    await refreshDevices();
    await Promise.all([refreshTables(), refreshOrders(), refreshMenu()]);
  }

  async function onAuthenticated(me) {
    $('loginSection').classList.add('hidden');
    $('appSection').classList.remove('hidden');
    $('staffWho').textContent = `${me.user.fullName} (${me.role || 'STAFF'})`;
    const cafeData = await api('/api/v1/staff/cafe');
    currentCafeSlug = cafeData.cafe.slug;
    await refreshAll();
  }

  $('loginBtn').addEventListener('click', withBusy($('loginBtn'), async () => {
    await api('/api/v1/auth/staff/login', { method: 'POST', body: { identifier: $('loginEmail').value.trim(), password: $('loginPass').value } });
    const me = await api('/api/v1/auth/staff/me');
    await onAuthenticated(me);
    showStatus($('status'), 'Signed in.', 'ok');
  }));

  $('sendKitchenBtn').addEventListener('click', withBusy($('sendKitchenBtn'), () => submitCart('KITCHEN')));
  $('settleCashCartBtn').addEventListener('click', withBusy($('settleCashCartBtn'), () => submitCart('CASH')));
  $('settleUpiCartBtn').addEventListener('click', withBusy($('settleUpiCartBtn'), () => submitCart('UPI')));
  $('refreshAllBtn').addEventListener('click', withBusy($('refreshAllBtn'), refreshAll));

  $('previewDayEndBtn').addEventListener('click', withBusy($('previewDayEndBtn'), async () => {
    const d = await api(`/api/v1/staff/day-end/${encodeURIComponent($('dayEndDate').value)}`);
    const box = $('dayEndPreviewBox');
    clear(box);
    box.className = 'card';
    box.appendChild(el('div', { text: `Status: ${d.status} | Sales: ${formatPaise(d.totalSalesPaise)} | Tax: ${formatPaise(d.totalTaxPaise)}` }));
    box.appendChild(el('div', { text: `Expected Cash: ${formatPaise(d.expectedCashPaise)} | Expected UPI: ${formatPaise(d.expectedUpiPaise)} | Refunds: ${formatPaise(d.totalRefundsPaise)} | Waived: ${formatPaise(d.totalWaivedPaise)}` }));
    box.appendChild(el('div', { text: `Open orders: ${d.unclosedOrdersCount} | Unsettled sessions: ${d.unsettledSessionsCount} | Unacked mismatches: ${d.unacknowledgedMismatchCount}` }));
  }));

  $('closeDayEndBtn').addEventListener('click', withBusy($('closeDayEndBtn'), async () => {
    const res = await api(`/api/v1/staff/day-end/${encodeURIComponent($('dayEndDate').value)}/close`, {
      method: 'POST',
      body: {
        countedCashPaise: Math.round(Number($('countedCashRs').value || 0) * 100),
        overrideReason: $('overrideReason').value.trim() || null,
      },
    });
    showStatus($('status'), `Day-end closed! Variance: ${formatPaise(res.cashVariancePaise)}`, 'ok');
  }));

  $('logoutBtn').addEventListener('click', async () => {
    await api('/api/v1/auth/staff/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  });

  api('/api/v1/auth/staff/me').then(onAuthenticated).catch(() => {});
})();

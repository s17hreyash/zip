(function () {
  const { el, clear, formatPaise, uuid, api, showStatus } = window.ZipTest;
  const $ = (id) => document.getElementById(id);

  let menuData = null;
  let cart = []; // { menuItemId, name, unitPaise, quantity, modifierOptionIds }
  let activeOrder = null; // { orderId, trackingToken, tableSessionId }

  const params = new URLSearchParams(window.location.search);
  if (params.get('cafe')) $('cafeSlug').value = params.get('cafe');
  if (params.get('table')) {
    $('tableQrToken').value = params.get('table');
    $('channelSelect').value = 'TABLE_QR';
  }

  function updateChannelFields() {
    const ch = $('channelSelect').value;
    $('arrivalWrap').classList.toggle('hidden', ch !== 'PRE_ARRIVAL');
    $('addrWrap').classList.toggle('hidden', ch !== 'DELIVERY');
    if (ch === 'PRE_ARRIVAL' && !$('arrivalInput').value) {
      const d = new Date(Date.now() + 20 * 60_000);
      d.setSeconds(0, 0);
      const localIso = new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
      $('arrivalInput').value = localIso;
    }
  }
  $('channelSelect').addEventListener('change', updateChannelFields);
  updateChannelFields();

  function renderCart() {
    const box = $('cartList');
    clear(box);
    if (cart.length === 0) {
      box.textContent = 'Cart is empty.';
      return;
    }
    for (let i = 0; i < cart.length; i++) {
      const c = cart[i];
      box.appendChild(
        el('div', { class: 'row' }, [
          el('span', { text: `${c.name} x ${c.quantity} (${formatPaise(c.unitPaise * c.quantity)})` }),
          el('button', {
            text: '-',
            onclick: () => {
              if (c.quantity > 1) c.quantity -= 1;
              else cart.splice(i, 1);
              renderCart();
            },
          }),
          el('button', {
            text: '+',
            onclick: () => {
              c.quantity += 1;
              renderCart();
            },
          }),
        ]),
      );
    }
  }

  function renderMenu(data) {
    const box = $('menuList');
    clear(box);
    const items = (data && data.menu && data.menu.items) || [];
    const liveAvail = (data && data.liveAvailability) || {};
    const info = $('cafeInfo');
    const tblText = data.tableLabel ? ` · Table ${data.tableLabel}` : '';
    info.textContent = `${data.cafe.name}${tblText} — Status: ${data.cafe.onlineStatus}${data.cafe.payAtPickupEnabled ? ' · Pay at pickup ON' : ''}${data.cafe.directDeliveryEnabled ? ' · Delivery ON' : ''} · Menu v${data.versionNumber || 'none'}`;
    if (items.length === 0) {
      box.textContent = 'No published items yet. Publish a menu in Counter -> Quick Setup.';
      return;
    }
    for (const item of items) {
      const avail = liveAvail[item.id] !== undefined ? liveAvail[item.id] : item.isAvailable;
      const row = el('div', { class: 'card' }, [
        el('div', { class: 'row' }, [
          el('strong', { text: item.name }),
          el('span', { class: 'badge', text: formatPaise(item.basePricePaise) }),
          el('span', { class: 'muted', text: `${item.prepTimeMin} min` }),
          avail
            ? el('button', {
                text: 'Add to cart',
                onclick: () => {
                  const found = cart.find((x) => x.menuItemId === item.id);
                  if (found) found.quantity += 1;
                  else cart.push({ menuItemId: item.id, name: item.name, unitPaise: item.basePricePaise, quantity: 1, modifierOptionIds: [] });
                  renderCart();
                },
              })
            : el('span', { class: 'badge', text: 'OUT OF STOCK' }),
        ]),
      ]);
      box.appendChild(row);
    }
  }

  $('loadMenuBtn').addEventListener('click', async () => {
    try {
      const slug = $('cafeSlug').value.trim();
      const qr = $('tableQrToken').value.trim();
      const data = qr
        ? await api(`/api/v1/public/${encodeURIComponent(slug)}/tables/${encodeURIComponent(qr)}`)
        : await api(`/api/v1/public/${encodeURIComponent(slug)}/menu`);
      menuData = data;
      renderMenu(data);
      showStatus($('status'), 'Menu loaded.', 'ok');
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('sendOtpBtn').addEventListener('click', async () => {
    try {
      const slug = $('cafeSlug').value.trim();
      const phone = $('phoneInput').value.trim();
      await api(`/api/v1/public/${encodeURIComponent(slug)}/auth/otp/request`, {
        method: 'POST',
        body: { phone },
      });
      showStatus($('status'), 'Code requested. In dev mode click "Show Dev Code".', 'ok');
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('showDevOtpBtn').addEventListener('click', async () => {
    try {
      const slug = $('cafeSlug').value.trim();
      const phone = $('phoneInput').value.trim();
      const data = await api(`/api/v1/dev/last-otp?cafeSlug=${encodeURIComponent(slug)}&phone=${encodeURIComponent(phone)}`);
      const box = $('devOtpBox');
      box.className = 'warn';
      box.textContent = `DEV-ONLY verification code: ${data.otpCode}`;
      $('otpInput').value = data.otpCode;
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('verifyOtpBtn').addEventListener('click', async () => {
    try {
      const slug = $('cafeSlug').value.trim();
      const data = await api(`/api/v1/public/${encodeURIComponent(slug)}/auth/otp/verify`, {
        method: 'POST',
        body: {
          phone: $('phoneInput').value.trim(),
          otp: $('otpInput').value.trim(),
          displayName: $('nameInput').value.trim() || undefined,
        },
      });
      $('custStatus').textContent = `Signed in as ${data.customer.displayName || 'Customer'}`;
      showStatus($('status'), 'Phone verified!', 'ok');
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/customer/logout', { method: 'POST' });
      $('custStatus').textContent = 'Not signed in.';
      showStatus($('status'), 'Signed out.', 'ok');
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  function renderOrder(order) {
    const box = $('trackBox');
    clear(box);
    box.appendChild(el('div', { text: `Order #${order.orderNumber} (${order.channel})` }));
    box.appendChild(el('div', { text: `Kitchen Status: ${order.orderStatus} | Payment Status: ${order.paymentStatus}` }));
    box.appendChild(el('div', { text: `Total: ${formatPaise(order.totalPaise)} (Subtotal ${formatPaise(order.subtotalPaise)}, Tax ${formatPaise(order.taxTotalPaise)})` }));
    for (const it of order.items || []) {
      const activeQty = it.activeQuantity ?? it.quantity;
      if (activeQty === 0 || it.isCancelled) {
        box.appendChild(el('div', { class: 'cancelled-item', text: `CANCELLED: ${it.originalQuantity ?? it.quantity}x ${it.name}` }));
      } else {
        const removedQty = it.removedQuantity ?? 0;
        const suffix = removedQty > 0 ? ` (${removedQty} removed)` : '';
        box.appendChild(el('div', { text: `${activeQty}x ${it.name}${suffix}` }));
      }
    }
    if (order.preArrival) {
      box.appendChild(el('div', { text: `Arrival window: ${new Date(order.preArrival.arrivalWindowStart).toLocaleTimeString()} - ${new Date(order.preArrival.arrivalWindowEnd).toLocaleTimeString()} | Approaching: ${order.preArrival.isApproaching ? 'YES' : 'NO'}` }));
    }
    if (order.confirmedAt) {
      box.appendChild(el('div', { class: 'muted', text: `Confirmed by cafe device at ${new Date(order.confirmedAt).toLocaleTimeString()}` }));
    } else if (order.orderStatus === 'PENDING_ACK') {
      box.appendChild(el('div', { class: 'warn', text: 'Waiting for cafe device ACK (60s window)...' }));
    }
  }

  $('placeOrderBtn').addEventListener('click', async () => {
    try {
      const slug = $('cafeSlug').value.trim();
      const channel = $('channelSelect').value;
      const body = {
        channel,
        items: cart.map((c) => ({ menuItemId: c.menuItemId, quantity: c.quantity, modifierOptionIds: c.modifierOptionIds })),
        ...(menuData && menuData.menuVersionId ? { menuVersionId: menuData.menuVersionId } : {}),
        ...(channel === 'TABLE_QR' ? { tableQrToken: $('tableQrToken').value.trim() } : {}),
        ...(channel === 'PRE_ARRIVAL' ? { arrivalWindowStart: new Date($('arrivalInput').value).toISOString() } : {}),
        ...(channel === 'DELIVERY' ? { deliveryAddress: $('addrInput').value.trim() } : {}),
        ...($('noteInput').value.trim() ? { customerNote: $('noteInput').value.trim() } : {}),
      };
      const data = await api(`/api/v1/public/${encodeURIComponent(slug)}/orders`, {
        method: 'POST',
        headers: { 'Idempotency-Key': uuid() },
        body,
      });
      activeOrder = { orderId: data.orderId, trackingToken: data.trackingToken };
      cart = [];
      renderCart();
      renderOrder(data);
      showStatus($('status'), `Order #${data.orderNumber} placed!`, 'ok');
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('refreshTrackBtn').addEventListener('click', async () => {
    if (!activeOrder) return;
    try {
      const data = await api(`/api/v1/public/orders/${encodeURIComponent(activeOrder.trackingToken)}`);
      renderOrder(data);
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('arrivedBtn').addEventListener('click', async () => {
    if (!activeOrder) return;
    try {
      const data = await api(`/api/v1/public/orders/${encodeURIComponent(activeOrder.trackingToken)}/arrived`, { method: 'POST' });
      renderOrder(data);
      showStatus($('status'), "Marked I've arrived — kitchen notified to Make now!", 'ok');
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('approachingBtn').addEventListener('click', async () => {
    if (!activeOrder) return;
    try {
      await api(`/api/v1/public/orders/${encodeURIComponent(activeOrder.trackingToken)}/approaching`, {
        method: 'POST',
        body: { approxDistanceMeters: 300 },
      });
      showStatus($('status'), 'Sent display-only approaching ping (~300m).', 'ok');
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('upiBtn').addEventListener('click', async () => {
    if (!activeOrder) return;
    try {
      const data = await api(`/api/v1/staff/orders/${encodeURIComponent(activeOrder.orderId)}/upi-qr`);
      const box = $('upiBox');
      clear(box);
      box.className = 'card';
      box.appendChild(el('div', { text: `Pay ${formatPaise(data.amountPaise)} to ${data.upiPayeeName || data.upiId} (${data.upiId})` }));
      box.appendChild(el('a', { href: data.qrPayload, text: data.qrPayload }));
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('cancelBtn').addEventListener('click', async () => {
    if (!activeOrder) return;
    try {
      const data = await api(`/api/v1/public/orders/${encodeURIComponent(activeOrder.trackingToken)}/cancel`, {
        method: 'POST',
        body: { note: 'Customer cancelled from test screen' },
      });
      renderOrder(data);
      showStatus($('status'), 'Order cancelled.', 'ok');
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });
})();

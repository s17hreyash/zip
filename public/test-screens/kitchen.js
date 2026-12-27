(function () {
  const { el, clear, formatPaise, api, showStatus } = window.ZipTest;
  const $ = (id) => document.getElementById(id);

  let hbTimer = null;
  let sse = null;
  let lastEventId = '';

  function renderOrderCard(o) {
    const actions = [];
    if (o.orderStatus === 'PENDING_ACK') {
      actions.push(el('button', { class: 'primary', text: 'ACK Order', onclick: () => act(`/api/v1/staff/orders/${o.orderId}/ack`, { deviceId: $('deviceSelect').value || undefined }) }));
    }
    if (o.orderStatus === 'PENDING_ACCEPTANCE') {
      actions.push(el('button', { class: 'primary', text: 'Accept', onclick: () => act(`/api/v1/staff/orders/${o.orderId}/accept`) }));
      actions.push(el('button', { class: 'danger', text: 'Reject', onclick: () => act(`/api/v1/staff/orders/${o.orderId}/reject`, { reason: 'STAFF_REJECTED', note: 'Rejected from kitchen' }) }));
    }
    if (o.orderStatus === 'PREPARING') {
      actions.push(el('button', { class: 'primary', text: 'READY', onclick: () => act(`/api/v1/staff/orders/${o.orderId}/ready`) }));
    }
    if (o.orderStatus === 'READY') {
      if (o.channel === 'DELIVERY') {
        actions.push(el('button', { text: 'Out for Delivery', onclick: () => act(`/api/v1/staff/orders/${o.orderId}/out-for-delivery`) }));
      }
      actions.push(el('button', { class: 'primary', text: 'Complete', onclick: () => act(`/api/v1/staff/orders/${o.orderId}/complete`) }));
    }

    const lines = [
      el('div', {}, [el('strong', { text: `#${o.orderNumber} ` }), el('span', { class: 'badge', text: o.channel }), el('span', { class: 'badge', text: o.paymentStatus })]),
      el('div', { class: 'muted', text: `${formatPaise(o.totalPaise)}${o.tableLabel ? ' · Table ' + o.tableLabel : ''}${o.customerName ? ' · ' + o.customerName : ''}` }),
    ];
    if (o.preArrival && o.preArrival.isApproaching) {
      lines.push(el('div', { class: 'warn', text: `Approaching${o.preArrival.approxDistanceMeters != null ? ' (~' + o.preArrival.approxDistanceMeters + 'm)' : ''}` }));
    }
    if (o.isSuspiciousFlagged) lines.push(el('div', { class: 'warn', text: 'Suspicious / High-value flag' }));
    if (o.customerNote) lines.push(el('div', { class: 'muted', text: `Note: ${o.customerNote}` }));
    for (const it of o.items) {
      const activeQty = it.activeQuantity ?? it.quantity;
      const origQty = it.originalQuantity ?? it.quantity;
      const removedQty = it.removedQuantity ?? 0;
      if (it.isCancelled || activeQty === 0) {
        lines.push(el('div', { class: 'cancelled-item', text: `CANCELLED: ${origQty}x ${it.name}` }));
      } else {
        const suffix = removedQty > 0 ? ` (${removedQty} cancelled)` : '';
        lines.push(el('div', { text: `${activeQty}x ${it.name}${suffix}${it.itemNote ? ' (' + it.itemNote + ')' : ''}` }));
      }
    }
    lines.push(el('div', { class: 'row' }, actions));
    return el('div', { class: 'card' }, lines);
  }

  async function act(url, body) {
    try {
      await api(url, { method: 'POST', body });
      await loadSnapshot();
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  }

  async function loadSnapshot() {
    const snap = await api('/api/v1/staff/kitchen/snapshot');
    lastEventId = snap.lastEventId || '';
    const cols = {
      PENDING_ACK: $('colAck'),
      PENDING_ACCEPTANCE: $('colAcc'),
      NOT_YET: $('colNotYet'),
      PREPARING: $('colPreparing'),
      READY: $('colReady'),
    };
    for (const c of Object.values(cols)) clear(c);
    for (const o of snap.orders) {
      const target = cols[o.orderStatus];
      if (target) target.appendChild(renderOrderCard(o));
    }
  }

  function startSse() {
    if (sse) sse.close();
    sse = new EventSource(`/api/v1/staff/kitchen/stream?lastEventId=${encodeURIComponent(lastEventId)}`);
    sse.addEventListener('order_status', () => {
      loadSnapshot().catch(() => {});
    });
    sse.onerror = () => {
      // Browser auto-reconnects
    };
  }

  async function sendHeartbeat() {
    const devId = $('deviceSelect').value;
    if (!devId) return;
    const data = await api(`/api/v1/staff/devices/${encodeURIComponent(devId)}/heartbeat`, { method: 'POST', body: {} });
    $('hbInfo').textContent = `Cafe is ${data.cafeOnlineStatus} (last beat ${new Date().toLocaleTimeString()})`;
  }

  async function onAuthenticated(me) {
    $('loginSection').classList.add('hidden');
    $('controlsSection').classList.remove('hidden');
    $('queueSection').classList.remove('hidden');
    $('staffWho').textContent = `${me.user.fullName} (${me.role || 'STAFF'})`;
    const devs = await api('/api/v1/staff/devices');
    const sel = $('deviceSelect');
    clear(sel);
    for (const d of devs.devices || []) {
      if (d.status === 'ACTIVE') sel.appendChild(el('option', { value: d.id, text: `${d.label} (${d.deviceCode})` }));
    }
    await loadSnapshot();
    startSse();
  }

  $('loginBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/auth/staff/login', { method: 'POST', body: { identifier: $('loginEmail').value.trim(), password: $('loginPass').value } });
      const me = await api('/api/v1/auth/staff/me');
      await onAuthenticated(me);
      showStatus($('status'), 'Signed in.', 'ok');
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('heartbeatToggleBtn').addEventListener('click', async () => {
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = null;
      $('heartbeatToggleBtn').textContent = 'Start Heartbeat (Online)';
      $('hbInfo').textContent = 'Heartbeat stopped.';
      return;
    }
    try {
      await sendHeartbeat();
      hbTimer = setInterval(() => sendHeartbeat().catch(() => {}), 15_000);
      $('heartbeatToggleBtn').textContent = 'Stop Heartbeat';
    } catch (e) {
      showStatus($('status'), e.message, 'err');
    }
  });

  $('refreshBtn').addEventListener('click', () => loadSnapshot().catch((e) => showStatus($('status'), e.message, 'err')));

  $('logoutBtn').addEventListener('click', async () => {
    if (hbTimer) clearInterval(hbTimer);
    if (sse) sse.close();
    await api('/api/v1/auth/staff/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  });

  api('/api/v1/auth/staff/me').then(onAuthenticated).catch(() => {});
})();

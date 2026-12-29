/* .ZIP Kitchen Queue Screen. Strictly textContent, CSP-safe, 401 session-expired handling. */
(function () {
  const { el, clear, formatPaise, api, onUnauthorized, showStatus } = window.ZipTest;
  const $ = (id) => document.getElementById(id);

  let hbTimer = null;
  let sse = null;
  let lastEventId = '';
  let isAuthenticated = false;

  function stopConnections() {
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = null;
      $('heartbeatToggleBtn').textContent = 'Start Heartbeat (Online)';
    }
    if (sse) {
      sse.close();
      sse = null;
    }
  }

  function showSessionExpiredLogin() {
    stopConnections();
    isAuthenticated = false;
    $('controlsSection').classList.add('hidden');
    $('queueSection').classList.add('hidden');
    $('topbarControls').classList.add('hidden');
    $('loginSection').classList.remove('hidden');
    $('loginNotice').className = 'warn';
    $('loginNotice').textContent = 'Your login ended. Please sign in again.';
    $('loginPass').value = '';
    $('loginEmail').focus();
  }

  onUnauthorized(() => {
    if (isAuthenticated) {
      showSessionExpiredLogin();
    }
  });

  function renderOrderCard(o) {
    const actions = [];
    if (o.orderStatus === 'PENDING_ACK') {
      actions.push(el('button', {
        type: 'button',
        class: 'primary big action-full',
        text: 'ACK Order',
        onclick: () => act(`/api/v1/staff/orders/${o.orderId}/ack`, { deviceId: $('deviceSelect').value || undefined }),
      }));
    }
    if (o.orderStatus === 'PENDING_ACCEPTANCE') {
      actions.push(el('button', {
        type: 'button',
        class: 'primary big',
        text: 'Accept',
        onclick: () => act(`/api/v1/staff/orders/${o.orderId}/accept`),
      }));
      actions.push(el('button', {
        type: 'button',
        class: 'danger big',
        text: 'Reject',
        onclick: () => act(`/api/v1/staff/orders/${o.orderId}/reject`, { reason: 'STAFF_REJECTED', note: 'Rejected from kitchen' }),
      }));
    }
    if (o.orderStatus === 'PREPARING') {
      actions.push(el('button', {
        type: 'button',
        class: 'primary big action-full',
        text: 'READY',
        onclick: () => act(`/api/v1/staff/orders/${o.orderId}/ready`),
      }));
    }
    if (o.orderStatus === 'READY') {
      if (o.channel === 'DELIVERY') {
        actions.push(el('button', {
          type: 'button',
          class: 'secondary big',
          text: 'Out for Delivery',
          onclick: () => act(`/api/v1/staff/orders/${o.orderId}/out-for-delivery`),
        }));
      }
      actions.push(el('button', {
        type: 'button',
        class: 'primary big',
        text: 'Complete',
        onclick: () => act(`/api/v1/staff/orders/${o.orderId}/complete`),
      }));
    }

    const lines = [
      el('div', { class: 'row-between' }, [
        el('strong', { text: `#${o.orderNumber}` }),
        el('div', { class: 'row' }, [
          el('span', { class: 'badge', text: o.channel }),
          el('span', { class: `badge ${o.paymentStatus === 'PAID' ? 'paid' : 'unpaid'}`, text: o.paymentStatus }),
        ]),
      ]),
      el('div', {
        class: 'muted num',
        text: `${formatPaise(o.totalPaise)}${o.tableLabel ? ' · Table ' + o.tableLabel : ''}${o.customerName ? ' · ' + o.customerName : ''}`,
      }),
    ];
    if (o.preArrival && o.preArrival.isApproaching) {
      lines.push(el('div', {
        class: 'warn',
        text: `Approaching${o.preArrival.approxDistanceMeters != null ? ' (~' + o.preArrival.approxDistanceMeters + 'm)' : ''}`,
      }));
    }
    if (o.isSuspiciousFlagged) lines.push(el('div', { class: 'warn', text: 'High-value / review flag' }));
    if (o.customerNote) lines.push(el('div', { class: 'info', text: `Note: ${o.customerNote}` }));
    for (const it of o.items) {
      const activeQty = it.activeQuantity ?? it.quantity;
      const origQty = it.originalQuantity ?? it.quantity;
      const removedQty = it.removedQuantity ?? 0;
      if (it.isCancelled || activeQty === 0) {
        lines.push(el('div', { class: 'cancelled-item', text: `CANCELLED: ${origQty}x ${it.name}` }));
      } else {
        const suffix = removedQty > 0 ? ` (${removedQty} cancelled)` : '';
        lines.push(el('div', {
          class: 'kitchen-item-line',
          text: `${activeQty}x ${it.name}${suffix}${it.itemNote ? ' (' + it.itemNote + ')' : ''}`,
        }));
      }
    }
    if (actions.length > 0) {
      lines.push(el('div', { class: actions.length === 2 ? 'action-grid-2' : 'stack-sm' }, actions));
    }
    return el('div', { class: 'kitchen-card' }, lines);
  }

  async function act(url, body) {
    try {
      await api(url, { method: 'POST', body });
      await loadSnapshot();
    } catch (e) {
      if (e && e.status === 401 && isAuthenticated) return;
      showStatus($('status'), e.message, 'err');
    }
  }

  async function loadSnapshot() {
    const snap = await api('/api/v1/staff/kitchen/snapshot');
    lastEventId = snap.lastEventId || '';
    const cols = {
      PENDING_ACK: { node: $('colAck'), cnt: $('cntAck'), n: 0 },
      PENDING_ACCEPTANCE: { node: $('colAcc'), cnt: $('cntAcc'), n: 0 },
      NOT_YET: { node: $('colNotYet'), cnt: $('cntNotYet'), n: 0 },
      PREPARING: { node: $('colPreparing'), cnt: $('cntPreparing'), n: 0 },
      READY: { node: $('colReady'), cnt: $('cntReady'), n: 0 },
    };
    for (const c of Object.values(cols)) clear(c.node);
    for (const o of snap.orders) {
      const target = cols[o.orderStatus];
      if (target) {
        target.node.appendChild(renderOrderCard(o));
        target.n += 1;
      }
    }
    for (const c of Object.values(cols)) {
      c.cnt.textContent = String(c.n);
      if (c.n === 0) c.node.appendChild(el('div', { class: 'muted', text: 'None' }));
    }
  }

  function startSse() {
    if (sse) sse.close();
    sse = new EventSource(`/api/v1/staff/kitchen/stream?lastEventId=${encodeURIComponent(lastEventId)}`);
    sse.addEventListener('order_status', () => {
      loadSnapshot().catch(() => {});
    });
    sse.onerror = () => {};
  }

  async function sendHeartbeat() {
    const devId = $('deviceSelect').value;
    if (!devId) return;
    const data = await api(`/api/v1/staff/devices/${encodeURIComponent(devId)}/heartbeat`, { method: 'POST', body: {} });
    $('hbInfo').textContent = `Cafe is ${data.cafeOnlineStatus} (last beat ${new Date().toLocaleTimeString()})`;
  }

  async function onAuthenticated(me) {
    isAuthenticated = true;
    $('loginSection').classList.add('hidden');
    $('controlsSection').classList.remove('hidden');
    $('queueSection').classList.remove('hidden');
    $('topbarControls').classList.remove('hidden');
    $('loginNotice').className = 'muted';
    $('loginNotice').textContent = 'Sign in to view the live kitchen queue.';
    $('staffWho').textContent = `${me.user.fullName} · ${me.role || 'STAFF'}`;
    const devs = await api('/api/v1/staff/devices');
    const sel = $('deviceSelect');
    clear(sel);
    for (const d of devs.devices || []) {
      if (d.status === 'ACTIVE') sel.appendChild(el('option', { value: d.id, text: `${d.label} (${d.deviceCode})` }));
    }
    await loadSnapshot();
    startSse();
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('loginBtn');
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await api('/api/v1/auth/staff/login', {
        method: 'POST',
        skipAuthHandler: true,
        body: { identifier: $('loginEmail').value.trim(), password: $('loginPass').value },
      });
      const me = await api('/api/v1/auth/staff/me');
      await onAuthenticated(me);
      showStatus($('status'), 'Signed in.', 'ok');
    } catch (err) {
      showStatus($('status'), err.message, 'err');
    } finally {
      btn.disabled = false;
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
      if (e && e.status === 401 && isAuthenticated) return;
      showStatus($('status'), e.message, 'err');
    }
  });

  $('refreshBtn').addEventListener('click', () => loadSnapshot().catch((e) => {
    if (e && e.status === 401 && isAuthenticated) return;
    showStatus($('status'), e.message, 'err');
  }));

  $('logoutBtn').addEventListener('click', async () => {
    stopConnections();
    isAuthenticated = false;
    await api('/api/v1/auth/staff/logout', { method: 'POST', skipAuthHandler: true }).catch(() => {});
    location.reload();
  });

  api('/api/v1/auth/staff/me', { skipAuthHandler: true }).then(onAuthenticated).catch(() => {});
})();

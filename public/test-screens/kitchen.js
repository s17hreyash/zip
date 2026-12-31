/* .ZIP Kitchen Queue Screen.
 * Auto-heartbeat while open with simple Online/Offline badge, physical devices only,
 * plain wording, cancelled items clearly marked (no "0x"), 401 session-expired handling.
 */
(function () {
  const {
    el,
    clear,
    formatPaise,
    api,
    onUnauthorized,
    showStatus,
    channelLabel,
    paymentStatusLabel,
    formatStaffLabel,
    formatLocalTime,
    populatePhysicalDevices,
    saveSelectedDevice,
  } = window.ZipTest;
  const $ = (id) => document.getElementById(id);
  const DEVICE_STORAGE_KEY = 'zip_selected_device_id';

  let hbTimer = null;
  let sse = null;
  let lastEventId = '';
  let isAuthenticated = false;

  function setOnlineBadge(isOnline, detail) {
    const badge = $('onlineBadge');
    badge.className = isOnline ? 'badge paid' : 'badge unpaid';
    badge.textContent = isOnline ? 'Online' : 'Offline';
    $('hbInfo').textContent = detail;
  }

  function stopConnections() {
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = null;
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
    $('navDashboardLink').classList.add('hidden');
    $('loginSection').classList.remove('hidden');
    $('loginNotice').className = 'warn';
    $('loginNotice').textContent = 'Your login ended. Please sign in again.';
    $('loginPass').value = '';
    $('loginEmail').focus();
  }

  onUnauthorized(() => {
    if (isAuthenticated) showSessionExpiredLogin();
  });

  function renderOrderCard(o) {
    const actions = [];
    if (o.orderStatus === 'PENDING_ACK') {
      actions.push(el('button', {
        type: 'button',
        class: 'primary big action-full',
        text: 'Confirm Order',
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
        text: 'Ready',
        onclick: () => act(`/api/v1/staff/orders/${o.orderId}/ready`),
      }));
    }
    if (o.orderStatus === 'READY') {
      if (o.channel === 'DELIVERY') {
        actions.push(el('button', {
          type: 'button',
          class: 'secondary big',
          text: 'Out for delivery',
          onclick: () => act(`/api/v1/staff/orders/${o.orderId}/out-for-delivery`),
        }));
      }
      actions.push(el('button', {
        type: 'button',
        class: 'primary big',
        text: 'Completed',
        onclick: () => act(`/api/v1/staff/orders/${o.orderId}/complete`),
      }));
    }

    const timeStr = formatLocalTime(o.createdAt);
    const lines = [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('strong', { text: `#${o.orderNumber}` }),
          timeStr ? el('span', { class: 'muted num', text: timeStr }) : null,
        ]),
        el('div', { class: 'row' }, [
          el('span', { class: 'badge', text: channelLabel(o.channel) }),
          el('span', { class: `badge ${o.paymentStatus === 'PAID' ? 'paid' : 'unpaid'}`, text: paymentStatusLabel(o.paymentStatus) }),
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
        lines.push(el('div', { class: 'cancelled-item', text: `Cancelled: ${origQty}x ${it.name}` }));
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
    if (!devId) {
      setOnlineBadge(false, 'No physical device registered — add one in Setup.');
      return;
    }
    try {
      const data = await api(`/api/v1/staff/devices/${encodeURIComponent(devId)}/heartbeat`, { method: 'POST', body: {} });
      const online = data.cafeOnlineStatus === 'ONLINE';
      setOnlineBadge(online, `Last check ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`);
    } catch (e) {
      if (e && e.status === 401 && isAuthenticated) return;
      setOnlineBadge(false, 'Connection lost — retrying…');
    }
  }

  function startAutoHeartbeat() {
    if (hbTimer) clearInterval(hbTimer);
    sendHeartbeat();
    hbTimer = setInterval(() => {
      if (isAuthenticated && document.visibilityState !== 'hidden') {
        sendHeartbeat();
      }
    }, 15_000);
  }

  $('deviceSelect').addEventListener('change', () => {
    saveSelectedDevice(DEVICE_STORAGE_KEY, $('deviceSelect').value);
    if (isAuthenticated) sendHeartbeat();
  });

  document.addEventListener('visibilitychange', () => {
    if (isAuthenticated && document.visibilityState === 'visible') {
      sendHeartbeat();
    }
  });

  async function onAuthenticated(me) {
    isAuthenticated = true;
    $('loginSection').classList.add('hidden');
    $('controlsSection').classList.remove('hidden');
    $('queueSection').classList.remove('hidden');
    $('topbarControls').classList.remove('hidden');
    const canViewDash = me.role === 'OWNER' || me.role === 'MANAGER';
    $('navDashboardLink').classList.toggle('hidden', !canViewDash);
    $('loginNotice').className = 'muted';
    $('loginNotice').textContent = 'Sign in to view the live kitchen queue.';
    $('staffWho').textContent = formatStaffLabel(me.user.fullName, me.role);
    const devs = await api('/api/v1/staff/devices');
    populatePhysicalDevices($('deviceSelect'), devs.devices || [], DEVICE_STORAGE_KEY);
    await loadSnapshot();
    startSse();
    startAutoHeartbeat();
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

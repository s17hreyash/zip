/* .ZIP Setup Screen. Strictly textContent, CSP-safe, 401 session-expired handling (keeps unsent inputs). */
(function () {
  const { el, clear, api, onUnauthorized, showStatus, initStaffNav, populatePhysicalDevices, saveSelectedDevice } = window.ZipTest;
  const $ = (id) => document.getElementById(id);
  const DEVICE_STORAGE_KEY = 'zip_setup_sync_device_id';
  let currentCafeSlug = '';
  let isAuthenticated = false;

  const staffNav = initStaffNav({
    activePage: 'setup',
    extraControls: [$('setupMenuControls')],
    onLogout: async () => {
      isAuthenticated = false;
      await api('/api/v1/auth/staff/logout', { method: 'POST', skipAuthHandler: true }).catch(() => {});
      location.reload();
    },
  });

  function showSessionExpiredLogin() {
    staffNav.clearAuth();
    isAuthenticated = false;
    $('setupSection').classList.add('hidden');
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

  async function refresh() {
    const [cafeData, devs, tbls, cats] = await Promise.all([
      api('/api/v1/staff/cafe'),
      api('/api/v1/staff/devices'),
      api('/api/v1/staff/tables'),
      api('/api/v1/staff/menu/categories'),
    ]);
    currentCafeSlug = cafeData.cafe.slug;

    const devBox = $('devList');
    clear(devBox);
    for (const d of (devs.devices || []).filter((x) => !x.isVirtualOnline)) {
      devBox.appendChild(el('div', { class: 'setup-list-item', text: `${d.label} (${d.deviceCode}) — ${d.status === 'ACTIVE' ? 'Active' : 'Revoked'}` }));
    }
    populatePhysicalDevices($('syncAuthDeviceSelect'), devs.devices || [], DEVICE_STORAGE_KEY);

    const tblBox = $('tblList');
    clear(tblBox);
    for (const t of tbls.tables || []) {
      tblBox.appendChild(el('div', { class: 'setup-list-item', text: `Table ${t.tableLabel} · ${t.area || 'Main'} (${t.isActive ? 'ACTIVE' : 'INACTIVE'})` }));
    }

    const catSel = $('setupCatSelect');
    const prevCat = catSel.value;
    clear(catSel);
    for (const c of cats.categories || []) {
      catSel.appendChild(el('option', { value: c.id, text: c.name }));
    }
    if (prevCat) catSel.value = prevCat;
  }

  async function onAuthenticated(me) {
    isAuthenticated = true;
    $('loginSection').classList.add('hidden');
    $('setupSection').classList.remove('hidden');
    staffNav.setAuth(me);
    $('loginNotice').className = 'muted';
    $('loginNotice').textContent = 'Owner or Manager sign-in to configure devices, tables, UPI, and menu.';
    await refresh();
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

  $('refreshSetupBtn').addEventListener('click', () => refresh().catch((e) => {
    if (e && e.status === 401 && isAuthenticated) return;
    showStatus($('status'), e.message, 'err');
  }));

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
      $('setupDevCode').value = '';
      $('setupDevLabel').value = '';
      showStatus($('status'), 'Device registered.', 'ok');
      await refresh();
    } catch (e) {
      if (e && e.status === 401 && isAuthenticated) return;
      showStatus($('status'), e.message, 'err');
    }
  });

  $('addTblBtn').addEventListener('click', async () => {
    try {
      const area = $('setupTblArea').value.trim() || 'Main';
      const res = await api('/api/v1/staff/tables', {
        method: 'POST',
        body: { tableLabel: $('setupTblLabel').value.trim(), area },
      });
      $('setupTblLabel').value = '';
      const url = `${window.location.origin}/test/customer?cafe=${encodeURIComponent(currentCafeSlug)}&table=${encodeURIComponent(res.qrToken)}`;
      showStatus($('status'), `Table ${res.tableLabel} (${res.area}) created! Customer QR URL: ${url}`, 'ok');
      await refresh();
    } catch (e) {
      if (e && e.status === 401 && isAuthenticated) return;
      showStatus($('status'), e.message, 'err');
    }
  });

  $('saveUpiBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/staff/cafe/upi', {
        method: 'PATCH',
        body: { upiId: $('setupUpiId').value.trim(), upiPayeeName: $('setupUpiName').value.trim() },
      });
      showStatus($('status'), 'UPI settings saved.', 'ok');
    } catch (e) {
      if (e && e.status === 401 && isAuthenticated) return;
      showStatus($('status'), e.message, 'err');
    }
  });

  $('addCatBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/staff/menu/categories', { method: 'POST', body: { name: $('setupCatName').value.trim() } });
      $('setupCatName').value = '';
      showStatus($('status'), 'Category added.', 'ok');
      await refresh();
    } catch (e) {
      if (e && e.status === 401 && isAuthenticated) return;
      showStatus($('status'), e.message, 'err');
    }
  });

  $('addItemBtn').addEventListener('click', async () => {
    try {
      const rs = Number($('setupItemRs').value);
      if (!Number.isFinite(rs) || rs <= 0) throw new Error('Enter a valid price in Rs.');
      const shortCode = $('setupItemCode').value.trim() || undefined;
      await api('/api/v1/staff/menu/items', {
        method: 'POST',
        body: {
          categoryId: $('setupCatSelect').value,
          name: $('setupItemName').value.trim(),
          basePricePaise: Math.round(rs * 100),
          prepTimeMin: 3,
          ...(shortCode ? { shortCode } : {}),
          isFavourite: $('setupItemFav').checked,
        },
      });
      $('setupItemName').value = '';
      $('setupItemRs').value = '';
      $('setupItemCode').value = '';
      $('setupItemFav').checked = false;
      showStatus($('status'), 'Item added. Click Publish Menu to make it live.', 'ok');
    } catch (e) {
      if (e && e.status === 401 && isAuthenticated) return;
      showStatus($('status'), e.message, 'err');
    }
  });

  $('publishMenuBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/v1/staff/menu/publish', { method: 'POST' });
      showStatus($('status'), `Menu v${res.versionNumber} published.`, 'ok');
    } catch (e) {
      if (e && e.status === 401 && isAuthenticated) return;
      showStatus($('status'), e.message, 'err');
    }
  });

  $('syncAuthDeviceSelect').addEventListener('change', () => {
    saveSelectedDevice(DEVICE_STORAGE_KEY, $('syncAuthDeviceSelect').value);
  });

  $('saveOfflinePinBtn').addEventListener('click', async () => {
    const input = $('offlinePinInput');
    const pin = input.value.trim();
    if (!/^\d{6}$/.test(pin)) {
      showStatus($('status'), 'Enter exactly 6 digits for the offline PIN.', 'err');
      return;
    }
    const btn = $('saveOfflinePinBtn');
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const res = await api('/api/v1/staff/me/offline-pin', {
        method: 'POST',
        body: { pin },
      });
      input.value = '';
      showStatus($('status'), `Offline 6-digit PIN saved (version ${res.pinVersion}).`, 'ok');
    } catch (e) {
      if (e && e.status === 401 && isAuthenticated) return;
      showStatus($('status'), e.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  $('syncAuthBtn').addEventListener('click', async () => {
    const deviceId = $('syncAuthDeviceSelect').value;
    if (!deviceId) {
      showStatus($('status'), 'Register a physical device first.', 'err');
      return;
    }
    const btn = $('syncAuthBtn');
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const res = await api(`/api/v1/staff/devices/${encodeURIComponent(deviceId)}/sync-auth`, {
        method: 'POST',
        body: {},
      });
      const count = Array.isArray(res.staff) ? res.staff.length : 0;
      const exp = res.offlineAuthExpiresAt ? new Date(res.offlineAuthExpiresAt).toLocaleString() : '';
      $('syncAuthInfo').textContent = `Synced ${count} staff PIN(s) to ${res.deviceCode}. Window: ${res.offlinePinWindowHours}h, idle lock: ${res.offlineIdleLockMin}m. Expires ${exp}.`;
      showStatus($('status'), `Offline auth synced (${count} staff).`, 'ok');
    } catch (e) {
      if (e && e.status === 401 && isAuthenticated) return;
      showStatus($('status'), e.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  api('/api/v1/auth/staff/me', { skipAuthHandler: true }).then(onAuthenticated).catch(() => {});
})();

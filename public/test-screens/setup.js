(function () {
  const { el, clear, api, showStatus } = window.ZipTest;
  const $ = (id) => document.getElementById(id);
  let currentCafeSlug = '';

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
    for (const d of devs.devices || []) {
      devBox.appendChild(el('div', { text: `${d.label} (${d.deviceCode}) — ${d.status}` }));
    }

    const tblBox = $('tblList');
    clear(tblBox);
    for (const t of tbls.tables || []) {
      tblBox.appendChild(el('div', { text: `Table ${t.tableLabel} — ${t.area || 'Main'} (${t.isActive ? 'ACTIVE' : 'INACTIVE'})` }));
    }

    const catSel = $('setupCatSelect');
    clear(catSel);
    for (const c of cats.categories || []) {
      catSel.appendChild(el('option', { value: c.id, text: c.name }));
    }
  }

  async function onAuthenticated() {
    $('loginSection').classList.add('hidden');
    $('setupSection').classList.remove('hidden');
    await refresh();
  }

  $('loginBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/auth/staff/login', {
        method: 'POST',
        body: { identifier: $('loginEmail').value.trim(), password: $('loginPass').value },
      });
      await onAuthenticated();
      showStatus($('status'), 'Signed in.', 'ok');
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
      await refresh();
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('addTblBtn').addEventListener('click', async () => {
    try {
      const area = $('setupTblArea').value.trim() || 'Main';
      const res = await api('/api/v1/staff/tables', {
        method: 'POST',
        body: { tableLabel: $('setupTblLabel').value.trim(), area },
      });
      const url = `${window.location.origin}/test/customer?cafe=${encodeURIComponent(currentCafeSlug)}&table=${encodeURIComponent(res.qrToken)}`;
      showStatus($('status'), `Table ${res.tableLabel} (${res.area}) created! Customer QR URL: ${url}`, 'ok');
      await refresh();
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('saveUpiBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/staff/cafe/upi', {
        method: 'PATCH',
        body: { upiId: $('setupUpiId').value.trim(), upiPayeeName: $('setupUpiName').value.trim() },
      });
      showStatus($('status'), 'UPI settings saved.', 'ok');
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('addCatBtn').addEventListener('click', async () => {
    try {
      await api('/api/v1/staff/menu/categories', { method: 'POST', body: { name: $('setupCatName').value.trim() } });
      showStatus($('status'), 'Category added.', 'ok');
      await refresh();
    } catch (e) { showStatus($('status'), e.message, 'err'); }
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
      showStatus($('status'), 'Item added! Click Publish Menu to make it live.', 'ok');
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  $('publishMenuBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/v1/staff/menu/publish', { method: 'POST' });
      showStatus($('status'), `Menu v${res.versionNumber} published!`, 'ok');
    } catch (e) { showStatus($('status'), e.message, 'err'); }
  });

  api('/api/v1/auth/staff/me').then(onAuthenticated).catch(() => {});
})();

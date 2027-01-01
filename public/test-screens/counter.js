/* .ZIP Billing & Table Service Workspace.
 * Simplified flow: Tables (home) -> Order (categories | items | bill) -> Orders / Day-End (via header/Menu).
 * Plain JS, strict CSP, textContent-only, native <dialog>, preserves drafts across SSE & 401.
 */
(function () {
  const {
    el,
    clear,
    formatPaise,
    uuid,
    api,
    onUnauthorized,
    openDialog,
    initStaffNav,
    channelLabel,
    orderStatusLabel,
    paymentStatusLabel,
    paymentMethodLabel,
    formatPaidMethodsSummary,
    formatStaffLabel,
    formatLocalTime,
    isSameLocalDay,
    formatItemSummary,
    populatePhysicalDevices,
    saveSelectedDevice,
  } = window.ZipTest;
  const DEVICE_STORAGE_KEY = 'zip_selected_device_id';
  const $ = (id) => document.getElementById(id);

  let currentCafeSlug = '';
  let menuSnapshot = { categories: [], items: [], modifierGroups: [] };
  let liveAvail = {};
  let tablesCache = [];
  let ordersCache = [];

  let activeScreen = 'tables'; // 'tables' | 'order' | 'orders' | 'dayend'
  let activeCategory = 'ALL'; // 'ALL' | 'FAV' | categoryId
  let selectedTarget = { kind: 'takeaway' }; // { kind: 'takeaway' } | { kind: 'table', tableId }
  let isAuthenticated = false;
  let currentRole = null;
  let confirmedLeave = false;
  let customerFieldsOpen = false;

  const initialViewParam = new URLSearchParams(window.location.search).get('view');
  if (initialViewParam === 'orders' || initialViewParam === 'dayend') {
    activeScreen = initialViewParam;
  }

  function hasUnsentDraftItems() {
    for (const cart of draftCarts.values()) {
      if (cart && Array.isArray(cart.items) && cart.items.length > 0) return true;
    }
    return false;
  }

  window.addEventListener('beforeunload', (e) => {
    if (!confirmedLeave && hasUnsentDraftItems()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  const staffNav = initStaffNav({
    activePage: activeScreen === 'order' ? 'tables' : activeScreen,
    extraControls: [$('billingMenuControls')],
    beforeLeave: () => !confirmedLeave && hasUnsentDraftItems(),
    onConfirmedLeave: () => {
      confirmedLeave = true;
    },
    onNavigate: (pageId) => {
      if (!isAuthenticated) return false;
      if (pageId === 'tables' || pageId === 'orders' || pageId === 'dayend') {
        showScreen(pageId);
        return true;
      }
      return false;
    },
    onLogout: async () => {
      stopLiveStream();
      isAuthenticated = false;
      await api('/api/v1/auth/staff/logout', { method: 'POST', skipAuthHandler: true }).catch(() => {});
      location.reload();
    },
  });

  // Per-target draft carts survive live refreshes AND 401 session expiry.
  const draftCarts = new Map(); // 'takeaway' | tableId -> { key, items: [...] }
  const openOrderMoreIds = new Set();
  const openSessionMoreIds = new Set();
  const orderDrafts = new Map();
  const sessionDrafts = new Map();

  let sse = null;
  let lastEventId = '';
  let refreshTimer = null;
  let statusToastTimer = null;
  let postActionToastTimer = null;

  const KITCHEN_DONE_STATUSES = new Set(['READY', 'COMPLETED']);

  function countUnprintedPendingKotItems(session) {
    if (!session || !Array.isArray(session.orders)) return 0;
    let count = 0;
    for (const o of session.orders) {
      if (KITCHEN_DONE_STATUSES.has(o.orderStatus)) continue;
      for (const it of o.items || []) {
        const activeQty = it.activeQuantity ?? it.quantity ?? 0;
        if (it.kotPrintedAt === null && activeQty > 0 && !it.isCancelled) {
          count += activeQty;
        }
      }
    }
    return count;
  }

  const STATE_LABELS = {
    FREE: 'Free',
    RUNNING: 'Running',
    UNPAID: 'Unpaid',
    BILL_PRINTED: 'Bill printed',
    PAID: 'Paid',
  };

  function targetKey() {
    return selectedTarget.kind === 'table' ? selectedTarget.tableId : 'takeaway';
  }

  function getDraft(key = targetKey()) {
    if (!draftCarts.has(key)) {
      draftCarts.set(key, { key: uuid(), items: [] });
    }
    return draftCarts.get(key);
  }

  function resetDraftKey(key = targetKey()) {
    getDraft(key).key = uuid();
  }

  function getOrderDraft(id) {
    if (!orderDrafts.has(id)) {
      orderDrafts.set(id, {
        splitAmt: '',
        splitMethod: 'CASH',
        splitUpiConfirmed: false,
        splitCardConfirmed: false,
        upiArrived: false,
        cardApproved: false,
        cashReceived: '',
      });
    }
    return orderDrafts.get(id);
  }

  function getSessionDraft(id) {
    if (!sessionDrafts.has(id)) {
      sessionDrafts.set(id, {
        splitAmt: '',
        splitMethod: 'CASH',
        splitUpiConfirmed: false,
        splitCardConfirmed: false,
        upiArrived: false,
        cardApproved: false,
        cashReceived: '',
        moveTargetId: '',
      });
    }
    return sessionDrafts.get(id);
  }

  function todayLocal() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  $('dayEndDate').value = todayLocal();

  function selectedWidth() {
    return $('paperWidthSelect').value === '58' ? 58 : 80;
  }

  function stopLiveStream() {
    if (sse) {
      sse.close();
      sse = null;
    }
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  function showSessionExpiredLogin() {
    stopLiveStream();
    staffNav.clearAuth();
    isAuthenticated = false;
    currentRole = null;
    $('appSection').classList.add('hidden');
    $('dayEndDashboardLink').classList.add('hidden');
    $('loginSection').classList.remove('hidden');
    $('loginNotice').className = 'warn';
    $('loginNotice').textContent = 'Your login ended. Please sign in again.';
    $('loginPass').value = '';
    $('loginEmail').focus();
  }

  onUnauthorized(() => {
    if (isAuthenticated) showSessionExpiredLogin();
  });

  function openPrint(target, id, type) {
    const w = selectedWidth();
    const url = `/test/print?target=${encodeURIComponent(target)}&id=${encodeURIComponent(id)}&type=${encodeURIComponent(type)}&width=${w}&autoPrint=1`;
    window.open(url, '_blank', 'noopener,width=420,height=640');
  }

  function updateBannerSlot() {
    const sHidden = $('status').classList.contains('hidden');
    const pHidden = $('postActionBar').classList.contains('hidden');
    $('bannerSlot').className = sHidden && pHidden ? 'toast-stack hidden' : 'toast-stack';
  }

  function dismissStatus() {
    if (statusToastTimer) {
      clearTimeout(statusToastTimer);
      statusToastTimer = null;
    }
    const node = $('status');
    clear(node);
    node.className = 'toast hidden';
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');
    updateBannerSlot();
  }

  function dismissPostAction() {
    if (postActionToastTimer) {
      clearTimeout(postActionToastTimer);
      postActionToastTimer = null;
    }
    const bar = $('postActionBar');
    clear(bar);
    bar.className = 'toast ok hidden';
    updateBannerSlot();
  }

  function notify(msg, kind) {
    if (statusToastTimer) {
      clearTimeout(statusToastTimer);
      statusToastTimer = null;
    }
    const k = kind || 'ok';
    const isError = k === 'err';
    const node = $('status');
    clear(node);
    node.className = `toast ${k}`;
    node.setAttribute('role', isError ? 'alert' : 'status');
    node.setAttribute('aria-live', isError ? 'assertive' : 'polite');
    node.appendChild(el('div', { class: 'toast-head' }, [
      el('span', { class: 'toast-msg', text: msg }),
      el('button', {
        type: 'button',
        class: 'toast-dismiss',
        'aria-label': isError ? 'Dismiss error' : 'Dismiss message',
        text: '×',
        onclick: dismissStatus,
      }),
    ]));
    updateBannerSlot();
    if (!isError) {
      statusToastTimer = setTimeout(dismissStatus, 3000);
    }
  }

  function showPostActionPrint(label, buttons) {
    if (postActionToastTimer) {
      clearTimeout(postActionToastTimer);
      postActionToastTimer = null;
    }
    const bar = $('postActionBar');
    clear(bar);
    bar.className = 'toast ok';
    bar.appendChild(el('div', { class: 'toast-head' }, [
      el('strong', { class: 'toast-msg', text: label }),
      el('button', {
        type: 'button',
        class: 'toast-dismiss',
        'aria-label': 'Dismiss message',
        text: '×',
        onclick: dismissPostAction,
      }),
    ]));
    if (Array.isArray(buttons) && buttons.length > 0) {
      const actionsRow = el('div', { class: 'toast-actions' });
      for (const b of buttons) {
        actionsRow.appendChild(el('button', { type: 'button', class: b.primary ? 'primary' : '', text: b.text, onclick: b.onclick }));
      }
      bar.appendChild(actionsRow);
    }
    updateBannerSlot();
    postActionToastTimer = setTimeout(dismissPostAction, 10000);
  }

  function parseRupeesToPaise(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) throw new Error('Enter a positive rupee amount.');
    return Math.round(num * 100);
  }

  function handleActionError(e) {
    if (e && e.status === 401 && isAuthenticated) {
      showSessionExpiredLogin();
      return;
    }
    notify(e.message, 'err');
    if (e && e.payload && e.payload.error && e.payload.error.code === 'BILL_CHANGED') {
      refreshLiveViews().catch(() => {});
    }
  }

  function withBusy(btn, fn) {
    return async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        await fn();
      } catch (e) {
        handleActionError(e);
      } finally {
        btn.disabled = false;
      }
    };
  }

  // --- Screen Navigation ---
  function showScreen(name) {
    let target = name;
    if (target === 'dayend' && currentRole !== 'OWNER' && currentRole !== 'MANAGER') {
      target = 'tables';
    }
    activeScreen = target;
    $('tablesScreen').className = target === 'tables' ? 'tables-screen' : 'tables-screen hidden';
    $('orderScreen').className = target === 'order' ? 'order-screen' : 'order-screen hidden';
    $('ordersScreen').className = target === 'orders' ? 'tab-pane-scroll' : 'tab-pane-scroll hidden';
    $('dayEndScreen').className = target === 'dayend' ? 'tab-pane-scroll' : 'tab-pane-scroll hidden';

    staffNav.setActive(target === 'order' ? 'tables' : target);

    try {
      const url = new URL(window.location.href);
      if (target === 'orders' || target === 'dayend') url.searchParams.set('view', target);
      else url.searchParams.delete('view');
      window.history.replaceState({}, '', url.pathname + url.search);
    } catch {
      // ignore history errors
    }

    if (target === 'order') {
      renderOrderScreen();
      $('quickSearchInput').focus();
    } else if (target === 'tables') {
      renderTablesScreen();
    }
  }

  // --- Native Take Payment Dialog (keeps bill footer strictly ONE big button!) ---
  function openTakePaymentDialog(opts) {
    const dialog = el('dialog', { class: 'pos-dialog', 'aria-label': 'Take payment' });
    const errEl = el('div', { class: 'dialog-error hidden' });
    const upiCb = el('input', { type: 'checkbox' });
    const cardCb = el('input', { type: 'checkbox' });
    const cashInput = el('input', {
      type: 'number',
      step: '1',
      min: '0',
      placeholder: 'Cash received (Rs)',
      'aria-label': 'Cash received in rupees',
    });
    const changeOut = el('span', { class: 'hidden', text: '' });

    function updateChange() {
      const raw = cashInput.value.trim();
      if (!raw) {
        changeOut.className = 'hidden';
        changeOut.textContent = '';
        return;
      }
      const recvPaise = Math.round(Number(raw) * 100);
      if (!Number.isFinite(recvPaise) || recvPaise < 0) {
        changeOut.className = 'hidden';
        return;
      }
      const diff = recvPaise - opts.amountPaise;
      changeOut.className = diff >= 0 ? 'change-box' : 'change-box short';
      changeOut.textContent = diff >= 0 ? `Change ${formatPaise(diff)}` : `Short ${formatPaise(-diff)}`;
    }
    cashInput.addEventListener('input', updateChange);

    function close() {
      if (dialog.open) dialog.close();
      if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
    }

    const cashBtn = el('button', { type: 'button', class: 'primary big', text: 'Pay Cash' });
    const upiBtn = el('button', { type: 'button', class: 'secondary big', text: 'Pay UPI' });
    const cardBtn = el('button', { type: 'button', class: 'secondary big', text: 'Pay Card' });

    async function runPay(method) {
      if (method === 'UPI' && !upiCb.checked) {
        errEl.textContent = 'Tick "UPI money arrived" before recording UPI payment.';
        errEl.className = 'dialog-error';
        return;
      }
      if (method === 'CARD' && !cardCb.checked) {
        errEl.textContent = 'Tick "Card payment approved" before saving card payment.';
        errEl.className = 'dialog-error';
        return;
      }
      cashBtn.disabled = true;
      upiBtn.disabled = true;
      cardBtn.disabled = true;
      errEl.className = 'dialog-error hidden';
      try {
        await opts.onPay(method);
        close();
      } catch (e) {
        errEl.textContent = e.message;
        errEl.className = 'dialog-error';
        cashBtn.disabled = false;
        upiBtn.disabled = false;
        cardBtn.disabled = false;
        if (e && e.status === 401 && isAuthenticated) {
          close();
          showSessionExpiredLogin();
        }
      }
    }

    cashBtn.addEventListener('click', () => runPay('CASH'));
    upiBtn.addEventListener('click', () => runPay('UPI'));
    cardBtn.addEventListener('click', () => runPay('CARD'));
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });

    dialog.appendChild(el('div', { class: 'dialog-head' }, [
      el('h2', { text: opts.title }),
      el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', text: '×', onclick: close }),
    ]));
    dialog.appendChild(el('div', { class: 'dialog-body' }, [
      el('div', { class: 'pay-total-banner' }, [
        el('span', { class: 'bill-total-label', text: opts.amountLabel || 'Amount due' }),
        el('strong', { text: formatPaise(opts.amountPaise) }),
      ]),
      el('div', { class: 'cash-calc-row' }, [cashInput, changeOut]),
      el('label', { class: 'check-label' }, [upiCb, el('span', { text: 'UPI money arrived' })]),
      el('label', { class: 'check-label' }, [cardCb, el('span', { text: 'Card payment approved' })]),
      errEl,
      el('div', { class: 'action-grid-3' }, [cashBtn, upiBtn, cardBtn]),
    ]));
    document.body.appendChild(dialog);
    dialog.showModal();
    cashInput.focus();
  }

  // --- Menu, Categories, Favourites & Keyboard Quick-Code Entry ---
  function isItemAvailable(it) {
    return liveAvail[it.id] !== undefined ? liveAvail[it.id] : it.isAvailable;
  }

  function renderFilterPills() {
    const col = $('filterPills');
    clear(col);
    const addBtn = (id, label) => {
      col.appendChild(el('button', {
        type: 'button',
        class: activeCategory === id ? 'cat-btn active' : 'cat-btn',
        text: label,
        onclick: () => {
          activeCategory = id;
          renderFilterPills();
          renderMenuGrid();
        },
      }));
    };
    addBtn('ALL', 'All items');
    addBtn('FAV', 'Favourites');
    for (const c of menuSnapshot.categories || []) {
      addBtn(c.id, c.name);
    }
  }

  function filteredMenuItems() {
    const q = $('quickSearchInput').value.trim().toLowerCase();
    return (menuSnapshot.items || []).filter((it) => {
      if (!isItemAvailable(it)) return false;
      if (activeCategory === 'FAV' && !it.isFavourite) return false;
      if (activeCategory !== 'ALL' && activeCategory !== 'FAV' && it.categoryId !== activeCategory) return false;
      if (!q) return true;
      const code = (it.shortCode || '').toLowerCase();
      return it.name.toLowerCase().includes(q) || code.includes(q);
    });
  }

  function addItemToDraft(item, selectedOptions, itemNote, qty = 1) {
    const draft = getDraft();
    const optIds = selectedOptions.map((o) => o.id).sort();
    const matchKey = `${item.id}:${optIds.join(',')}:${itemNote || ''}`;
    const existing = draft.items.find((c) => `${c.menuItemId}:${c.modifierOptionIds.join(',')}:${c.itemNote || ''}` === matchKey);
    if (existing) {
      existing.quantity += qty;
    } else {
      const modSum = selectedOptions.reduce((s, o) => s + o.priceDeltaPaise, 0);
      draft.items.push({
        menuItemId: item.id,
        name: item.name,
        unitPaise: item.basePricePaise + modSum,
        quantity: qty,
        modifierOptionIds: optIds,
        modifierLabels: selectedOptions.map((o) => o.name),
        itemNote: itemNote || '',
      });
    }
    draft.key = uuid();
    renderBillPane();
  }

  function openModifierPicker(item, qty = 1) {
    const picker = $('modifierPicker');
    clear(picker);
    picker.className = 'modifier-box';
    picker.appendChild(el('h3', { text: `Options for ${item.name} (qty ${qty})` }));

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
        row.appendChild(el('label', { class: 'check-label' }, [
          cb,
          el('span', { text: `${opt.name}${opt.priceDeltaPaise > 0 ? ' (+' + formatPaise(opt.priceDeltaPaise) + ')' : ''}` }),
        ]));
      }
      picker.appendChild(row);
    }
    const noteInput = el('input', { type: 'text', placeholder: 'Item note (optional)' });
    picker.appendChild(el('div', { class: 'row' }, [
      noteInput,
      el('button', {
        type: 'button',
        class: 'primary',
        text: 'Add to bill',
        onclick: () => {
          const opts = [...selectedByGroup.values()].flat();
          addItemToDraft(item, opts, noteInput.value.trim(), qty);
          picker.className = 'modifier-box hidden';
          $('quickSearchInput').focus();
        },
      }),
      el('button', {
        type: 'button',
        text: 'Cancel',
        onclick: () => {
          picker.className = 'modifier-box hidden';
          $('quickSearchInput').focus();
        },
      }),
    ]));
    picker.scrollIntoView({ block: 'nearest' });
  }

  function renderMenuGrid() {
    const box = $('menuBox');
    clear(box);
    const items = filteredMenuItems();
    if (items.length === 0) {
      box.appendChild(el('div', { class: 'muted', text: 'No matching available items.' }));
      return;
    }
    for (const it of items) {
      const hasMods = Array.isArray(it.modifierGroupIds) && it.modifierGroupIds.length > 0;
      const topChildren = [
        it.shortCode ? el('span', { class: 'code-tag', text: it.shortCode }) : el('span', {}),
        it.isFavourite ? el('span', { class: 'fav-star', text: '★', 'aria-label': 'Favourite' }) : el('span', {}),
      ];
      box.appendChild(el('button', {
        type: 'button',
        class: 'menu-btn',
        onclick: () => (hasMods ? openModifierPicker(it, 1) : addItemToDraft(it, [], '', 1)),
      }, [
        el('div', { class: 'menu-btn-top' }, topChildren),
        el('div', { class: 'menu-btn-name', text: it.name }),
        el('div', { class: 'menu-btn-price', text: `${formatPaise(it.basePricePaise)}${hasMods ? ' · Options' : ''}` }),
      ]));
    }
  }

  function tryQuickAdd() {
    const raw = $('quickSearchInput').value.trim();
    if (!raw) return;
    let qty = 1;
    let token = raw;
    const mulMatch = raw.match(/^(\d{1,2})\*(.+)$/);
    if (mulMatch) {
      qty = Math.max(1, Number(mulMatch[1]));
      token = mulMatch[2].trim();
    }
    const upper = token.toUpperCase();
    const available = (menuSnapshot.items || []).filter(isItemAvailable);
    const exactCode = available.find((i) => (i.shortCode || '').toUpperCase() === upper);
    const exactName = available.find((i) => i.name.toLowerCase() === token.toLowerCase());
    const match = exactCode || exactName || (filteredMenuItems().length === 1 ? filteredMenuItems()[0] : null);
    if (!match) {
      notify(`No unique item matched "${raw}".`, 'warn');
      return;
    }
    const hasMods = Array.isArray(match.modifierGroupIds) && match.modifierGroupIds.length > 0;
    $('quickSearchInput').value = '';
    renderMenuGrid();
    if (hasMods) {
      openModifierPicker(match, qty);
    } else {
      addItemToDraft(match, [], '', qty);
      notify(`Added ${qty}x ${match.name}.`, 'ok');
    }
  }

  $('quickSearchInput').addEventListener('input', renderMenuGrid);
  $('quickSearchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      tryQuickAdd();
    }
  });
  $('quickAddBtn').addEventListener('click', tryQuickAdd);

  async function refreshMenu() {
    if (!currentCafeSlug) return;
    const data = await api(`/api/v1/public/${encodeURIComponent(currentCafeSlug)}/menu`);
    menuSnapshot = data.menu || { categories: [], items: [], modifierGroups: [] };
    liveAvail = data.liveAvailability || {};
    renderFilterPills();
    renderMenuGrid();
  }

  // --- Cash Change Calculator helper (used inside Orders tab) ---
  function buildCashChangeWidget(duePaise, draftObj) {
    const input = el('input', {
      type: 'number',
      step: '1',
      min: '0',
      placeholder: 'Cash received (Rs)',
      'aria-label': 'Cash received in rupees',
      value: draftObj.cashReceived,
    });
    const out = el('span', { class: 'hidden', text: '' });
    const update = () => {
      draftObj.cashReceived = input.value;
      const raw = input.value.trim();
      if (!raw) { out.className = 'hidden'; out.textContent = ''; return; }
      const recvPaise = Math.round(Number(raw) * 100);
      if (!Number.isFinite(recvPaise) || recvPaise < 0) { out.className = 'hidden'; return; }
      const diff = recvPaise - duePaise;
      out.className = diff >= 0 ? 'change-box' : 'change-box short';
      out.textContent = diff >= 0 ? `Change ${formatPaise(diff)}` : `Short ${formatPaise(-diff)}`;
    };
    input.addEventListener('input', update);
    update();
    return el('div', { class: 'cash-calc-row' }, [input, out]);
  }

  // --- HOME: Tables Screen (NO bill panel here) ---
  function renderTablesScreen() {
    const box = $('tableAreasBox');
    clear(box);
    if (tablesCache.length === 0) {
      box.appendChild(el('div', { class: 'card muted', text: 'No tables configured yet. Open Menu → Cafe Setup to add tables.' }));
      return;
    }

    const byArea = new Map();
    for (const t of tablesCache) {
      const area = t.area || 'Main';
      if (!byArea.has(area)) byArea.set(area, []);
      byArea.get(area).push(t);
    }

    for (const [area, list] of byArea.entries()) {
      const block = el('div', { class: 'area-block' }, [
        el('div', { class: 'area-heading', text: area }),
      ]);
      const grid = el('div', { class: 'table-grid' });
      for (const t of list) {
        const cls = `table-tile ${t.state.toLowerCase()}`;
        const statusText = STATE_LABELS[t.state] || t.state;
        const seatedText = t.seatedMinutes !== null && t.state !== 'FREE' ? `${t.seatedMinutes} min` : '—';
        const amtText = t.currentAmountPaise > 0 ? formatPaise(t.currentAmountPaise) : '';

        grid.appendChild(el('button', {
          type: 'button',
          class: cls,
          onclick: () => {
            selectedTarget = { kind: 'table', tableId: t.id };
            showScreen('order');
          },
        }, [
          el('div', { class: 'table-tile-head' }, [
            el('span', { class: 'table-tile-title', text: t.tableLabel }),
            el('span', { class: `badge ${t.state.toLowerCase()}`, text: statusText }),
          ]),
          el('div', { class: 'table-tile-meta' }, [
            el('span', { class: 'muted num', text: seatedText }),
            el('span', { class: 'table-tile-amt', text: amtText }),
          ]),
          t.unprintedKotItemCount > 0
            ? el('span', { class: 'badge accent', text: `${t.unprintedKotItemCount} new KOT` })
            : el('span', { class: 'muted', text: t.state === 'FREE' ? 'Tap to start order' : 'Tap to open bill' }),
        ]));
      }
      block.appendChild(grid);
      box.appendChild(block);
    }
  }

  // --- Takeaway Submit ---
  $('walkPhone').addEventListener('input', () => resetDraftKey('takeaway'));
  $('walkName').addEventListener('input', () => resetDraftKey('takeaway'));
  $('deviceSelect').addEventListener('change', () => {
    saveSelectedDevice(DEVICE_STORAGE_KEY, $('deviceSelect').value);
    resetDraftKey();
  });

  function clearTakeawayDraft() {
    draftCarts.set('takeaway', { key: uuid(), items: [] });
    $('walkPhone').value = '';
    $('walkName').value = '';
    customerFieldsOpen = false;
    $('walkInInputs').className = 'walkin-fields hidden';
    $('toggleCustomerBtn').textContent = '+ Add customer';
  }

  async function submitTakeaway(mode) {
    const draft = getDraft('takeaway');
    if (draft.items.length === 0) throw new Error('Add items before sending.');
    const order = await api('/api/v1/staff/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': draft.key },
      body: {
        deviceId: $('deviceSelect').value || undefined,
        customerPhone: $('walkPhone').value.trim() || undefined,
        customerName: $('walkName').value.trim() || undefined,
        items: draft.items.map((c) => ({
          menuItemId: c.menuItemId,
          quantity: c.quantity,
          modifierOptionIds: c.modifierOptionIds,
          ...(c.itemNote ? { itemNote: c.itemNote } : {}),
        })),
      },
    });
    if (mode === 'KITCHEN') {
      clearTakeawayDraft();
      showPostActionPrint(`Takeaway #${order.orderNumber} sent to kitchen.`, [
        { text: `Print Kitchen Ticket (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('order', order.orderId, 'KOT') },
      ]);
      await refreshLiveViews();
      return;
    }
    const settled = await api(`/api/v1/staff/orders/${encodeURIComponent(order.orderId)}/settle`, {
      method: 'POST',
      headers: { 'Idempotency-Key': uuid() },
      body: {
        method: mode,
        upiConfirmed: mode === 'UPI' ? true : undefined,
        cardConfirmed: mode === 'CARD' ? true : undefined,
        deviceId: $('deviceSelect').value || undefined,
        expectedTotalPaise: order.totalPaise,
        expectedRemainingPaise: order.totalPaise,
      },
    });
    clearTakeawayDraft();
    showPostActionPrint(
      `Settled #${order.orderNumber} (${paymentMethodLabel(mode)})${settled.invoice ? ' (' + settled.invoice.invoiceNumber + ')' : ''}.`,
      [
        { text: `Print Receipt (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('order', order.orderId, 'RECEIPT') },
        { text: `Print Kitchen Ticket (${selectedWidth()}mm)`, onclick: () => openPrint('order', order.orderId, 'KOT') },
      ],
    );
    await refreshLiveViews();
  }

  async function sendTableRound(table) {
    const draft = getDraft(table.id);
    if (draft.items.length === 0) throw new Error('Add items first.');
    const order = await api(`/api/v1/staff/tables/${encodeURIComponent(table.id)}/orders`, {
      method: 'POST',
      headers: { 'Idempotency-Key': draft.key },
      body: {
        deviceId: $('deviceSelect').value || undefined,
        items: draft.items.map((c) => ({
          menuItemId: c.menuItemId,
          quantity: c.quantity,
          modifierOptionIds: c.modifierOptionIds,
          ...(c.itemNote ? { itemNote: c.itemNote } : {}),
        })),
      },
    });
    draftCarts.set(table.id, { key: uuid(), items: [] });
    const sessionId = order.tableSessionId;
    showPostActionPrint(`Sent to kitchen for Table ${table.tableLabel} (#${order.orderNumber}).`, [
      { text: `Print Kitchen Ticket (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('session', sessionId, 'KOT') },
      { text: 'Reprint last KOT', onclick: () => openPrint('session', sessionId, 'REPRINT_KOT') },
    ]);
    await refreshLiveViews();
  }

  // --- Bill Panel: Clearly Separated Sent vs Unsent Items ---
  function renderDraftGroup() {
    const draft = getDraft();
    const box = $('draftItemsBox');
    clear(box);
    if (draft.items.length === 0) return 0;

    const grp = el('div', { class: 'bill-group unsent' }, [
      el('div', { class: 'bill-section-head' }, [
        el('span', { class: 'bill-section-label', text: 'Unsent items' }),
        el('span', { class: 'badge accent', text: `${draft.items.reduce((s, c) => s + c.quantity, 0)}` }),
      ]),
    ]);
    let total = 0;
    for (let i = 0; i < draft.items.length; i++) {
      const c = draft.items[i];
      total += c.unitPaise * c.quantity;
      const subParts = [];
      if (c.modifierLabels.length) subParts.push(c.modifierLabels.join(', '));
      if (c.itemNote) subParts.push(`Note: ${c.itemNote}`);
      subParts.push(formatPaise(c.unitPaise * c.quantity));

      grp.appendChild(el('div', { class: 'bill-row' }, [
        el('div', {}, [
          el('div', { class: 'bill-row-name', text: c.name }),
          el('div', { class: 'bill-row-sub num', text: subParts.join(' · ') }),
        ]),
        el('div', { class: 'qty-stepper' }, [
          el('button', {
            type: 'button',
            'aria-label': `Decrease ${c.name}`,
            text: '−',
            onclick: () => {
              if (c.quantity > 1) c.quantity -= 1;
              else draft.items.splice(i, 1);
              draft.key = uuid();
              renderBillPane();
            },
          }),
          el('span', { class: 'qty-val', text: String(c.quantity) }),
          el('button', {
            type: 'button',
            'aria-label': `Increase ${c.name}`,
            text: '+',
            onclick: () => {
              c.quantity += 1;
              draft.key = uuid();
              renderBillPane();
            },
          }),
        ]),
      ]));
    }
    box.appendChild(grp);
    return total;
  }

  function renderSentGroup(session) {
    const box = $('sentItemsBox');
    clear(box);
    if (!session || session.orderCount === 0) return;

    const canAdjust = !session.invoice;
    const grp = el('div', { class: 'bill-group sent' }, [
      el('div', { class: 'bill-section-head' }, [
        el('span', { class: 'bill-section-label', text: 'Sent to kitchen' }),
        el('span', { class: 'badge', text: `${session.orderCount} round${session.orderCount === 1 ? '' : 's'}` }),
      ]),
    ]);

    for (const o of session.orders || []) {
      for (const it of o.items || []) {
        const activeQty = it.activeQuantity ?? it.quantity;
        const metaParts = [];
        if (it.removedQuantity > 0) metaParts.push(`${it.removedQuantity} cancelled`);
        if (it.kotPrintedAt === null && activeQty > 0) metaParts.push('new KOT');
        const isCancelled = activeQty === 0 || it.isCancelled;

        grp.appendChild(el('div', { class: 'bill-row' }, [
          el('div', {}, [
            el('div', {
              class: isCancelled ? 'cancelled-item' : 'bill-row-name',
              text: isCancelled ? `CANCELLED: ${it.originalQuantity ?? it.quantity}x ${it.name}` : `${activeQty}x ${it.name}`,
            }),
            metaParts.length > 0 ? el('div', { class: 'bill-row-sub', text: metaParts.join(' · ') }) : null,
          ]),
          el('div', { class: 'bill-row-controls' }, [
            el('span', { class: 'num', text: formatPaise(it.lineTotalPaise) }),
            canAdjust && activeQty > 0
              ? el('button', {
                  type: 'button',
                  class: 'danger icon-btn',
                  title: 'Remove or reduce item',
                  'aria-label': `Remove or reduce ${it.name}`,
                  text: '−',
                  onclick: async () => {
                    const res = await openDialog({
                      title: `Remove or reduce: ${it.name}`,
                      description: 'This adjustment is audit logged and sent to the kitchen.',
                      quantity: { label: 'Quantity to remove', min: 1, max: activeQty, initial: 1 },
                      reasons: ['Guest changed mind', 'Wrong item', 'Out of stock', 'Duplicate entry', 'Quality issue'],
                      textLabel: 'Reason (required)',
                      textPlaceholder: 'Why is this item being removed?',
                      textRequired: true,
                      textMinLength: 2,
                      confirmText: 'Remove item',
                      confirmDanger: true,
                    });
                    if (!res) return;
                    try {
                      await api(`/api/v1/staff/orders/${encodeURIComponent(it.orderId)}/items/${encodeURIComponent(it.id)}/adjust`, {
                        method: 'POST',
                        body: { reduceByQuantity: res.quantity, reason: res.text },
                      });
                      notify(`Adjusted ${it.name} (−${res.quantity}). Kitchen notified.`, 'ok');
                      await refreshLiveViews();
                    } catch (e) { handleActionError(e); }
                  },
                })
              : null,
          ]),
        ]));
      }
    }
    box.appendChild(grp);
  }

  function renderSessionMore(table, session, sDraft) {
    const freeTables = tablesCache.filter((t) => t.id !== table.id && t.state === 'FREE');
    const moveSel = el('select', { 'aria-label': 'Move bill to table' }, [
      el('option', { value: '', text: freeTables.length ? 'Move to table…' : 'No free tables' }),
      ...freeTables.map((ft) => el('option', { value: ft.id, text: `${ft.tableLabel} (${ft.area})` })),
    ]);
    moveSel.value = sDraft.moveTargetId;
    moveSel.addEventListener('change', () => { sDraft.moveTargetId = moveSel.value; });

    const splitAmt = el('input', { type: 'number', step: '0.01', placeholder: 'Split Rs', 'aria-label': 'Split amount in rupees', value: sDraft.splitAmt });
    splitAmt.addEventListener('input', () => { sDraft.splitAmt = splitAmt.value; });
    const splitMethod = el('select', { 'aria-label': 'Split payment method' }, [
      el('option', { value: 'CASH', text: 'Cash' }),
      el('option', { value: 'UPI', text: 'UPI' }),
      el('option', { value: 'CARD', text: 'Card' }),
    ]);
    splitMethod.value = sDraft.splitMethod;
    const splitUpiCb = el('input', { type: 'checkbox' });
    splitUpiCb.checked = sDraft.splitUpiConfirmed;
    splitUpiCb.addEventListener('change', () => { sDraft.splitUpiConfirmed = splitUpiCb.checked; });
    const splitUpiWrap = el('label', { class: splitMethod.value === 'UPI' ? 'check-label' : 'check-label hidden' }, [
      splitUpiCb,
      el('span', { text: 'Money arrived' }),
    ]);
    const splitCardCb = el('input', { type: 'checkbox' });
    splitCardCb.checked = sDraft.splitCardConfirmed;
    splitCardCb.addEventListener('change', () => { sDraft.splitCardConfirmed = splitCardCb.checked; });
    const splitCardWrap = el('label', { class: splitMethod.value === 'CARD' ? 'check-label' : 'check-label hidden' }, [
      splitCardCb,
      el('span', { text: 'Card payment approved' }),
    ]);
    splitMethod.addEventListener('change', () => {
      sDraft.splitMethod = splitMethod.value;
      splitUpiWrap.className = splitMethod.value === 'UPI' ? 'check-label' : 'check-label hidden';
      splitCardWrap.className = splitMethod.value === 'CARD' ? 'check-label' : 'check-label hidden';
    });

    const more = el('details', { class: 'more-box' }, [
      el('summary', { text: 'More' }),
      el('div', { class: 'more-body' }, [
        session.closedAt === null ? el('div', { class: 'row' }, [
          moveSel,
          el('button', {
            type: 'button',
            text: 'Move bill',
            onclick: async () => {
              if (!moveSel.value) { notify('Choose a free target table first.', 'warn'); return; }
              const target = freeTables.find((ft) => ft.id === moveSel.value);
              const res = await openDialog({
                title: `Move ${table.tableLabel} to ${target ? target.tableLabel : 'table'}`,
                description: 'Moves all orders on this open bill and notifies the kitchen.',
                reasons: ['Larger table', 'Window / patio seat', 'Noise / AC preference', 'Merged group'],
                textLabel: 'Reason (optional)',
                textPlaceholder: 'Optional note',
                textRequired: false,
                confirmText: 'Move bill',
              });
              if (!res) return;
              try {
                const moved = await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/move`, {
                  method: 'POST',
                  body: { targetTableId: moveSel.value, ...(res.text ? { reason: res.text } : {}) },
                });
                selectedTarget = { kind: 'table', tableId: moved.tableId };
                sDraft.moveTargetId = '';
                notify(`Moved bill from ${moved.fromTableLabel} to ${moved.tableLabel}.`, 'ok');
                await refreshLiveViews();
              } catch (e) { handleActionError(e); }
            },
          }),
        ]) : null,
        session.remainingPaise > 0 ? el('div', { class: 'row' }, [
          splitMethod,
          splitAmt,
          splitUpiWrap,
          splitCardWrap,
          el('button', {
            type: 'button',
            text: 'Split pay',
            onclick: async () => {
              try {
                if (splitMethod.value === 'UPI' && !splitUpiCb.checked) {
                  throw new Error('Tick "Money arrived" to confirm UPI split payment.');
                }
                if (splitMethod.value === 'CARD' && !splitCardCb.checked) {
                  throw new Error('Tick "Card payment approved" before saving card split payment.');
                }
                await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/settle`, {
                  method: 'POST',
                  headers: { 'Idempotency-Key': uuid() },
                  body: {
                    method: splitMethod.value,
                    upiConfirmed: splitMethod.value === 'UPI' ? true : undefined,
                    cardConfirmed: splitMethod.value === 'CARD' ? true : undefined,
                    amountPaise: parseRupeesToPaise(splitAmt.value),
                    expectedTotalPaise: session.totalPaise,
                    expectedRemainingPaise: session.remainingPaise,
                    deviceId: $('deviceSelect').value || undefined,
                  },
                });
                sDraft.splitAmt = '';
                sDraft.splitUpiConfirmed = false;
                sDraft.splitCardConfirmed = false;
                await refreshLiveViews();
              } catch (e) { handleActionError(e); }
            },
          }),
        ]) : null,
        el('div', { class: 'row' }, [
          el('button', { type: 'button', text: 'Print Bill', onclick: () => openPrint('session', session.id, 'RECEIPT') }),
          table.unprintedKotItemCount > 0 ? el('button', {
            type: 'button',
            text: `Print Kitchen Ticket (${table.unprintedKotItemCount} new)`,
            onclick: () => openPrint('session', session.id, 'KOT'),
          }) : null,
          session.lastKotPrintedAt ? el('button', {
            type: 'button',
            text: 'Reprint last KOT',
            onclick: () => openPrint('session', session.id, 'REPRINT_KOT'),
          }) : null,
          session.remainingPaise > 0 ? el('button', {
            type: 'button',
            text: 'Discount 10%',
            onclick: async () => {
              const res = await openDialog({
                title: `Apply 10% discount to ${table.tableLabel}`,
                reasons: ['Regular guest', 'Service recovery', 'Staff meal', 'Promo offer'],
                textLabel: 'Reason (required)',
                textPlaceholder: 'Reason for discount',
                textRequired: true,
                confirmText: 'Apply discount',
              });
              if (!res) return;
              try {
                await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/discount`, {
                  method: 'POST',
                  body: { discountType: 'PERCENT_BPS', discountValue: 1000, reason: res.text },
                });
                await refreshLiveViews();
              } catch (e) { handleActionError(e); }
            },
          }) : null,
          session.remainingPaise > 0 ? el('button', {
            type: 'button',
            class: 'danger',
            text: 'Waive balance',
            onclick: async () => {
              const res = await openDialog({
                title: `Waive remaining balance (${formatPaise(session.remainingPaise)})`,
                description: 'Manager or Owner only. This action is audit logged.',
                reasons: ['No-show write-off', 'Service recovery', 'Owner comp', 'Billing correction'],
                textLabel: 'Reason (required)',
                textPlaceholder: 'Reason for waiving balance',
                textRequired: true,
                confirmText: 'Waive balance',
                confirmDanger: true,
              });
              if (!res) return;
              try {
                await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/waive`, {
                  method: 'POST',
                  body: { reason: res.text },
                });
                await refreshLiveViews();
              } catch (e) { handleActionError(e); }
            },
          }) : null,
          el('button', {
            type: 'button',
            text: 'UPI Link',
            onclick: async () => {
              try {
                const qr = await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/upi-qr`);
                notify(`UPI (${formatPaise(qr.amountPaise)}): ${qr.qrPayload}`, 'ok');
              } catch (e) { handleActionError(e); }
            },
          }),
        ]),
      ]),
    ]);
    more.open = openSessionMoreIds.has(session.id);
    more.addEventListener('toggle', () => {
      if (more.open) openSessionMoreIds.add(session.id);
      else openSessionMoreIds.delete(session.id);
    });
    return more;
  }

  function renderBillTotals(label, amountPaise, subText) {
    const box = $('billTotalsBox');
    clear(box);
    box.appendChild(el('div', { class: 'bill-total-row' }, [
      el('span', { class: 'bill-total-label', text: label }),
      el('span', { class: 'bill-total-amount', text: formatPaise(amountPaise) }),
    ]));
    if (subText) box.appendChild(el('div', { class: 'bill-total-sub', text: subText }));
  }

  function renderBillPane() {
    const actions = $('billActionsBox');
    clear(actions);

    const draftSubtotal = renderDraftGroup();

    // TAKEAWAY
    if (selectedTarget.kind === 'takeaway') {
      $('orderTargetTitle').textContent = 'Takeaway';
      $('orderTargetBadge').className = 'badge accent';
      $('orderTargetBadge').textContent = 'New';
      $('orderTargetMeta').textContent = 'One tap adds items';
      clear($('sentItemsBox'));
      $('customerToggleWrap').className = 'customer-toggle-wrap';
      $('walkInInputs').className = customerFieldsOpen ? 'walkin-fields' : 'walkin-fields hidden';
      $('toggleCustomerBtn').textContent = customerFieldsOpen ? '− Hide customer' : '+ Add customer';

      renderBillTotals('Total', draftSubtotal, draftSubtotal > 0 ? 'Est. subtotal — tax calculated by server.' : 'Tap items to add.');

      if (draftSubtotal > 0) {
        const sendBtn = el('button', { type: 'button', class: 'big primary action-full', text: 'Send to Kitchen' });
        sendBtn.addEventListener('click', withBusy(sendBtn, () => submitTakeaway('KITCHEN')));
        actions.appendChild(sendBtn);
        actions.appendChild(el('button', {
          type: 'button',
          class: 'secondary action-full',
          text: 'Take Payment',
          onclick: () => openTakePaymentDialog({
            title: 'Takeaway Payment',
            amountLabel: 'Est. subtotal',
            amountPaise: draftSubtotal,
            onPay: (method) => submitTakeaway(method),
          }),
        }));
      }
      return;
    }

    // TABLE
    $('customerToggleWrap').className = 'customer-toggle-wrap hidden';
    const table = tablesCache.find((t) => t.id === selectedTarget.tableId);
    if (!table) {
      showScreen('tables');
      return;
    }

    $('orderTargetTitle').textContent = `Table ${table.tableLabel}`;
    $('orderTargetBadge').className = `badge ${table.state.toLowerCase()}`;
    $('orderTargetBadge').textContent = STATE_LABELS[table.state] || table.state;
    $('orderTargetMeta').textContent = `${table.area}${table.seatedMinutes !== null && table.state !== 'FREE' ? ` · ${table.seatedMinutes} min seated` : ''}`;

    const session = table.activeSession || (table.unpaidSessions && table.unpaidSessions[0]) || null;
    renderSentGroup(session);

    // 1. FREE table
    if (table.state === 'FREE') {
      renderBillTotals('Total', draftSubtotal, draftSubtotal > 0 ? 'Tap Send to Kitchen to open table.' : 'Tap items to open this table.');
      if (draftSubtotal > 0) {
        const sendBtn = el('button', { type: 'button', class: 'big primary action-full', text: 'Send to Kitchen' });
        sendBtn.addEventListener('click', withBusy(sendBtn, () => sendTableRound(table)));
        actions.appendChild(sendBtn);
      }
      return;
    }

    if (!session) return;
    const sDraft = getSessionDraft(session.id);

    const isPartPaid = session.remainingPaise > 0 && session.paidPaise > 0;
    const displayAmt = isPartPaid ? session.remainingPaise : session.totalPaise;
    const paidMethodsText = formatPaidMethodsSummary(session.payments);
    const subText = isPartPaid
      ? `Total ${formatPaise(session.totalPaise)} · Paid ${formatPaise(session.paidPaise)}${paidMethodsText ? ` (${paidMethodsText})` : ''}`
      : (draftSubtotal > 0
          ? `+${formatPaise(draftSubtotal)} unsent`
          : (paidMethodsText
              ? `${session.orderCount} round${session.orderCount === 1 ? '' : 's'} · ${paidMethodsText}`
              : `${session.orderCount} round${session.orderCount === 1 ? '' : 's'} sent`));
    renderBillTotals(isPartPaid ? 'Remaining' : 'Total', displayAmt, subText);

    // Unsent items on an open table -> primary action is always "Send to Kitchen"
    if (draftSubtotal > 0 && session.closedAt === null) {
      const sendBtn = el('button', { type: 'button', class: 'big primary action-full', text: 'Send to Kitchen' });
      sendBtn.addEventListener('click', withBusy(sendBtn, () => sendTableRound(table)));
      actions.appendChild(sendBtn);
      actions.appendChild(renderSessionMore(table, session, sDraft));
      return;
    }

    // 2. RUNNING or UNPAID (bill not yet printed) -> primary action: "Print Bill"
    if (table.state === 'RUNNING' || table.state === 'UNPAID') {
      const printBillBtn = el('button', { type: 'button', class: 'big primary action-full', text: 'Print Bill' });
      printBillBtn.addEventListener('click', withBusy(printBillBtn, async () => {
        openPrint('session', session.id, 'RECEIPT');
        setTimeout(() => refreshLiveViews().catch(() => {}), 600);
      }));
      actions.appendChild(printBillBtn);
      const pendingKotCount = countUnprintedPendingKotItems(session);
      if (pendingKotCount > 0) {
        actions.appendChild(el('button', {
          type: 'button',
          class: 'secondary action-full',
          text: `Print Kitchen Ticket (${pendingKotCount} new)`,
          onclick: () => openPrint('session', session.id, 'KOT'),
        }));
      }
      actions.appendChild(renderSessionMore(table, session, sDraft));
      return;
    }

    // 3. BILL_PRINTED -> primary action: "Take Payment"
    if (table.state === 'BILL_PRINTED') {
      const payKeyCash = uuid();
      const payKeyUpi = uuid();
      const payKeyCard = uuid();
      actions.appendChild(el('button', {
        type: 'button',
        class: 'big primary action-full',
        text: 'Take Payment',
        onclick: () => openTakePaymentDialog({
          title: `Table ${table.tableLabel} Payment`,
          amountLabel: isPartPaid ? 'Remaining balance' : 'Total bill',
          amountPaise: session.remainingPaise,
          onPay: async (method) => {
            const res = await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/settle`, {
              method: 'POST',
              headers: { 'Idempotency-Key': method === 'UPI' ? payKeyUpi : (method === 'CARD' ? payKeyCard : payKeyCash) },
              body: {
                method,
                upiConfirmed: method === 'UPI' ? true : undefined,
                cardConfirmed: method === 'CARD' ? true : undefined,
                deviceId: $('deviceSelect').value || undefined,
                expectedTotalPaise: session.totalPaise,
                expectedRemainingPaise: session.remainingPaise,
              },
            });
            showPostActionPrint(`Table ${table.tableLabel} paid (${paymentMethodLabel(method)})${res.invoice ? ' (' + res.invoice.invoiceNumber + ')' : ''}.`, [
              { text: `Print Receipt (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('session', session.id, 'RECEIPT') },
            ]);
            await refreshLiveViews();
          },
        }),
      }));
      actions.appendChild(el('button', {
        type: 'button',
        class: 'secondary action-full',
        text: 'Reprint Bill',
        onclick: () => openPrint('session', session.id, 'RECEIPT'),
      }));
      actions.appendChild(renderSessionMore(table, session, sDraft));
      return;
    }

    // 4. PAID -> primary action: "Clear Table"
    if (table.state === 'PAID') {
      const clearBtn = el('button', { type: 'button', class: 'big primary action-full', text: 'Clear Table' });
      clearBtn.addEventListener('click', withBusy(clearBtn, async () => {
        await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/close`, { method: 'POST' });
        notify(`Table ${table.tableLabel} is now free.`, 'ok');
        await refreshLiveViews();
        showScreen('tables');
      }));
      actions.appendChild(clearBtn);
      actions.appendChild(el('button', {
        type: 'button',
        class: 'secondary action-full',
        text: 'Reprint Receipt',
        onclick: () => openPrint('session', session.id, 'RECEIPT'),
      }));
    }
  }

  function renderOrderScreen() {
    renderFilterPills();
    renderMenuGrid();
    renderBillPane();
  }

  // --- Orders Queue Screen ---
  function renderOrderCard(o) {
    const draft = getOrderDraft(o.orderId);
    const primaryRow = el('div', { class: 'row' });
    const addBig = (label, cls, fn) => {
      const b = el('button', { type: 'button', class: `big ${cls || ''}`, text: label });
      b.addEventListener('click', withBusy(b, fn));
      primaryRow.appendChild(b);
    };

    const remainingPaise = typeof o.remainingPaise === 'number' ? o.remainingPaise : o.totalPaise;
    const isUnpaid = ['UNPAID', 'PARTIALLY_PAID', 'PENDING_VERIFICATION', 'FAILED'].includes(o.paymentStatus);
    const isDineIn = Boolean(o.tableLabel);
    const isVoid = o.orderStatus === 'CANCELLED' || o.orderStatus === 'REJECTED' || o.orderStatus === 'EXPIRED';

    if (o.orderStatus === 'PENDING_ACK') {
      addBig('Confirm Order', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/ack`, { method: 'POST', body: { deviceId: $('deviceSelect').value || undefined } });
        await refreshLiveViews();
      });
    } else if (o.orderStatus === 'PENDING_ACCEPTANCE') {
      addBig('Accept Order', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/accept`, { method: 'POST' });
        await refreshLiveViews();
      });
    } else if (o.orderStatus === 'PREPARING') {
      addBig('Mark Ready', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/ready`, { method: 'POST' });
        await refreshLiveViews();
      });
    } else if (!isDineIn && isUnpaid && !isVoid && remainingPaise > 0) {
      const cashKey = uuid();
      const upiKey = uuid();
      const cardKey = uuid();
      const upiCb = el('input', { type: 'checkbox' });
      upiCb.checked = draft.upiArrived;
      upiCb.addEventListener('change', () => { draft.upiArrived = upiCb.checked; });
      const cardCb = el('input', { type: 'checkbox' });
      cardCb.checked = draft.cardApproved;
      cardCb.addEventListener('change', () => { draft.cardApproved = cardCb.checked; });

      addBig(`Cash ${formatPaise(remainingPaise)}`, 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/settle`, {
          method: 'POST',
          headers: { 'Idempotency-Key': cashKey },
          body: {
            method: 'CASH',
            deviceId: $('deviceSelect').value || undefined,
            expectedTotalPaise: o.totalPaise,
            expectedRemainingPaise: remainingPaise,
          },
        });
        draft.upiArrived = false;
        draft.cardApproved = false;
        draft.cashReceived = '';
        showPostActionPrint(`Settled #${o.orderNumber} (Cash).`, [
          { text: `Print Receipt (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('order', o.orderId, 'RECEIPT') },
        ]);
        await refreshLiveViews();
      });
      primaryRow.appendChild(el('label', { class: 'check-label' }, [upiCb, el('span', { text: 'UPI arrived' })]));
      addBig(`UPI ${formatPaise(remainingPaise)}`, 'secondary', async () => {
        if (!upiCb.checked) throw new Error('Tick "UPI arrived" first.');
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/settle`, {
          method: 'POST',
          headers: { 'Idempotency-Key': upiKey },
          body: {
            method: 'UPI',
            upiConfirmed: true,
            deviceId: $('deviceSelect').value || undefined,
            expectedTotalPaise: o.totalPaise,
            expectedRemainingPaise: remainingPaise,
          },
        });
        draft.upiArrived = false;
        draft.cardApproved = false;
        showPostActionPrint(`Settled #${o.orderNumber} (UPI).`, [
          { text: `Print Receipt (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('order', o.orderId, 'RECEIPT') },
        ]);
        await refreshLiveViews();
      });
      primaryRow.appendChild(el('label', { class: 'check-label' }, [cardCb, el('span', { text: 'Card payment approved' })]));
      addBig(`Card ${formatPaise(remainingPaise)}`, 'secondary', async () => {
        if (!cardCb.checked) throw new Error('Tick "Card payment approved" first.');
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/settle`, {
          method: 'POST',
          headers: { 'Idempotency-Key': cardKey },
          body: {
            method: 'CARD',
            cardConfirmed: true,
            deviceId: $('deviceSelect').value || undefined,
            expectedTotalPaise: o.totalPaise,
            expectedRemainingPaise: remainingPaise,
          },
        });
        draft.upiArrived = false;
        draft.cardApproved = false;
        showPostActionPrint(`Settled #${o.orderNumber} (Card).`, [
          { text: `Print Receipt (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('order', o.orderId, 'RECEIPT') },
        ]);
        await refreshLiveViews();
      });
    } else if (o.orderStatus === 'READY') {
      addBig('Complete', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/complete`, { method: 'POST' });
        await refreshLiveViews();
      });
    }

    const splitAmt = el('input', { type: 'number', step: '0.01', placeholder: 'Split Rs', value: draft.splitAmt });
    splitAmt.addEventListener('input', () => { draft.splitAmt = splitAmt.value; });
    const splitMethod = el('select', {}, [
      el('option', { value: 'CASH', text: 'Cash' }),
      el('option', { value: 'UPI', text: 'UPI' }),
      el('option', { value: 'CARD', text: 'Card' }),
    ]);
    splitMethod.value = draft.splitMethod;
    const splitUpiCb = el('input', { type: 'checkbox' });
    splitUpiCb.checked = draft.splitUpiConfirmed;
    splitUpiCb.addEventListener('change', () => { draft.splitUpiConfirmed = splitUpiCb.checked; });
    const splitUpiWrap = el('label', { class: splitMethod.value === 'UPI' ? 'check-label' : 'check-label hidden' }, [
      splitUpiCb,
      el('span', { text: 'Money arrived' }),
    ]);
    const splitCardCb = el('input', { type: 'checkbox' });
    splitCardCb.checked = draft.splitCardConfirmed;
    splitCardCb.addEventListener('change', () => { draft.splitCardConfirmed = splitCardCb.checked; });
    const splitCardWrap = el('label', { class: splitMethod.value === 'CARD' ? 'check-label' : 'check-label hidden' }, [
      splitCardCb,
      el('span', { text: 'Card payment approved' }),
    ]);
    splitMethod.addEventListener('change', () => {
      draft.splitMethod = splitMethod.value;
      splitUpiWrap.className = splitMethod.value === 'UPI' ? 'check-label' : 'check-label hidden';
      splitCardWrap.className = splitMethod.value === 'CARD' ? 'check-label' : 'check-label hidden';
    });

    const more = el('details', { class: 'more-box' }, [
      el('summary', { text: 'More' }),
      el('div', { class: 'more-body' }, [
        el('div', { class: 'row' }, [
          el('button', { type: 'button', text: `Print Receipt (${selectedWidth()}mm)`, onclick: () => openPrint('order', o.orderId, 'RECEIPT') }),
          el('button', { type: 'button', text: `Print KOT (${selectedWidth()}mm)`, onclick: () => openPrint('order', o.orderId, 'KOT') }),
        ]),
        !isDineIn && isUnpaid && !isVoid ? el('div', { class: 'row' }, [
          splitMethod,
          splitAmt,
          splitUpiWrap,
          splitCardWrap,
          el('button', {
            type: 'button',
            text: 'Split pay',
            onclick: async () => {
              try {
                if (splitMethod.value === 'UPI' && !splitUpiCb.checked) {
                  throw new Error('Tick "Money arrived" to confirm UPI split payment.');
                }
                if (splitMethod.value === 'CARD' && !splitCardCb.checked) {
                  throw new Error('Tick "Card payment approved" before saving card split payment.');
                }
                await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/settle`, {
                  method: 'POST',
                  headers: { 'Idempotency-Key': uuid() },
                  body: {
                    method: splitMethod.value,
                    upiConfirmed: splitMethod.value === 'UPI' ? true : undefined,
                    cardConfirmed: splitMethod.value === 'CARD' ? true : undefined,
                    amountPaise: parseRupeesToPaise(splitAmt.value),
                    expectedTotalPaise: o.totalPaise,
                    expectedRemainingPaise: remainingPaise,
                    deviceId: $('deviceSelect').value || undefined,
                  },
                });
                draft.splitAmt = '';
                draft.splitUpiConfirmed = false;
                draft.splitCardConfirmed = false;
                await refreshLiveViews();
              } catch (e) { handleActionError(e); }
            },
          }),
          el('button', {
            type: 'button',
            text: 'Discount 10%',
            onclick: async () => {
              const res = await openDialog({
                title: `Apply 10% discount to #${o.orderNumber}`,
                reasons: ['Regular guest', 'Service recovery', 'Staff meal', 'Promo offer'],
                textLabel: 'Reason (required)',
                textPlaceholder: 'Reason for discount',
                textRequired: true,
                confirmText: 'Apply discount',
              });
              if (!res) return;
              try {
                await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/discount`, {
                  method: 'POST',
                  body: { discountType: 'PERCENT_BPS', discountValue: 1000, reason: res.text },
                });
                await refreshLiveViews();
              } catch (e) { handleActionError(e); }
            },
          }),
          el('button', {
            type: 'button',
            class: 'danger',
            text: 'Waive',
            onclick: async () => {
              const res = await openDialog({
                title: `Waive balance for #${o.orderNumber}`,
                description: 'Manager or Owner only. This action is audit logged.',
                reasons: ['No-show write-off', 'Service recovery', 'Owner comp', 'Billing correction'],
                textLabel: 'Reason (required)',
                textPlaceholder: 'Reason for waiving balance',
                textRequired: true,
                confirmText: 'Waive balance',
                confirmDanger: true,
              });
              if (!res) return;
              try {
                await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/waive`, {
                  method: 'POST',
                  body: { reason: res.text },
                });
                await refreshLiveViews();
              } catch (e) { handleActionError(e); }
            },
          }),
        ]) : isDineIn ? el('div', { class: 'muted', text: 'Dine-in order — open its table to settle.' }) : null,
      ]),
    ]);
    more.open = openOrderMoreIds.has(o.orderId);
    more.addEventListener('toggle', () => {
      if (more.open) openOrderMoreIds.add(o.orderId);
      else openOrderMoreIds.delete(o.orderId);
    });

    const paidMethodsText = formatPaidMethodsSummary(o.payments);
    const summaryText = o.paidPaise > 0
      ? `Total ${formatPaise(o.totalPaise)} · Paid ${formatPaise(o.paidPaise)}${paidMethodsText ? ` (${paidMethodsText})` : ''} · Remaining ${formatPaise(remainingPaise)}`
      : formatPaise(o.totalPaise);

    const timeStr = formatLocalTime(o.createdAt);
    const itemsText = (o.items || []).map(formatItemSummary).join(', ');

    return el('div', { class: 'card stack-sm' }, [
      el('div', { class: 'row-between' }, [
        el('div', { class: 'row' }, [
          el('strong', { text: `#${o.orderNumber}` }),
          timeStr ? el('span', { class: 'muted num', text: timeStr }) : null,
        ]),
        el('div', { class: 'row' }, [
          el('span', { class: 'badge', text: channelLabel(o.channel) }),
          el('span', { class: 'badge running', text: orderStatusLabel(o.orderStatus) }),
          el('span', { class: `badge ${o.paymentStatus === 'PAID' ? 'paid' : 'unpaid'}`, text: paymentStatusLabel(o.paymentStatus) }),
          o.tableLabel ? el('span', { class: 'badge accent', text: `Table ${o.tableLabel}` }) : null,
        ]),
      ]),
      el('div', {
        class: 'muted num',
        text: `${summaryText} — ${itemsText}`,
      }),
      !isDineIn && isUnpaid && !isVoid && remainingPaise > 0 && o.orderStatus !== 'PENDING_ACK' && o.orderStatus !== 'PENDING_ACCEPTANCE' && o.orderStatus !== 'PREPARING'
        ? buildCashChangeWidget(remainingPaise, draft)
        : null,
      primaryRow,
      more,
    ]);
  }

  async function refreshTables() {
    const data = await api('/api/v1/staff/tables/overview');
    tablesCache = data.tables || [];
    renderTablesScreen();
    if (activeScreen === 'order') renderBillPane();
  }

  async function refreshOrders() {
    const data = await api('/api/v1/staff/orders');
    ordersCache = data.orders || [];
    const TERMINAL = new Set(['COMPLETED', 'CANCELLED', 'REJECTED', 'EXPIRED']);
    const activeOrders = ordersCache.filter((o) => !TERMINAL.has(o.orderStatus));
    const doneTodayOrders = ordersCache.filter((o) => TERMINAL.has(o.orderStatus) && isSameLocalDay(o.createdAt));

    staffNav.setOrdersCount(activeOrders.length);
    const box = $('ordersBox');
    clear(box);

    if (activeOrders.length === 0) {
      box.appendChild(el('div', { class: 'card muted', text: 'No active orders right now.' }));
    } else {
      for (const o of activeOrders) box.appendChild(renderOrderCard(o));
    }

    // Put completed / cancelled / rejected / expired orders under collapsed "Done today"
    const existingDone = document.getElementById('doneTodayWrap');
    const wasDoneOpen = existingDone ? existingDone.open : false;
    if (existingDone) existingDone.remove();
    if (doneTodayOrders.length > 0) {
      const doneGrid = el('div', { class: 'orders-grid' });
      for (const o of doneTodayOrders) doneGrid.appendChild(renderOrderCard(o));
      const details = el('details', { id: 'doneTodayWrap', class: 'more-box' }, [
        el('summary', { text: `Done today (${doneTodayOrders.length})` }),
        doneGrid,
      ]);
      details.open = wasDoneOpen;
      $('ordersInner').appendChild(details);
    }
  }

  async function refreshDevices() {
    const devs = await api('/api/v1/staff/devices');
    populatePhysicalDevices($('deviceSelect'), devs.devices || [], DEVICE_STORAGE_KEY);
  }

  async function refreshLiveViews() {
    await Promise.all([refreshTables(), refreshOrders()]);
  }

  async function refreshAll() {
    await refreshDevices();
    await Promise.all([refreshTables(), refreshOrders(), refreshMenu()]);
  }

  function scheduleLiveRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshLiveViews().catch(() => {});
    }, 200);
  }

  async function startLiveStream() {
    try {
      const snap = await api('/api/v1/staff/kitchen/snapshot');
      lastEventId = snap.lastEventId || '';
    } catch {
      lastEventId = '';
    }
    stopLiveStream();
    sse = new EventSource(`/api/v1/staff/kitchen/stream?lastEventId=${encodeURIComponent(lastEventId)}`);
    sse.addEventListener('order_status', () => scheduleLiveRefresh());
    sse.onerror = () => {};
  }

  // --- Wire Buttons ---
  $('backToTablesBtn').addEventListener('click', () => showScreen('tables'));
  $('ordersBackBtn').addEventListener('click', () => showScreen('tables'));
  $('dayEndBackBtn').addEventListener('click', () => showScreen('tables'));

  $('newTakeawayBtn').addEventListener('click', () => {
    selectedTarget = { kind: 'takeaway' };
    showScreen('order');
  });

  $('toggleCustomerBtn').addEventListener('click', () => {
    customerFieldsOpen = !customerFieldsOpen;
    $('walkInInputs').className = customerFieldsOpen ? 'walkin-fields' : 'walkin-fields hidden';
    $('toggleCustomerBtn').textContent = customerFieldsOpen ? '− Hide customer' : '+ Add customer';
    if (customerFieldsOpen) $('walkPhone').focus();
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || $('appSection').classList.contains('hidden')) return;
    if (document.querySelector('dialog[open]')) return;
    const k = e.key.toLowerCase();
    if (k === 't' || k === 'f') {
      e.preventDefault();
      showScreen('tables');
    } else if (k === 'q') {
      e.preventDefault();
      showScreen('orders');
    } else if (k === 'd') {
      e.preventDefault();
      showScreen('dayend');
    } else if (k === 'm') {
      e.preventDefault();
      const mb = $('staffMenuBtn');
      if (mb) mb.click();
    } else if (k === 'k') {
      e.preventDefault();
      showScreen('order');
      $('quickSearchInput').focus();
    } else if (k === 's' && activeScreen === 'order') {
      e.preventDefault();
      const draft = getDraft();
      if (draft.items.length === 0) return;
      if (selectedTarget.kind === 'takeaway') {
        submitTakeaway('KITCHEN').catch(handleActionError);
      } else {
        const tbl = tablesCache.find((t) => t.id === selectedTarget.tableId);
        if (tbl) sendTableRound(tbl).catch(handleActionError);
      }
    }
  });

  async function onAuthenticated(me) {
    isAuthenticated = true;
    confirmedLeave = false;
    currentRole = me.role;
    $('loginSection').classList.add('hidden');
    $('appSection').classList.remove('hidden');
    const canViewDash = me.role === 'OWNER' || me.role === 'MANAGER';
    $('dayEndDashboardLink').classList.toggle('hidden', !canViewDash);
    $('loginNotice').className = 'muted';
    $('loginNotice').textContent = 'Sign in to open billing and table service.';
    staffNav.setAuth(me);
    const cafeData = await api('/api/v1/staff/cafe');
    currentCafeSlug = cafeData.cafe.slug;
    await refreshAll();
    await startLiveStream();
    updateBannerSlot();
    showScreen(activeScreen);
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
      notify('Signed in.', 'ok');
    } catch (err) {
      notify(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  $('refreshAllBtn').addEventListener('click', withBusy($('refreshAllBtn'), async () => {
    await refreshAll();
    staffNav.closeMenu();
  }));

  $('previewDayEndBtn').addEventListener('click', withBusy($('previewDayEndBtn'), async () => {
    const d = await api(`/api/v1/staff/day-end/${encodeURIComponent($('dayEndDate').value)}`);
    const box = $('dayEndPreviewBox');
    clear(box);
    box.className = 'dash-kpi-grid';
    const addKpi = (label, value) => {
      box.appendChild(el('div', { class: 'kpi-box' }, [
        el('div', { class: 'kpi-label', text: label }),
        el('div', { class: 'kpi-value', text: value }),
      ]));
    };
    addKpi('Expected cash', formatPaise(d.expectedCashPaise));
    addKpi('Expected UPI', formatPaise(d.expectedUpiPaise));
    addKpi('Expected card', formatPaise(d.expectedCardPaise));
    addKpi('Drawer cash out', formatPaise(d.drawerCashOutPaise || 0));
    addKpi('Total sales', formatPaise(d.totalSalesPaise));
    addKpi('Tax', formatPaise(d.totalTaxPaise));
    addKpi('Refunds', formatPaise(d.totalRefundsPaise));
    addKpi('Waived', formatPaise(d.totalWaivedPaise));
    addKpi('Status', d.status);
    addKpi('Open orders', String(d.unclosedOrdersCount));
    addKpi('Unsettled bills', String(d.unsettledSessionsCount));
    addKpi('Unacked mismatches', String(d.unacknowledgedMismatchCount));
  }));

  $('closeDayEndBtn').addEventListener('click', withBusy($('closeDayEndBtn'), async () => {
    const res = await api(`/api/v1/staff/day-end/${encodeURIComponent($('dayEndDate').value)}/close`, {
      method: 'POST',
      body: {
        countedCashPaise: Math.round(Number($('countedCashRs').value || 0) * 100),
        overrideReason: $('overrideReason').value.trim() || null,
      },
    });
    notify(`Day-end closed. Cash variance: ${formatPaise(res.cashVariancePaise)}.`, 'ok');
  }));

  updateBannerSlot();
  api('/api/v1/auth/staff/me', { skipAuthHandler: true }).then(onAuthenticated).catch(() => {});
})();

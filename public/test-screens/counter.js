/* .ZIP Billing & Table Service Workspace.
 * Plain JS, strict CSP, textContent-only DOM builders, native <dialog> instead of window.prompt.
 * Preserves unsent draft carts across live SSE updates and 401 session expiry.
 */
(function () {
  const { el, clear, formatPaise, uuid, api, onUnauthorized, showStatus, openDialog } = window.ZipTest;
  const $ = (id) => document.getElementById(id);

  let currentCafeSlug = '';
  let menuSnapshot = { categories: [], items: [], modifierGroups: [] };
  let liveAvail = {};
  let tablesCache = [];
  let ordersCache = [];

  let activeTab = 'floor'; // 'floor' | 'order' | 'orders' | 'dayend'
  let activeCategory = 'ALL'; // 'ALL' | 'FAV' | categoryId
  let selectedTarget = { kind: 'walkin' }; // { kind: 'walkin' } | { kind: 'table', tableId }
  let isAuthenticated = false;

  // Per-target draft carts survive live refreshes AND 401 session expiry!
  const draftCarts = new Map(); // key ('walkin' | tableId) -> { key, items: [...] }
  const openOrderMoreIds = new Set();
  const openSessionMoreIds = new Set();
  const orderDrafts = new Map();
  const sessionDrafts = new Map();

  let sse = null;
  let lastEventId = '';
  let refreshTimer = null;

  const STATE_LABELS = {
    FREE: 'Free',
    RUNNING: 'Running',
    UNPAID: 'Unpaid',
    BILL_PRINTED: 'Bill printed',
    PAID: 'Paid',
  };

  function targetKey() {
    return selectedTarget.kind === 'table' ? selectedTarget.tableId : 'walkin';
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
      orderDrafts.set(id, { splitAmt: '', splitMethod: 'CASH', splitUpiConfirmed: false, upiArrived: false, cashReceived: '' });
    }
    return orderDrafts.get(id);
  }

  function getSessionDraft(id) {
    if (!sessionDrafts.has(id)) {
      sessionDrafts.set(id, { splitAmt: '', splitMethod: 'CASH', splitUpiConfirmed: false, upiArrived: false, cashReceived: '', moveTargetId: '' });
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
    isAuthenticated = false;
    $('appSection').classList.add('hidden');
    $('viewTabs').classList.add('hidden');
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

  function openPrint(target, id, type) {
    const w = selectedWidth();
    const url = `/test/print?target=${encodeURIComponent(target)}&id=${encodeURIComponent(id)}&type=${encodeURIComponent(type)}&width=${w}&autoPrint=1`;
    window.open(url, '_blank', 'noopener,width=420,height=640');
  }

  function showPostActionPrint(label, buttons) {
    const bar = $('postActionBar');
    clear(bar);
    bar.className = 'ok row';
    bar.appendChild(el('strong', { text: label }));
    for (const b of buttons) {
      bar.appendChild(el('button', { type: 'button', class: b.primary ? 'primary' : '', text: b.text, onclick: b.onclick }));
    }
    bar.appendChild(el('button', { type: 'button', text: 'Dismiss', onclick: () => { bar.className = 'hidden'; } }));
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
    if (e && e.status === 401 && !isAuthenticated) {
      showStatus($('status'), e.message, 'err');
      return;
    }
    showStatus($('status'), e.message, 'err');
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

  function setTab(tab) {
    activeTab = tab;
    const map = {
      floor: { btn: $('tabFloorBtn'), pane: $('floorPane') },
      order: { btn: $('tabOrderBtn'), pane: $('orderPane') },
      orders: { btn: $('tabOrdersBtn'), pane: $('ordersPane') },
      dayend: { btn: $('tabDayEndBtn'), pane: $('dayEndPane') },
    };
    for (const [key, entry] of Object.entries(map)) {
      const isActive = key === tab;
      entry.btn.className = isActive ? 'view-tab active' : 'view-tab';
      entry.btn.setAttribute('aria-selected', String(isActive));
      if (key === 'floor') {
        entry.pane.className = isActive ? 'pos-main' : 'pos-main hidden';
      } else if (key === 'order') {
        entry.pane.className = isActive ? 'order-shell' : 'order-shell hidden';
      } else {
        entry.pane.className = isActive ? 'tab-pane-scroll' : 'tab-pane-scroll hidden';
      }
    }
    if (tab === 'order') {
      $('quickSearchInput').focus();
    }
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
      showStatus($('status'), `No unique item matched "${raw}".`, 'warn');
      return;
    }
    const hasMods = Array.isArray(match.modifierGroupIds) && match.modifierGroupIds.length > 0;
    $('quickSearchInput').value = '';
    renderMenuGrid();
    if (hasMods) {
      openModifierPicker(match, qty);
    } else {
      addItemToDraft(match, [], '', qty);
      showStatus($('status'), `Added ${qty}x ${match.name}.`, 'ok');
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

  // --- Cash Change Calculator helper ---
  function buildCashChangeWidget(duePaise, draftObj) {
    const input = el('input', {
      type: 'number',
      step: '1',
      min: '0',
      placeholder: 'Cash received (Rs)',
      'aria-label': 'Cash received in rupees',
      value: draftObj.cashReceived,
    });
    const out = el('span', { class: 'muted hidden', text: '' });
    const update = () => {
      draftObj.cashReceived = input.value;
      const raw = input.value.trim();
      if (!raw) {
        out.className = 'hidden';
        out.textContent = '';
        return;
      }
      const recvPaise = Math.round(Number(raw) * 100);
      if (!Number.isFinite(recvPaise) || recvPaise < 0) {
        out.className = 'hidden';
        out.textContent = '';
        return;
      }
      const diff = recvPaise - duePaise;
      if (diff >= 0) {
        out.className = 'change-box';
        out.textContent = `Change ${formatPaise(diff)}`;
      } else {
        out.className = 'change-box short';
        out.textContent = `Short ${formatPaise(-diff)}`;
      }
    };
    input.addEventListener('input', update);
    update();
    return el('div', { class: 'cash-calc-row' }, [input, out]);
  }

  // --- Floor Plan (grouped by area, large status tiles w/ text label, seated min, amount) ---
  function renderFloorPane() {
    const box = $('tableAreasBox');
    clear(box);
    if (tablesCache.length === 0) {
      box.appendChild(el('div', { class: 'card muted', text: 'No tables configured yet. Add tables on the Setup page.' }));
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
        const isSelected = selectedTarget.kind === 'table' && selectedTarget.tableId === t.id;
        const cls = `table-tile ${t.state.toLowerCase()}${isSelected ? ' selected' : ''}`;
        const statusText = STATE_LABELS[t.state] || t.state;
        const seatedText = t.seatedMinutes !== null && t.state !== 'FREE' ? `${t.seatedMinutes} min` : '—';
        const amtText = t.currentAmountPaise > 0 ? formatPaise(t.currentAmountPaise) : '';

        grid.appendChild(el('button', {
          type: 'button',
          class: cls,
          'aria-pressed': String(isSelected),
          onclick: () => {
            selectedTarget = { kind: 'table', tableId: t.id };
            renderFloorPane();
            renderBillPane();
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
            : el('span', { class: 'muted', text: t.state === 'FREE' ? 'Tap to open' : 'View bill' }),
        ]));
      }
      block.appendChild(grid);
      box.appendChild(block);
    }
  }

  // --- Right Pane: Fixed Bill Panel (pinned totals & actions at bottom) ---
  $('walkPhone').addEventListener('input', () => resetDraftKey('walkin'));
  $('walkName').addEventListener('input', () => resetDraftKey('walkin'));
  $('deviceSelect').addEventListener('change', () => resetDraftKey());

  function clearWalkInDraft() {
    draftCarts.set('walkin', { key: uuid(), items: [] });
    $('walkPhone').value = '';
    $('walkName').value = '';
  }

  async function submitWalkIn(mode) {
    const draft = getDraft('walkin');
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
      clearWalkInDraft();
      showPostActionPrint(`Sent #${order.orderNumber} to kitchen.`, [
        { text: `Print KOT (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('order', order.orderId, 'KOT') },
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
        deviceId: $('deviceSelect').value || undefined,
        expectedTotalPaise: order.totalPaise,
        expectedRemainingPaise: order.totalPaise,
      },
    });
    clearWalkInDraft();
    showPostActionPrint(
      `Settled #${order.orderNumber}${settled.invoice ? ' (' + settled.invoice.invoiceNumber + ')' : ''}.`,
      [
        { text: `Print Receipt (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('order', order.orderId, 'RECEIPT') },
        { text: `Print KOT (${selectedWidth()}mm)`, onclick: () => openPrint('order', order.orderId, 'KOT') },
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
    showPostActionPrint(`Round sent for ${table.tableLabel} (#${order.orderNumber}).`, [
      { text: `Print New KOT (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('session', sessionId, 'KOT') },
      { text: 'Reprint last KOT', onclick: () => openPrint('session', sessionId, 'REPRINT_KOT') },
    ]);
    await refreshLiveViews();
  }

  function renderDraftItems() {
    const draft = getDraft();
    const box = $('cartBox');
    clear(box);
    if (draft.items.length === 0) {
      box.className = 'muted';
      box.textContent = 'No unsent items.';
      return 0;
    }
    box.className = '';
    let total = 0;
    for (let i = 0; i < draft.items.length; i++) {
      const c = draft.items[i];
      total += c.unitPaise * c.quantity;
      const subParts = [];
      if (c.modifierLabels.length) subParts.push(c.modifierLabels.join(', '));
      if (c.itemNote) subParts.push(`Note: ${c.itemNote}`);
      subParts.push(formatPaise(c.unitPaise * c.quantity));

      box.appendChild(el('div', { class: 'bill-row' }, [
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
    return total;
  }

  function renderSentItemsForSession(session) {
    const box = $('sentItemsBox');
    clear(box);
    if (!session || session.orderCount === 0) return;

    const canAdjust = !session.invoice;
    box.appendChild(el('div', { class: 'bill-section-label', text: 'On this bill' }));
    for (const o of session.orders || []) {
      for (const it of o.items || []) {
        const activeQty = it.activeQuantity ?? it.quantity;
        const metaParts = [];
        if (it.removedQuantity > 0) metaParts.push(`${it.removedQuantity} cancelled`);
        if (it.kotPrintedAt === null && activeQty > 0) metaParts.push('new KOT');

        const isCancelled = activeQty === 0 || it.isCancelled;
        box.appendChild(el('div', { class: 'bill-row' }, [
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
                      showStatus($('status'), `Adjusted ${it.name} (−${res.quantity}). Kitchen notified.`, 'ok');
                      await refreshLiveViews();
                    } catch (e) {
                      handleActionError(e);
                    }
                  },
                })
              : null,
          ]),
        ]));
      }
    }
  }

  function renderSessionMore(table, session, sDraft) {
    const freeTables = tablesCache.filter((t) => t.id !== table.id && t.state === 'FREE');
    const moveSel = el('select', { 'aria-label': 'Move bill to table' }, [
      el('option', { value: '', text: freeTables.length ? 'Move to free table…' : 'No free tables' }),
      ...freeTables.map((ft) => el('option', { value: ft.id, text: `${ft.tableLabel} (${ft.area})` })),
    ]);
    moveSel.value = sDraft.moveTargetId;
    moveSel.addEventListener('change', () => { sDraft.moveTargetId = moveSel.value; });

    const splitAmt = el('input', { type: 'number', step: '0.01', placeholder: 'Split Rs', 'aria-label': 'Split amount in rupees', value: sDraft.splitAmt });
    splitAmt.addEventListener('input', () => { sDraft.splitAmt = splitAmt.value; });
    const splitMethod = el('select', { 'aria-label': 'Split payment method' }, [
      el('option', { value: 'CASH', text: 'Cash' }),
      el('option', { value: 'UPI', text: 'UPI' }),
    ]);
    splitMethod.value = sDraft.splitMethod;
    const splitUpiCb = el('input', { type: 'checkbox' });
    splitUpiCb.checked = sDraft.splitUpiConfirmed;
    splitUpiCb.addEventListener('change', () => { sDraft.splitUpiConfirmed = splitUpiCb.checked; });
    const splitUpiWrap = el('label', { class: splitMethod.value === 'UPI' ? 'check-label' : 'check-label hidden' }, [
      splitUpiCb,
      el('span', { text: 'Money arrived' }),
    ]);
    splitMethod.addEventListener('change', () => {
      sDraft.splitMethod = splitMethod.value;
      splitUpiWrap.className = splitMethod.value === 'UPI' ? 'check-label' : 'check-label hidden';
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
              if (!moveSel.value) {
                showStatus($('status'), 'Choose a free target table first.', 'warn');
                return;
              }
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
                showStatus($('status'), `Moved bill from ${moved.fromTableLabel} to ${moved.tableLabel}.`, 'ok');
                await refreshLiveViews();
              } catch (e) { handleActionError(e); }
            },
          }),
        ]) : null,
        session.remainingPaise > 0 ? el('div', { class: 'row' }, [
          splitMethod,
          splitAmt,
          splitUpiWrap,
          el('button', {
            type: 'button',
            text: 'Split pay',
            onclick: async () => {
              try {
                if (splitMethod.value === 'UPI' && !splitUpiCb.checked) {
                  throw new Error('Tick "Money arrived" to confirm UPI split payment.');
                }
                await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/settle`, {
                  method: 'POST',
                  headers: { 'Idempotency-Key': uuid() },
                  body: {
                    method: splitMethod.value,
                    upiConfirmed: splitMethod.value === 'UPI' ? true : undefined,
                    amountPaise: parseRupeesToPaise(splitAmt.value),
                    expectedTotalPaise: session.totalPaise,
                    expectedRemainingPaise: session.remainingPaise,
                    deviceId: $('deviceSelect').value || undefined,
                  },
                });
                sDraft.splitAmt = '';
                sDraft.splitUpiConfirmed = false;
                await refreshLiveViews();
              } catch (e) { handleActionError(e); }
            },
          }),
        ]) : null,
        el('div', { class: 'row' }, [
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
                showStatus($('status'), `UPI (${formatPaise(qr.amountPaise)}): ${qr.qrPayload}`, 'ok');
              } catch (e) { handleActionError(e); }
            },
          }),
          session.lastKotPrintedAt ? el('button', {
            type: 'button',
            text: 'Reprint last KOT',
            onclick: () => openPrint('session', session.id, 'REPRINT_KOT'),
          }) : null,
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
    if (subText) {
      box.appendChild(el('div', { class: 'bill-total-sub', text: subText }));
    }
  }

  function renderBillPane() {
    const header = $('billHeader');
    const actions = $('billActionsBox');
    clear(header);
    clear(actions);

    const draftSubtotal = renderDraftItems();

    // Case 1: Walk-in counter
    if (selectedTarget.kind === 'walkin') {
      header.appendChild(el('div', { class: 'bill-header-top' }, [
        el('h2', { text: 'Walk-in Counter' }),
        el('span', { class: 'badge accent', text: 'Counter' }),
      ]));
      header.appendChild(el('div', { class: 'muted', text: 'Select items from Order tab, then send or settle.' }));
      clear($('sentItemsBox'));
      $('walkInInputs').className = 'walkin-fields';

      renderBillTotals('Draft subtotal', draftSubtotal, draftSubtotal > 0 ? 'Final tax calculated by server.' : 'Add items to start a bill.');

      if (draftSubtotal > 0) {
        const wDraft = getOrderDraft('__walkin__');
        const upiCb = el('input', { type: 'checkbox' });
        upiCb.checked = wDraft.upiArrived;
        upiCb.addEventListener('change', () => { wDraft.upiArrived = upiCb.checked; });

        const btnSend = el('button', { type: 'button', class: 'big primary', text: 'Send to kitchen' });
        btnSend.addEventListener('click', withBusy(btnSend, () => submitWalkIn('KITCHEN')));

        const btnCash = el('button', { type: 'button', class: 'big secondary', text: 'Settle Cash' });
        btnCash.addEventListener('click', withBusy(btnCash, () => submitWalkIn('CASH')));

        const btnUpi = el('button', { type: 'button', class: 'big', text: 'UPI received' });
        btnUpi.addEventListener('click', withBusy(btnUpi, async () => {
          if (!upiCb.checked) throw new Error('Tick "Money arrived" to confirm UPI.');
          await submitWalkIn('UPI');
        }));

        actions.appendChild(buildCashChangeWidget(draftSubtotal, wDraft));
        actions.appendChild(el('div', { class: 'action-grid-2' }, [btnSend, btnCash]));
        actions.appendChild(el('div', { class: 'row' }, [
          el('label', { class: 'check-label' }, [upiCb, el('span', { text: 'Money arrived' })]),
          btnUpi,
        ]));
      } else {
        actions.appendChild(el('button', {
          type: 'button',
          class: 'primary big action-full',
          text: 'Open Order Entry',
          onclick: () => setTab('order'),
        }));
      }
      return;
    }

    // Case 2: Table service
    $('walkInInputs').className = 'walkin-fields hidden';
    const table = tablesCache.find((t) => t.id === selectedTarget.tableId);
    if (!table) {
      selectedTarget = { kind: 'walkin' };
      renderBillPane();
      return;
    }

    header.appendChild(el('div', { class: 'bill-header-top' }, [
      el('h2', { text: `Table ${table.tableLabel}` }),
      el('span', { class: `badge ${table.state.toLowerCase()}`, text: STATE_LABELS[table.state] || table.state }),
    ]));
    header.appendChild(el('div', { class: 'row-between' }, [
      el('span', {
        class: 'muted num',
        text: `${table.area}${table.seatedMinutes !== null && table.state !== 'FREE' ? ` · ${table.seatedMinutes} min seated` : ''}`,
      }),
      el('button', { type: 'button', text: 'Walk-in', onclick: () => { selectedTarget = { kind: 'walkin' }; renderFloorPane(); renderBillPane(); } }),
    ]));

    const session = table.activeSession || (table.unpaidSessions && table.unpaidSessions[0]) || null;
    renderSentItemsForSession(session);

    // State: FREE
    if (table.state === 'FREE') {
      renderBillTotals('Draft subtotal', draftSubtotal, draftSubtotal > 0 ? 'Send KOT to open this table.' : 'Table is free.');
      if (draftSubtotal > 0) {
        const sendKot = el('button', { type: 'button', class: 'big primary action-full', text: 'Send KOT' });
        sendKot.addEventListener('click', withBusy(sendKot, () => sendTableRound(table)));
        actions.appendChild(sendKot);
      } else {
        actions.appendChild(el('button', {
          type: 'button',
          class: 'primary big action-full',
          text: 'Add items to open table',
          onclick: () => setTab('order'),
        }));
      }
      return;
    }

    if (!session) return;
    const sDraft = getSessionDraft(session.id);

    const subText = session.paidPaise > 0
      ? `Total ${formatPaise(session.totalPaise)} · Paid ${formatPaise(session.paidPaise)}${draftSubtotal > 0 ? ` · +Draft ${formatPaise(draftSubtotal)}` : ''}`
      : (draftSubtotal > 0 ? `+Draft ${formatPaise(draftSubtotal)} (unsent)` : `${session.orderCount} round${session.orderCount === 1 ? '' : 's'} on bill`);
    renderBillTotals(
      session.remainingPaise > 0 && session.paidPaise > 0 ? 'Remaining' : 'Total',
      session.remainingPaise > 0 && session.paidPaise > 0 ? session.remainingPaise : session.totalPaise,
      subText,
    );

    if (draftSubtotal > 0 && session.closedAt === null) {
      const addKotBtn = el('button', { type: 'button', class: 'big primary action-full', text: 'Add & Print New KOT' });
      addKotBtn.addEventListener('click', withBusy(addKotBtn, () => sendTableRound(table)));
      actions.appendChild(addKotBtn);
    }

    // State: RUNNING or UNPAID (bill not yet printed)
    if (table.state === 'RUNNING' || table.state === 'UNPAID') {
      const row = el('div', { class: table.unprintedKotItemCount > 0 ? 'action-grid-2' : '' });
      if (table.unprintedKotItemCount > 0) {
        row.appendChild(el('button', {
          type: 'button',
          class: draftSubtotal > 0 ? 'big secondary' : 'big primary',
          text: `New KOT (${table.unprintedKotItemCount})`,
          onclick: () => openPrint('session', session.id, 'KOT'),
        }));
      }
      const printBillBtn = el('button', {
        type: 'button',
        class: draftSubtotal === 0 && table.unprintedKotItemCount === 0 ? 'big primary action-full' : 'big secondary',
        text: 'Print Bill',
      });
      printBillBtn.addEventListener('click', withBusy(printBillBtn, async () => {
        openPrint('session', session.id, 'RECEIPT');
        setTimeout(() => refreshLiveViews().catch(() => {}), 600);
      }));
      row.appendChild(printBillBtn);
      actions.appendChild(row);
      actions.appendChild(renderSessionMore(table, session, sDraft));
      return;
    }

    // State: BILL_PRINTED
    if (table.state === 'BILL_PRINTED') {
      const upiCb = el('input', { type: 'checkbox' });
      upiCb.checked = sDraft.upiArrived;
      upiCb.addEventListener('change', () => { sDraft.upiArrived = upiCb.checked; });

      const cashKey = uuid();
      const upiKey = uuid();
      const cashBtn = el('button', { type: 'button', class: 'big primary', text: `Cash ${formatPaise(session.remainingPaise)}` });
      cashBtn.addEventListener('click', withBusy(cashBtn, async () => {
        const res = await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/settle`, {
          method: 'POST',
          headers: { 'Idempotency-Key': cashKey },
          body: {
            method: 'CASH',
            deviceId: $('deviceSelect').value || undefined,
            expectedTotalPaise: session.totalPaise,
            expectedRemainingPaise: session.remainingPaise,
          },
        });
        sDraft.cashReceived = '';
        showPostActionPrint(`Table ${table.tableLabel} paid${res.invoice ? ' (' + res.invoice.invoiceNumber + ')' : ''}.`, [
          { text: `Print Receipt (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('session', session.id, 'RECEIPT') },
        ]);
        await refreshLiveViews();
      }));

      const upiBtn = el('button', { type: 'button', class: 'big secondary', text: `UPI ${formatPaise(session.remainingPaise)}` });
      upiBtn.addEventListener('click', withBusy(upiBtn, async () => {
        if (!upiCb.checked) throw new Error('Tick "Money arrived" to confirm UPI.');
        const res = await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/settle`, {
          method: 'POST',
          headers: { 'Idempotency-Key': upiKey },
          body: {
            method: 'UPI',
            upiConfirmed: true,
            deviceId: $('deviceSelect').value || undefined,
            expectedTotalPaise: session.totalPaise,
            expectedRemainingPaise: session.remainingPaise,
          },
        });
        sDraft.upiArrived = false;
        showPostActionPrint(`Table ${table.tableLabel} paid (UPI)${res.invoice ? ' (' + res.invoice.invoiceNumber + ')' : ''}.`, [
          { text: `Print Receipt (${selectedWidth()}mm)`, primary: true, onclick: () => openPrint('session', session.id, 'RECEIPT') },
        ]);
        await refreshLiveViews();
      }));

      actions.appendChild(buildCashChangeWidget(session.remainingPaise, sDraft));
      actions.appendChild(el('div', { class: 'action-grid-2' }, [cashBtn, upiBtn]));
      actions.appendChild(el('div', { class: 'row-between' }, [
        el('label', { class: 'check-label' }, [upiCb, el('span', { text: 'UPI arrived' })]),
        el('button', { type: 'button', text: 'Reprint Bill', onclick: () => openPrint('session', session.id, 'RECEIPT') }),
      ]));
      actions.appendChild(renderSessionMore(table, session, sDraft));
      return;
    }

    // State: PAID
    if (table.state === 'PAID') {
      const clearBtn = el('button', { type: 'button', class: 'big primary', text: 'Clear Table' });
      clearBtn.addEventListener('click', withBusy(clearBtn, async () => {
        await api(`/api/v1/staff/table-sessions/${encodeURIComponent(session.id)}/close`, { method: 'POST' });
        showStatus($('status'), `Table ${table.tableLabel} is now free.`, 'ok');
        await refreshLiveViews();
      }));
      actions.appendChild(el('div', { class: 'action-grid-2' }, [
        clearBtn,
        el('button', { type: 'button', class: 'big secondary', text: 'Reprint Receipt', onclick: () => openPrint('session', session.id, 'RECEIPT') }),
      ]));
    }
  }

  // --- Orders Queue Tab ---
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
      addBig('ACK Order', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/ack`, { method: 'POST', body: { deviceId: $('deviceSelect').value || undefined } });
        await refreshLiveViews();
      });
    } else if (o.orderStatus === 'PENDING_ACCEPTANCE') {
      addBig('Accept Order', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/accept`, { method: 'POST' });
        await refreshLiveViews();
      });
    } else if (o.orderStatus === 'PREPARING') {
      addBig('READY', 'primary', async () => {
        await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/ready`, { method: 'POST' });
        await refreshLiveViews();
      });
    } else if (!isDineIn && isUnpaid && !isVoid && remainingPaise > 0) {
      const cashKey = uuid();
      const upiKey = uuid();
      const upiCb = el('input', { type: 'checkbox' });
      upiCb.checked = draft.upiArrived;
      upiCb.addEventListener('change', () => { draft.upiArrived = upiCb.checked; });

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
        draft.cashReceived = '';
        showPostActionPrint(`Settled #${o.orderNumber}.`, [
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
        showPostActionPrint(`Settled #${o.orderNumber} (UPI).`, [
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
    ]);
    splitMethod.value = draft.splitMethod;
    const splitUpiCb = el('input', { type: 'checkbox' });
    splitUpiCb.checked = draft.splitUpiConfirmed;
    splitUpiCb.addEventListener('change', () => { draft.splitUpiConfirmed = splitUpiCb.checked; });
    const splitUpiWrap = el('label', { class: splitMethod.value === 'UPI' ? 'check-label' : 'check-label hidden' }, [
      splitUpiCb,
      el('span', { text: 'Money arrived' }),
    ]);
    splitMethod.addEventListener('change', () => {
      draft.splitMethod = splitMethod.value;
      splitUpiWrap.className = splitMethod.value === 'UPI' ? 'check-label' : 'check-label hidden';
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
          el('button', {
            type: 'button',
            text: 'Split pay',
            onclick: async () => {
              try {
                if (splitMethod.value === 'UPI' && !splitUpiCb.checked) {
                  throw new Error('Tick "Money arrived" to confirm UPI split payment.');
                }
                await api(`/api/v1/staff/orders/${encodeURIComponent(o.orderId)}/settle`, {
                  method: 'POST',
                  headers: { 'Idempotency-Key': uuid() },
                  body: {
                    method: splitMethod.value,
                    upiConfirmed: splitMethod.value === 'UPI' ? true : undefined,
                    amountPaise: parseRupeesToPaise(splitAmt.value),
                    expectedTotalPaise: o.totalPaise,
                    expectedRemainingPaise: remainingPaise,
                    deviceId: $('deviceSelect').value || undefined,
                  },
                });
                draft.splitAmt = '';
                draft.splitUpiConfirmed = false;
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
        ]) : isDineIn ? el('div', { class: 'muted', text: 'Dine-in order — settle from the Floor table bill.' }) : null,
      ]),
    ]);
    more.open = openOrderMoreIds.has(o.orderId);
    more.addEventListener('toggle', () => {
      if (more.open) openOrderMoreIds.add(o.orderId);
      else openOrderMoreIds.delete(o.orderId);
    });

    const summaryText = o.paidPaise > 0
      ? `Total ${formatPaise(o.totalPaise)} · Paid ${formatPaise(o.paidPaise)} · Remaining ${formatPaise(remainingPaise)}`
      : formatPaise(o.totalPaise);

    return el('div', { class: 'card stack-sm' }, [
      el('div', { class: 'row-between' }, [
        el('strong', { text: `#${o.orderNumber}` }),
        el('div', { class: 'row' }, [
          el('span', { class: 'badge', text: o.channel }),
          el('span', { class: 'badge running', text: o.orderStatus }),
          el('span', { class: `badge ${o.paymentStatus === 'PAID' ? 'paid' : 'unpaid'}`, text: o.paymentStatus }),
          o.tableLabel ? el('span', { class: 'badge accent', text: `Table ${o.tableLabel}` }) : null,
        ]),
      ]),
      el('div', {
        class: 'muted num',
        text: `${summaryText} — ${(o.items || []).map((i) => (i.activeQuantity ?? i.quantity) + 'x ' + i.name).join(', ')}`,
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
    renderFloorPane();
    renderBillPane();
  }

  async function refreshOrders() {
    const data = await api('/api/v1/staff/orders');
    ordersCache = data.orders || [];
    const activeCount = ordersCache.filter((o) => !['COMPLETED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(o.orderStatus)).length;
    $('ordersCountBadge').textContent = String(activeCount);
    const box = $('ordersBox');
    clear(box);
    if (ordersCache.length === 0) {
      box.appendChild(el('div', { class: 'card muted', text: 'No orders yet.' }));
      return;
    }
    for (const o of ordersCache.slice(0, 30)) box.appendChild(renderOrderCard(o));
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
    sse.addEventListener('order_status', () => {
      scheduleLiveRefresh();
    });
    sse.onerror = () => {};
  }

  // Keyboard shortcuts (unchanged + Alt+Q Orders, Alt+D Day-End)
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || $('appSection').classList.contains('hidden')) return;
    if (document.querySelector('dialog[open]')) return;
    const k = e.key.toLowerCase();
    if (k === 'f') {
      e.preventDefault();
      setTab('floor');
    } else if (k === 'o') {
      e.preventDefault();
      setTab('order');
    } else if (k === 'q') {
      e.preventDefault();
      setTab('orders');
    } else if (k === 'd') {
      e.preventDefault();
      setTab('dayend');
    } else if (k === 'k') {
      e.preventDefault();
      setTab('order');
      $('quickSearchInput').focus();
    } else if (k === 's') {
      e.preventDefault();
      const draft = getDraft();
      if (draft.items.length === 0) return;
      if (selectedTarget.kind === 'walkin') {
        submitWalkIn('KITCHEN').catch(handleActionError);
      } else {
        const tbl = tablesCache.find((t) => t.id === selectedTarget.tableId);
        if (tbl) sendTableRound(tbl).catch(handleActionError);
      }
    }
  });

  $('tabFloorBtn').addEventListener('click', () => setTab('floor'));
  $('tabOrderBtn').addEventListener('click', () => setTab('order'));
  $('tabOrdersBtn').addEventListener('click', () => setTab('orders'));
  $('tabDayEndBtn').addEventListener('click', () => setTab('dayend'));
  $('walkInTargetBtn').addEventListener('click', () => {
    selectedTarget = { kind: 'walkin' };
    setTab('order');
    renderFloorPane();
    renderBillPane();
  });

  async function onAuthenticated(me) {
    isAuthenticated = true;
    $('loginSection').classList.add('hidden');
    $('appSection').classList.remove('hidden');
    $('viewTabs').classList.remove('hidden');
    $('topbarControls').classList.remove('hidden');
    $('loginNotice').className = 'muted';
    $('loginNotice').textContent = 'Sign in to open billing and table service.';
    $('staffWho').textContent = `${me.user.fullName} · ${me.role || 'STAFF'}`;
    const cafeData = await api('/api/v1/staff/cafe');
    currentCafeSlug = cafeData.cafe.slug;
    await refreshAll();
    await startLiveStream();
    setTab(activeTab);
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

  $('refreshAllBtn').addEventListener('click', withBusy($('refreshAllBtn'), refreshAll));

  $('previewDayEndBtn').addEventListener('click', withBusy($('previewDayEndBtn'), async () => {
    const d = await api(`/api/v1/staff/day-end/${encodeURIComponent($('dayEndDate').value)}`);
    const box = $('dayEndPreviewBox');
    clear(box);
    box.className = 'kpi-grid';
    const addKpi = (label, value) => {
      box.appendChild(el('div', { class: 'kpi-box' }, [
        el('div', { class: 'kpi-label', text: label }),
        el('div', { class: 'kpi-value', text: value }),
      ]));
    };
    addKpi('Status', d.status);
    addKpi('Total sales', formatPaise(d.totalSalesPaise));
    addKpi('Tax', formatPaise(d.totalTaxPaise));
    addKpi('Expected cash', formatPaise(d.expectedCashPaise));
    addKpi('Expected UPI', formatPaise(d.expectedUpiPaise));
    addKpi('Refunds', formatPaise(d.totalRefundsPaise));
    addKpi('Waived', formatPaise(d.totalWaivedPaise));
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
    showStatus($('status'), `Day-end closed. Cash variance: ${formatPaise(res.cashVariancePaise)}.`, 'ok');
  }));

  $('logoutBtn').addEventListener('click', async () => {
    stopLiveStream();
    isAuthenticated = false;
    await api('/api/v1/auth/staff/logout', { method: 'POST', skipAuthHandler: true }).catch(() => {});
    location.reload();
  });

  api('/api/v1/auth/staff/me', { skipAuthHandler: true }).then(onAuthenticated).catch(() => {});
})();

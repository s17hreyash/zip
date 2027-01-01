/* .ZIP Expenses & Vendor Bills Screen (Owner & Manager only).
 * Phone-friendly, strict CSP (no inline styles/scripts), textContent only, native <dialog>.
 */
(function () {
  const { el, clear, formatPaise, uuid, api, onUnauthorized, showStatus, openDialog, initStaffNav } = window.ZipTest;
  const $ = (id) => document.getElementById(id);

  let isAuthenticated = false;
  let categories = [];
  let vendors = [];
  let toastTimer = null;

  const staffNav = initStaffNav({
    activePage: 'expenses',
    onLogout: async () => {
      isAuthenticated = false;
      await api('/api/v1/auth/staff/logout', { method: 'POST', skipAuthHandler: true }).catch(() => {});
      location.reload();
    },
  });

  let expKey = uuid();
  let expSaving = false;
  let billKey = uuid();
  let billSaving = false;

  const METHOD_LABELS = { CASH: 'Cash', UPI: 'UPI', CARD: 'Card', BANK: 'Bank' };

  function todayLocal() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  $('expDate').value = todayLocal();
  $('billDate').value = todayLocal();

  function parseRupeesToPaise(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) throw new Error('Enter a positive rupee amount.');
    return Math.round(num * 100);
  }

  function updateBannerSlot() {
    const hidden = $('status').classList.contains('hidden');
    $('bannerSlot').className = hidden ? 'toast-stack hidden' : 'toast-stack';
  }

  function dismissStatus() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    const node = $('status');
    clear(node);
    node.className = 'toast hidden';
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');
    updateBannerSlot();
  }

  function setStatus(msg, kind) {
    if (!msg) {
      dismissStatus();
      return;
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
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
      toastTimer = setTimeout(dismissStatus, 3000);
    }
  }

  function showSessionExpiredLogin() {
    staffNav.clearAuth();
    isAuthenticated = false;
    $('appSection').classList.add('hidden');
    $('loginSection').classList.remove('hidden');
    $('loginNotice').className = 'warn';
    $('loginNotice').textContent = 'Your login ended. Please sign in again.';
    $('loginPass').value = '';
    $('loginEmail').focus();
  }

  onUnauthorized(() => {
    if (isAuthenticated) showSessionExpiredLogin();
  });

  function switchTab(tab) {
    const isExp = tab === 'expenses';
    $('expensesPanel').className = isExp ? 'stack' : 'stack hidden';
    $('vendorsPanel').className = isExp ? 'stack hidden' : 'stack';
    $('tabExpBtn').className = isExp ? 'view-tab active' : 'view-tab';
    $('tabExpBtn').setAttribute('aria-selected', isExp ? 'true' : 'false');
    $('tabVendorsBtn').className = isExp ? 'view-tab' : 'view-tab active';
    $('tabVendorsBtn').setAttribute('aria-selected', isExp ? 'false' : 'true');
  }

  function syncExpDrawerVisibility() {
    const isCash = $('expMethod').value === 'CASH';
    $('expDrawerWrap').className = isCash ? 'check-label' : 'check-label hidden';
    if (!isCash) $('expFromDrawer').checked = false;
  }

  $('expMethod').addEventListener('change', syncExpDrawerVisibility);

  function fillSelect(sel, items, emptyLabel) {
    const prev = sel.value;
    clear(sel);
    if (items.length === 0) {
      sel.appendChild(el('option', { value: '', text: emptyLabel }));
      return;
    }
    for (const it of items) {
      sel.appendChild(el('option', { value: it.id, text: it.name }));
    }
    if (prev && items.some((x) => x.id === prev)) sel.value = prev;
  }

  async function refreshCategories() {
    const data = await api('/api/v1/staff/expense-categories');
    categories = data.categories || [];
    fillSelect($('expCategory'), categories, 'No categories');
    fillSelect($('billCategory'), categories, 'No categories');
  }

  async function refreshExpenses() {
    const inc = $('showCancelledExp').checked ? 'true' : 'false';
    const data = await api(`/api/v1/staff/expenses?includeCancelled=${inc}`);
    const list = $('expensesList');
    clear(list);
    const items = data.expenses || [];
    if (items.length === 0) {
      list.appendChild(el('div', { class: 'muted', text: 'No expenses recorded yet.' }));
      return;
    }
    for (const ex of items) {
      const meta = [
        ex.expenseDate,
        ex.categoryName,
        METHOD_LABELS[ex.paymentMethod] || ex.paymentMethod,
        ex.fromCashDrawer ? 'From drawer' : null,
      ].filter(Boolean).join(' · ');

      const row = el('div', { class: 'setup-list-item stack-sm' }, [
        el('div', { class: 'row-between' }, [
          el('strong', { class: ex.status === 'CANCELLED' ? 'cancelled-item' : '', text: formatPaise(ex.amountPaise) }),
          el('span', { class: ex.status === 'CANCELLED' ? 'badge unpaid' : 'badge paid', text: ex.status === 'CANCELLED' ? 'Cancelled' : 'Active' }),
        ]),
        el('div', { class: 'muted', text: meta }),
        ex.note ? el('div', { text: ex.note }) : null,
        ex.cancelReason ? el('div', { class: 'muted', text: `Cancelled: ${ex.cancelReason}` }) : null,
        ex.status === 'ACTIVE'
          ? el('div', { class: 'row' }, [
              el('button', {
                type: 'button',
                class: 'danger',
                text: 'Cancel',
                onclick: async () => {
                  const res = await openDialog({
                    title: `Cancel expense (${formatPaise(ex.amountPaise)})`,
                    description: 'Cancelled entries remain in the audit log and no longer count in totals.',
                    reasons: ['Duplicate entry', 'Wrong amount', 'Wrong date', 'Entered in error'],
                    textLabel: 'Reason (required)',
                    textRequired: true,
                    textMinLength: 2,
                    confirmText: 'Cancel expense',
                    confirmDanger: true,
                  });
                  if (!res) return;
                  try {
                    await api(`/api/v1/staff/expenses/${encodeURIComponent(ex.id)}/cancel`, {
                      method: 'POST',
                      body: { reason: res.text },
                    });
                    setStatus('Expense cancelled.', 'ok');
                    await refreshExpenses();
                  } catch (e) { setStatus(e.message, 'err'); }
                },
              }),
            ])
          : null,
      ]);
      list.appendChild(row);
    }
  }

  async function refreshVendors() {
    const data = await api('/api/v1/staff/vendors');
    vendors = data.vendors || [];
    fillSelect($('billVendor'), vendors, 'Add a vendor first');

    const box = $('vendorsList');
    clear(box);
    if (vendors.length === 0) {
      box.appendChild(el('div', { class: 'muted', text: 'No vendors added yet.' }));
      return;
    }
    for (const v of vendors) {
      box.appendChild(el('div', { class: 'setup-list-item row-between' }, [
        el('div', {}, [
          el('strong', { text: v.name }),
          el('div', { class: 'muted', text: `${v.activeBillCount} active bill${v.activeBillCount === 1 ? '' : 's'}${v.phone ? ` · ${v.phone}` : ''}` }),
        ]),
        el('div', { class: 'stack-sm' }, [
          el('span', {
            class: v.totalPendingPaise > 0 ? 'badge unpaid' : 'badge paid',
            text: `Pending ${formatPaise(v.totalPendingPaise)}`,
          }),
          el('span', { class: 'muted num', text: `Paid ${formatPaise(v.totalPaidPaise)}` }),
        ]),
      ]));
    }
  }

  function openPayBillDialog(bill) {
    const dialog = el('dialog', { class: 'pos-dialog', 'aria-label': 'Record vendor payment' });
    const errEl = el('div', { class: 'dialog-error hidden' });
    const dateIn = el('input', { type: 'date', value: todayLocal(), required: true });
    const amtIn = el('input', {
      type: 'number',
      step: '0.01',
      min: '0.01',
      value: (bill.pendingPaise / 100).toFixed(2),
      required: true,
    });
    const methodSel = el('select', {}, [
      el('option', { value: 'CASH', text: 'Cash' }),
      el('option', { value: 'UPI', text: 'UPI' }),
      el('option', { value: 'CARD', text: 'Card' }),
      el('option', { value: 'BANK', text: 'Bank' }),
    ]);
    const drawerCb = el('input', { type: 'checkbox' });
    const drawerWrap = el('label', { class: 'check-label' }, [
      drawerCb,
      el('span', { text: 'Cash taken from counter drawer' }),
    ]);
    methodSel.addEventListener('change', () => {
      const isCash = methodSel.value === 'CASH';
      drawerWrap.className = isCash ? 'check-label' : 'check-label hidden';
      if (!isCash) drawerCb.checked = false;
    });
    const refIn = el('input', { type: 'text', maxlength: '64', placeholder: 'Reference (optional)' });
    const savePayBtn = el('button', { type: 'submit', class: 'primary big', text: 'Save Payment' });
    let payKey = uuid();
    let paySaving = false;

    const resetPayKey = () => { payKey = uuid(); };
    for (const inp of [dateIn, amtIn, methodSel, drawerCb, refIn]) {
      inp.addEventListener('input', resetPayKey);
      inp.addEventListener('change', resetPayKey);
    }

    function close() {
      if (dialog.open) dialog.close();
      if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
    }

    const form = el('form', {}, [
      el('div', { class: 'dialog-head' }, [
        el('h2', { text: `Pay ${bill.vendorName}` }),
        el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', text: '×', onclick: close }),
      ]),
      el('div', { class: 'dialog-body' }, [
        el('div', { class: 'muted', text: `Pending balance: ${formatPaise(bill.pendingPaise)}` }),
        el('label', { class: 'dialog-label' }, [el('span', { text: 'Payment date' }), dateIn]),
        el('label', { class: 'dialog-label' }, [el('span', { text: 'Amount (Rs)' }), amtIn]),
        el('label', { class: 'dialog-label' }, [el('span', { text: 'Paid by' }), methodSel]),
        drawerWrap,
        el('label', { class: 'dialog-label' }, [el('span', { text: 'Reference' }), refIn]),
        errEl,
      ]),
      el('div', { class: 'dialog-foot' }, [
        el('button', { type: 'button', text: 'Cancel', onclick: close }),
        savePayBtn,
      ]),
    ]);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (paySaving) return;
      paySaving = true;
      savePayBtn.disabled = true;
      errEl.className = 'dialog-error hidden';
      try {
        await api(`/api/v1/staff/vendor-bills/${encodeURIComponent(bill.id)}/payments`, {
          method: 'POST',
          headers: { 'Idempotency-Key': payKey },
          body: {
            paidDate: dateIn.value,
            amountPaise: parseRupeesToPaise(amtIn.value),
            paymentMethod: methodSel.value,
            fromCashDrawer: methodSel.value === 'CASH' ? drawerCb.checked : false,
            reference: refIn.value.trim() || undefined,
          },
        });
        close();
        setStatus('Vendor payment recorded.', 'ok');
        await Promise.all([refreshVendors(), refreshBills()]);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.className = 'dialog-error';
      } finally {
        paySaving = false;
        savePayBtn.disabled = false;
      }
    });

    dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
    dialog.appendChild(form);
    document.body.appendChild(dialog);
    dialog.showModal();
    amtIn.focus();
  }

  async function refreshBills() {
    const inc = $('showCancelledBills').checked ? 'true' : 'false';
    const data = await api(`/api/v1/staff/vendor-bills?includeCancelled=${inc}`);
    const list = $('billsList');
    clear(list);
    const bills = data.bills || [];
    if (bills.length === 0) {
      list.appendChild(el('div', { class: 'muted', text: 'No vendor bills recorded yet.' }));
      return;
    }

    for (const b of bills) {
      const card = el('div', { class: 'setup-list-item stack-sm' }, [
        el('div', { class: 'row-between' }, [
          el('div', {}, [
            el('strong', { class: b.status === 'CANCELLED' ? 'cancelled-item' : '', text: `${b.vendorName} — ${formatPaise(b.amountPaise)}` }),
            el('div', { class: 'muted', text: `${b.billDate} · ${b.categoryName}${b.billNumber ? ` · #${b.billNumber}` : ''}` }),
          ]),
          el('span', {
            class: b.status === 'CANCELLED' ? 'badge unpaid' : (b.pendingPaise > 0 ? 'badge bill_printed' : 'badge paid'),
            text: b.status === 'CANCELLED' ? 'Cancelled' : (b.pendingPaise > 0 ? `Pending ${formatPaise(b.pendingPaise)}` : 'Paid'),
          }),
        ]),
        b.note ? el('div', { text: b.note }) : null,
        b.cancelReason ? el('div', { class: 'muted', text: `Cancelled: ${b.cancelReason}` }) : null,
      ]);

      if (b.payments && b.payments.length > 0) {
        const payList = el('div', { class: 'stack-sm' });
        for (const p of b.payments) {
          payList.appendChild(el('div', { class: 'row-between muted' }, [
            el('span', {
              class: p.status === 'CANCELLED' ? 'cancelled-item' : '',
              text: `${p.paidDate} · ${METHOD_LABELS[p.paymentMethod] || p.paymentMethod}${p.fromCashDrawer ? ' (drawer)' : ''}: ${formatPaise(p.amountPaise)}`,
            }),
            p.status === 'ACTIVE'
              ? el('button', {
                  type: 'button',
                  class: 'danger',
                  text: 'Cancel pay',
                  onclick: async () => {
                    const res = await openDialog({
                      title: `Cancel payment (${formatPaise(p.amountPaise)})`,
                      reasons: ['Duplicate entry', 'Wrong amount', 'Bounced / reversed'],
                      textLabel: 'Reason (required)',
                      textRequired: true,
                      textMinLength: 2,
                      confirmText: 'Cancel payment',
                      confirmDanger: true,
                    });
                    if (!res) return;
                    try {
                      await api(`/api/v1/staff/vendor-bill-payments/${encodeURIComponent(p.id)}/cancel`, {
                        method: 'POST',
                        body: { reason: res.text },
                      });
                      setStatus('Vendor payment cancelled.', 'ok');
                      await Promise.all([refreshVendors(), refreshBills()]);
                    } catch (e) { setStatus(e.message, 'err'); }
                  },
                })
              : el('span', { text: 'Cancelled' }),
          ]));
        }
        card.appendChild(payList);
      }

      if (b.status === 'ACTIVE') {
        const actions = el('div', { class: 'row' });
        if (b.pendingPaise > 0) {
          actions.appendChild(el('button', {
            type: 'button',
            class: 'primary',
            text: 'Record Payment',
            onclick: () => openPayBillDialog(b),
          }));
        }
        actions.appendChild(el('button', {
          type: 'button',
          class: 'danger',
          text: 'Cancel Bill',
          onclick: async () => {
            const res = await openDialog({
              title: `Cancel bill (${formatPaise(b.amountPaise)})`,
              description: 'Active payments must be cancelled first.',
              reasons: ['Duplicate bill', 'Wrong amount', 'Returned goods'],
              textLabel: 'Reason (required)',
              textRequired: true,
              textMinLength: 2,
              confirmText: 'Cancel bill',
              confirmDanger: true,
            });
            if (!res) return;
            try {
              await api(`/api/v1/staff/vendor-bills/${encodeURIComponent(b.id)}/cancel`, {
                method: 'POST',
                body: { reason: res.text },
              });
              setStatus('Vendor bill cancelled.', 'ok');
              await Promise.all([refreshVendors(), refreshBills()]);
            } catch (e) { setStatus(e.message, 'err'); }
          },
        }));
        card.appendChild(actions);
      }

      list.appendChild(card);
    }
  }

  async function refreshAll() {
    await refreshCategories();
    await Promise.all([refreshExpenses(), refreshVendors(), refreshBills()]);
  }

  async function onAuthenticated(me) {
    isAuthenticated = true;
    $('loginSection').classList.add('hidden');
    $('appSection').classList.remove('hidden');
    $('loginStatus').className = 'hidden';
    staffNav.setAuth(me);

    if (me.role !== 'OWNER' && me.role !== 'MANAGER') {
      $('forbiddenCard').classList.remove('hidden');
      $('expContent').classList.add('hidden');
      return;
    }

    $('forbiddenCard').classList.add('hidden');
    $('expContent').classList.remove('hidden');
    await refreshAll();
  }

  $('tabExpBtn').addEventListener('click', () => switchTab('expenses'));
  $('tabVendorsBtn').addEventListener('click', () => switchTab('vendors'));
  $('showCancelledExp').addEventListener('change', () => refreshExpenses().catch((e) => setStatus(e.message, 'err')));
  $('showCancelledBills').addEventListener('change', () => refreshBills().catch((e) => setStatus(e.message, 'err')));

  $('addCategoryForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/v1/staff/expense-categories', {
        method: 'POST',
        body: { name: $('newCatName').value.trim() },
      });
      $('newCatName').value = '';
      setStatus('Category added.', 'ok');
      await refreshCategories();
    } catch (err) { setStatus(err.message, 'err'); }
  });

  for (const id of ['expDate', 'expAmountRs', 'expCategory', 'expMethod', 'expFromDrawer', 'expNote']) {
    $(id).addEventListener('input', () => { expKey = uuid(); });
    $(id).addEventListener('change', () => { expKey = uuid(); });
  }
  for (const id of ['billVendor', 'billCategory', 'billDate', 'billAmountRs', 'billNumber', 'billNote']) {
    $(id).addEventListener('input', () => { billKey = uuid(); });
    $(id).addEventListener('change', () => { billKey = uuid(); });
  }

  $('addExpenseForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (expSaving) return;
    expSaving = true;
    $('saveExpenseBtn').disabled = true;
    try {
      await api('/api/v1/staff/expenses', {
        method: 'POST',
        headers: { 'Idempotency-Key': expKey },
        body: {
          categoryId: $('expCategory').value,
          expenseDate: $('expDate').value,
          amountPaise: parseRupeesToPaise($('expAmountRs').value),
          paymentMethod: $('expMethod').value,
          fromCashDrawer: $('expMethod').value === 'CASH' ? $('expFromDrawer').checked : false,
          note: $('expNote').value.trim() || undefined,
        },
      });
      $('expAmountRs').value = '';
      $('expNote').value = '';
      $('expFromDrawer').checked = false;
      expKey = uuid();
      setStatus('Expense saved.', 'ok');
      await refreshExpenses();
    } catch (err) {
      setStatus(err.message, 'err');
    } finally {
      expSaving = false;
      $('saveExpenseBtn').disabled = false;
    }
  });

  $('addVendorForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/v1/staff/vendors', {
        method: 'POST',
        body: {
          name: $('vendorName').value.trim(),
          phone: $('vendorPhone').value.trim() || undefined,
        },
      });
      $('vendorName').value = '';
      $('vendorPhone').value = '';
      setStatus('Vendor added.', 'ok');
      await refreshVendors();
    } catch (err) { setStatus(err.message, 'err'); }
  });

  $('addBillForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (billSaving) return;
    billSaving = true;
    $('saveBillBtn').disabled = true;
    try {
      await api('/api/v1/staff/vendor-bills', {
        method: 'POST',
        headers: { 'Idempotency-Key': billKey },
        body: {
          vendorId: $('billVendor').value,
          categoryId: $('billCategory').value,
          billDate: $('billDate').value,
          billNumber: $('billNumber').value.trim() || undefined,
          amountPaise: parseRupeesToPaise($('billAmountRs').value),
          note: $('billNote').value.trim() || undefined,
        },
      });
      $('billAmountRs').value = '';
      $('billNumber').value = '';
      $('billNote').value = '';
      billKey = uuid();
      setStatus('Vendor bill saved.', 'ok');
      await Promise.all([refreshVendors(), refreshBills()]);
    } catch (err) {
      setStatus(err.message, 'err');
    } finally {
      billSaving = false;
      $('saveBillBtn').disabled = false;
    }
  });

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
    } catch (err) {
      showStatus($('loginStatus'), err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  syncExpDrawerVisibility();
  api('/api/v1/auth/staff/me', { skipAuthHandler: true }).then(onAuthenticated).catch(() => {});
})();

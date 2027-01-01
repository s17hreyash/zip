/* Shared helpers for .ZIP POS screens.
 * Strictly textContent (no raw HTML injection), CSP-safe (no inline styles/scripts).
 * Includes native <dialog> helper (replaces window.prompt) and global 401 session-expired handler.
 */
(function () {
  let onUnauthorizedHandler = null;

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = String(v);
        else if (k === 'text') node.textContent = String(v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        if (child === null || child === undefined || child === false) continue;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function formatPaise(paise) {
    const n = Number(paise || 0);
    const sign = n < 0 ? '-' : '';
    const abs = Math.abs(Math.trunc(n));
    return sign + 'Rs ' + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0');
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function onUnauthorized(fn) {
    onUnauthorizedHandler = typeof fn === 'function' ? fn : null;
  }

  async function api(url, opts) {
    const options = Object.assign({ credentials: 'same-origin' }, opts || {});
    const skipAuthHandler = Boolean(options.skipAuthHandler);
    delete options.skipAuthHandler;

    options.headers = Object.assign({}, options.headers || {});
    if (options.body !== undefined && typeof options.body !== 'string') {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }
    const res = await fetch(url, options);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (json && json.error && (json.error.code + ': ' + json.error.message)) || ('HTTP ' + res.status);
      const err = new Error(msg);
      err.status = res.status;
      err.payload = json;
      if (res.status === 401 && !skipAuthHandler && onUnauthorizedHandler) {
        onUnauthorizedHandler(err);
      }
      throw err;
    }
    return json.data;
  }

  function showStatus(node, msg, kind) {
    if (!node) return;
    node.className = kind || 'ok';
    node.textContent = msg;
  }

  /**
   * Native in-page modal <dialog> replacing window.prompt.
   * Options:
   *  - title: string
   *  - description?: string
   *  - quantity?: { label?: string, min: number, max: number, initial: number }
   *  - reasons?: string[]
   *  - textLabel?: string
   *  - textPlaceholder?: string
   *  - textRequired?: boolean
   *  - textMinLength?: number
   *  - confirmText?: string
   *  - confirmDanger?: boolean
   *  - cancelText?: string
   * Resolves to { quantity, text } or null when cancelled.
   */
  function openDialog(opts) {
    return new Promise((resolve) => {
      const options = opts || {};
      const dialog = el('dialog', { class: 'pos-dialog' });
      const errorEl = el('div', { class: 'dialog-error hidden' });
      let qty = options.quantity ? Number(options.quantity.initial || options.quantity.min || 1) : 1;
      const qtyMin = options.quantity ? Number(options.quantity.min || 1) : 1;
      const qtyMax = options.quantity ? Number(options.quantity.max || 1) : 1;
      const textInput = el('input', {
        type: 'text',
        placeholder: options.textPlaceholder || 'Enter reason...',
      });
      const chipButtons = [];

      let settled = false;
      function finish(result) {
        if (settled) return;
        settled = true;
        if (dialog.open) dialog.close();
        if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
        resolve(result);
      }

      const bodyChildren = [];
      if (options.description) {
        bodyChildren.push(el('p', { class: 'muted', text: options.description }));
      }

      if (options.quantity) {
        const valEl = el('span', { class: 'qty-val', text: String(qty) });
        const minusBtn = el('button', {
          type: 'button',
          class: 'icon-btn',
          'aria-label': 'Decrease quantity',
          text: '−',
          onclick: () => {
            if (qty > qtyMin) {
              qty -= 1;
              valEl.textContent = String(qty);
            }
          },
        });
        const plusBtn = el('button', {
          type: 'button',
          class: 'icon-btn',
          'aria-label': 'Increase quantity',
          text: '+',
          onclick: () => {
            if (qty < qtyMax) {
              qty += 1;
              valEl.textContent = String(qty);
            }
          },
        });
        bodyChildren.push(el('div', { class: 'dialog-label' }, [
          el('span', { text: options.quantity.label || 'Quantity' }),
          el('div', { class: 'dialog-qty-row' }, [
            minusBtn,
            valEl,
            plusBtn,
            el('span', { class: 'muted', text: `Max ${qtyMax}` }),
          ]),
        ]));
      }

      if (Array.isArray(options.reasons) && options.reasons.length > 0) {
        const chipRow = el('div', { class: 'dialog-chips' });
        for (const reason of options.reasons) {
          const btn = el('button', {
            type: 'button',
            class: 'dialog-chip',
            text: reason,
            onclick: () => {
              textInput.value = reason;
              for (const b of chipButtons) b.className = 'dialog-chip';
              btn.className = 'dialog-chip active';
              errorEl.className = 'dialog-error hidden';
            },
          });
          chipButtons.push(btn);
          chipRow.appendChild(btn);
        }
        bodyChildren.push(el('div', { class: 'dialog-label' }, [
          el('span', { text: 'Common reasons' }),
          chipRow,
        ]));
      }

      textInput.addEventListener('input', () => {
        for (const b of chipButtons) {
          b.className = b.textContent === textInput.value ? 'dialog-chip active' : 'dialog-chip';
        }
        errorEl.className = 'dialog-error hidden';
      });

      bodyChildren.push(el('label', { class: 'dialog-label' }, [
        el('span', { text: options.textLabel || 'Reason' }),
        textInput,
      ]));
      bodyChildren.push(errorEl);

      const confirmBtn = el('button', {
        type: 'submit',
        class: options.confirmDanger ? 'danger big' : 'primary big',
        text: options.confirmText || 'Confirm',
      });
      const cancelBtn = el('button', {
        type: 'button',
        text: options.cancelText || 'Cancel',
        onclick: () => finish(null),
      });

      const form = el('form', {}, [
        el('div', { class: 'dialog-head' }, [
          el('h2', { text: options.title || 'Confirm action' }),
        ]),
        el('div', { class: 'dialog-body' }, bodyChildren),
        el('div', { class: 'dialog-foot' }, [cancelBtn, confirmBtn]),
      ]);

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const trimmed = textInput.value.trim();
        const minLen = options.textMinLength !== undefined ? options.textMinLength : (options.textRequired ? 1 : 0);
        if (options.textRequired && trimmed.length < minLen) {
          errorEl.textContent = minLen > 1
            ? `Please enter a reason (at least ${minLen} characters).`
            : 'Please enter a reason.';
          errorEl.className = 'dialog-error';
          textInput.focus();
          return;
        }
        finish({ quantity: qty, text: trimmed });
      });

      dialog.addEventListener('cancel', (e) => {
        e.preventDefault();
        finish(null);
      });

      dialog.appendChild(form);
      document.body.appendChild(dialog);
      dialog.showModal();
      textInput.focus();
    });
  }

  const CHANNEL_LABELS = {
    DINE_IN: 'Dine-in',
    TAKEAWAY: 'Takeaway',
    COUNTER: 'Counter',
    TABLE_QR: 'QR order',
    PRE_ARRIVAL: 'Pre-order',
    DELIVERY: 'Delivery',
  };

  const ORDER_STATUS_LABELS = {
    PENDING_ACK: 'New order',
    PENDING_ACCEPTANCE: 'Needs approval',
    NOT_YET: 'Not yet',
    PREPARING: 'Preparing',
    READY: 'Ready',
    OUT_FOR_DELIVERY: 'Out for delivery',
    COMPLETED: 'Completed',
    CANCELLED: 'Cancelled',
    REJECTED: 'Rejected',
    EXPIRED: 'Expired',
  };

  const PAYMENT_STATUS_LABELS = {
    UNPAID: 'Unpaid',
    PENDING_VERIFICATION: 'Verifying',
    PARTIALLY_PAID: 'Part paid',
    PAID: 'Paid',
    FAILED: 'Failed',
    VOIDED: 'Voided',
    WAIVED: 'Waived',
    REFUND_PENDING: 'Refund due',
    REFUNDED: 'Refunded',
  };

  const PAYMENT_METHOD_LABELS = {
    CASH: 'Cash',
    UPI: 'UPI',
    CARD: 'Card',
  };

  const ROLE_LABELS = {
    OWNER: 'Owner',
    MANAGER: 'Manager',
    BARISTA_STAFF: 'Staff',
  };

  function channelLabel(ch) {
    return CHANNEL_LABELS[ch] || ch || '';
  }

  function orderStatusLabel(st) {
    return ORDER_STATUS_LABELS[st] || st || '';
  }

  function paymentStatusLabel(st) {
    return PAYMENT_STATUS_LABELS[st] || st || '';
  }

  function paymentMethodLabel(m) {
    return PAYMENT_METHOD_LABELS[m] || m || '';
  }

  function formatPaidMethodsSummary(payments) {
    if (!Array.isArray(payments) || payments.length === 0) return '';
    const totals = new Map();
    for (const p of payments) {
      if (p.status !== 'PAID') continue;
      totals.set(p.method, (totals.get(p.method) || 0) + Number(p.amountPaise || 0));
    }
    if (totals.size === 0) return '';
    const parts = [];
    for (const method of ['CASH', 'UPI', 'CARD']) {
      const amt = totals.get(method);
      if (amt > 0) parts.push(`${paymentMethodLabel(method)} ${formatPaise(amt)}`);
    }
    return parts.join(' + ');
  }

  function roleLabel(role) {
    return ROLE_LABELS[role] || 'Staff';
  }

  function formatStaffLabel(fullName, role) {
    const rLabel = roleLabel(role);
    const cleanName = String(fullName || '').trim();
    if (!cleanName || cleanName.toLowerCase() === rLabel.toLowerCase()) {
      return rLabel;
    }
    return `${cleanName} · ${rLabel}`;
  }

  function formatLocalTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function isSameLocalDay(iso) {
    if (!iso) return false;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return false;
    const now = new Date();
    return (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    );
  }

  function formatItemSummary(it) {
    const activeQty = it.activeQuantity ?? it.quantity;
    const removedQty = it.removedQuantity ?? 0;
    if (it.isCancelled || activeQty === 0) {
      return `${it.name} (Cancelled)`;
    }
    if (removedQty > 0) {
      return `${activeQty}x ${it.name} (${removedQty} cancelled)`;
    }
    return `${activeQty}x ${it.name}`;
  }

  function populatePhysicalDevices(selectEl, devices, storageKey) {
    const physical = (devices || []).filter((d) => d.status === 'ACTIVE' && !d.isVirtualOnline);
    const prevUi = selectEl.value;
    let saved = '';
    try {
      saved = window.localStorage.getItem(storageKey) || '';
    } catch {
      saved = '';
    }
    clear(selectEl);
    if (physical.length === 0) {
      selectEl.appendChild(el('option', { value: '', text: 'No physical device (add in Setup)' }));
      selectEl.disabled = true;
      return '';
    }
    selectEl.disabled = false;
    for (const d of physical) {
      selectEl.appendChild(el('option', { value: d.id, text: `${d.label} (${d.deviceCode})` }));
    }
    const pick = [prevUi, saved].find((id) => id && physical.some((d) => d.id === id)) || physical[0].id;
    selectEl.value = pick;
    try {
      window.localStorage.setItem(storageKey, pick);
    } catch {
      // ignore storage errors
    }
    return pick;
  }

  function saveSelectedDevice(storageKey, deviceId) {
    if (!deviceId) return;
    try {
      window.localStorage.setItem(storageKey, deviceId);
    } catch {
      // ignore storage errors
    }
  }

  /**
   * Native in-page confirmation dialog (strict CSP, no window.confirm).
   * Resolves to true when confirmed, false when cancelled.
   */
  function confirmDialog(opts) {
    return new Promise((resolve) => {
      const options = opts || {};
      const dialog = el('dialog', { class: 'pos-dialog', 'aria-label': options.title || 'Confirm' });
      let settled = false;
      function finish(ok) {
        if (settled) return;
        settled = true;
        if (dialog.open) dialog.close();
        if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
        resolve(ok);
      }

      const cancelBtn = el('button', {
        type: 'button',
        text: options.cancelText || 'Cancel',
        onclick: () => finish(false),
      });
      const okBtn = el('button', {
        type: 'button',
        class: options.danger ? 'danger big' : 'primary big',
        text: options.confirmText || 'Confirm',
        onclick: () => finish(true),
      });

      dialog.addEventListener('cancel', (e) => {
        e.preventDefault();
        finish(false);
      });
      dialog.appendChild(el('div', { class: 'dialog-head' }, [
        el('h2', { text: options.title || 'Confirm' }),
      ]));
      dialog.appendChild(el('div', { class: 'dialog-body' }, [
        el('p', { class: 'muted', text: options.message || 'Are you sure?' }),
      ]));
      dialog.appendChild(el('div', { class: 'dialog-foot' }, [cancelBtn, okBtn]));
      document.body.appendChild(dialog);
      dialog.showModal();
      cancelBtn.focus();
    });
  }

  const STAFF_NAV_ITEMS = [
    { id: 'tables', label: 'Tables', href: '/test/counter', header: true, roles: ['OWNER', 'MANAGER', 'BARISTA_STAFF'] },
    { id: 'orders', label: 'Orders', href: '/test/counter?view=orders', header: true, roles: ['OWNER', 'MANAGER', 'BARISTA_STAFF'] },
    { id: 'kitchen', label: 'Kitchen', href: '/test/kitchen', header: true, roles: ['OWNER', 'MANAGER', 'BARISTA_STAFF'] },
    { id: 'dashboard', label: 'Dashboard', href: '/test/dashboard', header: true, roles: ['OWNER', 'MANAGER'] },
    { id: 'expenses', label: 'Expenses & Vendors', href: '/test/expenses', header: false, roles: ['OWNER', 'MANAGER'] },
    { id: 'dayend', label: 'Day-End', href: '/test/counter?view=dayend', header: false, roles: ['OWNER', 'MANAGER'] },
    { id: 'setup', label: 'Setup', href: '/test/setup', header: false, roles: ['OWNER', 'MANAGER'] },
  ];

  /**
   * Single shared header & Menu dialog builder for all staff pages.
   * Strict CSP, textContent only, role-gated visibility, draft-loss confirmation.
   */
  function initStaffNav(opts) {
    const options = opts || {};
    const header = document.getElementById(options.headerId || 'staffTopbar');
    if (!header) {
      throw new Error('Missing #staffTopbar header element.');
    }
    clear(header);

    let activePage = options.activePage || 'tables';
    let currentRole = null;
    let ordersCount = null;
    let isSignedIn = false;

    const existingDialog = document.getElementById('staffMenuDialog');
    if (existingDialog) existingDialog.remove();

    const mobileLabelEl = el('span', { class: 'mobile-page-label', text: '' });
    const navEl = el('nav', { class: 'topbar-nav hidden', 'aria-label': 'Staff navigation' });
    const menuBtn = el('button', {
      id: 'staffMenuBtn',
      type: 'button',
      class: 'menu-toggle-btn hidden',
      'aria-haspopup': 'dialog',
      'aria-controls': 'staffMenuDialog',
      text: 'Menu',
    });

    const staffChip = el('div', { class: 'topbar-chip', text: '' });
    const menuLinksWrap = el('div', { class: 'stack-sm' });
    const menuExtrasWrap = el('div', { class: 'stack-sm menu-extras hidden' });
    const logoutBtn = el('button', {
      type: 'button',
      class: 'danger action-full',
      text: 'Log out',
    });

    const menuDialog = el('dialog', {
      id: 'staffMenuDialog',
      class: 'pos-menu-dialog',
      'aria-label': 'Staff menu',
    });
    const closeMenu = () => {
      if (menuDialog.open) menuDialog.close();
    };

    menuDialog.appendChild(el('div', { class: 'dialog-head' }, [
      el('h2', { text: 'Menu' }),
      el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close menu', text: '×', onclick: closeMenu }),
    ]));

    const bodyChildren = [staffChip, menuLinksWrap];
    if (Array.isArray(options.extraControls) && options.extraControls.length > 0) {
      for (const ctrl of options.extraControls) {
        if (!ctrl) continue;
        ctrl.classList.remove('hidden');
        menuExtrasWrap.appendChild(ctrl);
      }
      menuExtrasWrap.classList.remove('hidden');
      bodyChildren.push(menuExtrasWrap);
    }
    bodyChildren.push(logoutBtn);
    menuDialog.appendChild(el('div', { class: 'dialog-body' }, bodyChildren));
    menuDialog.addEventListener('click', (e) => {
      if (e.target === menuDialog) closeMenu();
    });
    document.body.appendChild(menuDialog);

    async function handleNavClick(e, item) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      if (typeof options.onNavigate === 'function' && options.onNavigate(item.id)) {
        e.preventDefault();
        closeMenu();
        return;
      }
      if (typeof options.beforeLeave === 'function' && options.beforeLeave()) {
        e.preventDefault();
        closeMenu();
        const ok = await confirmDialog({
          title: 'Unsent items on bill',
          message: options.beforeLeaveMessage || 'You have unsent items on a bill. Leave Billing and lose these unsent items?',
          confirmText: 'Leave & discard',
          cancelText: 'Stay on Billing',
          danger: true,
        });
        if (ok) {
          if (typeof options.onConfirmedLeave === 'function') options.onConfirmedLeave();
          window.location.href = item.href;
        }
      } else {
        closeMenu();
      }
    }

    const brandLink = el('a', {
      class: 'brand',
      href: '/test/counter',
      onclick: (e) => handleNavClick(e, STAFF_NAV_ITEMS[0]),
    }, [
      el('span', { class: 'brand-mark', text: '.Z' }),
      el('span', { text: '.ZIP' }),
    ]);

    header.appendChild(brandLink);
    header.appendChild(mobileLabelEl);
    header.appendChild(navEl);
    header.appendChild(el('div', { class: 'topbar-spacer' }));
    header.appendChild(menuBtn);

    menuBtn.addEventListener('click', () => {
      if (!menuDialog.open) menuDialog.showModal();
    });

    logoutBtn.addEventListener('click', async () => {
      if (typeof options.beforeLeave === 'function' && options.beforeLeave()) {
        closeMenu();
        const ok = await confirmDialog({
          title: 'Unsent items on bill',
          message: 'You have unsent items on a bill. Log out and lose these unsent items?',
          confirmText: 'Log out',
          cancelText: 'Cancel',
          danger: true,
        });
        if (!ok) return;
        if (typeof options.onConfirmedLeave === 'function') options.onConfirmedLeave();
      }
      closeMenu();
      if (typeof options.onLogout === 'function') await options.onLogout();
    });

    function itemLabel(item) {
      if (item.id === 'orders' && typeof ordersCount === 'number') {
        return `Orders (${ordersCount})`;
      }
      return item.label;
    }

    function render() {
      const currentMeta = STAFF_NAV_ITEMS.find((i) => i.id === activePage);
      mobileLabelEl.textContent = isSignedIn && currentMeta ? currentMeta.label : '';
      mobileLabelEl.className = isSignedIn && currentMeta ? 'mobile-page-label' : 'mobile-page-label hidden';

      navEl.className = isSignedIn ? 'topbar-nav' : 'topbar-nav hidden';
      menuBtn.className = isSignedIn ? 'menu-toggle-btn' : 'menu-toggle-btn hidden';

      clear(navEl);
      clear(menuLinksWrap);
      if (!isSignedIn || !currentRole) return;

      for (const item of STAFF_NAV_ITEMS) {
        if (!item.roles.includes(currentRole)) continue;
        const isActive = item.id === activePage;
        const text = itemLabel(item);

        if (item.header) {
          const link = el('a', {
            class: isActive ? 'nav-link active' : 'nav-link',
            href: item.href,
            'aria-current': isActive ? 'page' : false,
            text,
            onclick: (e) => handleNavClick(e, item),
          });
          navEl.appendChild(link);
        }

        const menuItem = el('a', {
          class: isActive ? 'menu-list-item active' : 'menu-list-item',
          href: item.href,
          'aria-current': isActive ? 'page' : false,
          text,
          onclick: (e) => handleNavClick(e, item),
        });
        menuLinksWrap.appendChild(menuItem);
      }
    }

    render();

    return {
      setAuth(me) {
        isSignedIn = Boolean(me);
        currentRole = me ? me.role : null;
        if (me && me.user) {
          staffChip.textContent = formatStaffLabel(me.user.fullName, me.role);
        }
        render();
      },
      clearAuth() {
        isSignedIn = false;
        currentRole = null;
        closeMenu();
        render();
      },
      setActive(pageId) {
        activePage = pageId;
        render();
      },
      setOrdersCount(n) {
        ordersCount = Number.isFinite(Number(n)) ? Number(n) : null;
        render();
      },
      closeMenu,
    };
  }

  window.ZipTest = {
    el,
    clear,
    formatPaise,
    uuid,
    api,
    onUnauthorized,
    showStatus,
    openDialog,
    confirmDialog,
    initStaffNav,
    channelLabel,
    orderStatusLabel,
    paymentStatusLabel,
    paymentMethodLabel,
    formatPaidMethodsSummary,
    roleLabel,
    formatStaffLabel,
    formatLocalTime,
    isSameLocalDay,
    formatItemSummary,
    populatePhysicalDevices,
    saveSelectedDevice,
  };
})();

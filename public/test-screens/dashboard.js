/* .ZIP Owner Dashboard & Monthly Report.
 * Owner and Manager only (enforced on server), integer paise formatted safely,
 * strict CSP (no inline styles/scripts), textContent only, pure SVG bar charts.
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
    paymentMethodLabel,
    formatStaffLabel,
  } = window.ZipTest;
  const $ = (id) => document.getElementById(id);
  const SVG_NS = 'http://www.w3.org/2000/svg';

  let isAuthenticated = false;
  let activeTab = 'today';

  function svgEl(tag, attrs, text) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null) node.setAttribute(k, String(v));
      }
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function showSessionExpiredLogin() {
    isAuthenticated = false;
    $('appSection').classList.add('hidden');
    $('logoutBtn').classList.add('hidden');
    $('navExpensesLink').classList.add('hidden');
    $('loginSection').classList.remove('hidden');
    $('loginNotice').className = 'warn';
    $('loginNotice').textContent = 'Your login ended. Please sign in again.';
    $('loginPass').value = '';
    $('loginEmail').focus();
  }

  onUnauthorized(() => {
    if (isAuthenticated) showSessionExpiredLogin();
  });

  function setStatus(msg, kind) {
    const bar = $('statusBar');
    if (!msg) {
      bar.className = 'hidden';
      bar.textContent = '';
      return;
    }
    showStatus(bar, msg, kind);
  }

  function switchTab(name) {
    activeTab = name;
    const isToday = name === 'today';
    $('todayPanel').className = isToday ? 'stack' : 'stack hidden';
    $('monthPanel').className = isToday ? 'stack hidden' : 'stack';
    $('tabTodayBtn').className = isToday ? 'view-tab active' : 'view-tab';
    $('tabTodayBtn').setAttribute('aria-selected', isToday ? 'true' : 'false');
    $('tabMonthBtn').className = isToday ? 'view-tab' : 'view-tab active';
    $('tabMonthBtn').setAttribute('aria-selected', isToday ? 'false' : 'true');
  }

  function renderKpiGrid(container, cards) {
    clear(container);
    for (const c of cards) {
      container.appendChild(el('div', { class: c.muted ? 'kpi-box dash-kpi-muted' : 'kpi-box' }, [
        el('div', { class: 'kpi-label', text: c.label }),
        el('div', { class: 'kpi-value', text: c.value }),
        c.sub ? el('div', { class: 'muted', text: c.sub }) : null,
      ]));
    }
  }

  function renderSvgVerticalBars(container, data, labelKey, valueKey, opts) {
    clear(container);
    const maxVal = data.reduce((m, d) => Math.max(m, Number(d[valueKey] || 0)), 0);
    if (maxVal <= 0) {
      container.appendChild(el('div', { class: 'muted', text: (opts && opts.emptyText) || 'No completed sales for this period.' }));
      return;
    }

    const barW = (opts && opts.barWidth) || 22;
    const gap = (opts && opts.gap) || 8;
    const padLeft = 10;
    const padRight = 10;
    const padTop = 18;
    const padBottom = 34;
    const plotH = 140;
    const width = Math.max(320, padLeft + padRight + data.length * (barW + gap) - gap);
    const height = padTop + plotH + padBottom;

    const svg = svgEl('svg', {
      viewBox: `0 0 ${width} ${height}`,
      width,
      height,
      class: 'dash-svg-chart',
      role: 'img',
      'aria-label': (opts && opts.ariaLabel) || 'Sales bar chart',
    });

    // Baseline
    svg.appendChild(svgEl('line', {
      x1: padLeft,
      y1: padTop + plotH,
      x2: width - padRight,
      y2: padTop + plotH,
      class: 'dash-svg-axis',
    }));

    const labelStep = (opts && opts.labelStep) || 1;
    data.forEach((d, i) => {
      const val = Number(d[valueKey] || 0);
      const x = padLeft + i * (barW + gap);
      const h = val > 0 ? Math.max(3, Math.round((val / maxVal) * plotH)) : 0;
      const y = padTop + plotH - h;

      if (h > 0) {
        const rect = svgEl('rect', {
          x,
          y,
          width: barW,
          height: h,
          rx: 3,
          class: 'dash-svg-bar',
        });
        rect.appendChild(svgEl('title', {}, `${d[labelKey]}: ${formatPaise(val)}`));
        svg.appendChild(rect);

        if (opts && opts.showPeakValue && val === maxVal) {
          svg.appendChild(svgEl('text', {
            x: x + barW / 2,
            y: Math.max(12, y - 4),
            'text-anchor': 'middle',
            class: 'dash-svg-val',
          }, formatPaise(val)));
        }
      }

      if (i % labelStep === 0 || (opts && opts.alwaysShowLast && i === data.length - 1)) {
        svg.appendChild(svgEl('text', {
          x: x + barW / 2,
          y: padTop + plotH + 18,
          'text-anchor': 'middle',
          class: 'dash-svg-label',
        }, String(d[labelKey])));
      }
    });

    container.appendChild(svg);
  }

  function renderHorizontalBreakdown(container, rows, emptyText) {
    clear(container);
    const maxVal = rows.reduce((m, r) => Math.max(m, Math.max(0, Number(r.valuePaise || 0))), 0);
    if (rows.length === 0) {
      container.appendChild(el('div', { class: 'muted', text: emptyText || 'No data.' }));
      return;
    }

    for (const r of rows) {
      const val = Math.max(0, Number(r.valuePaise || 0));
      const pctWidth = maxVal > 0 ? Math.round((val / maxVal) * 100) : 0;
      const barSvg = svgEl('svg', {
        viewBox: '0 0 100 10',
        preserveAspectRatio: 'none',
        class: 'dash-hbar-svg',
        'aria-hidden': 'true',
      });
      barSvg.appendChild(svgEl('rect', { x: 0, y: 0, width: 100, height: 10, rx: 0, class: 'dash-hbar-track' }));
      if (pctWidth > 0) {
        barSvg.appendChild(svgEl('rect', { x: 0, y: 0, width: pctWidth, height: 10, rx: 0, class: 'dash-hbar-fill' }));
      }

      container.appendChild(el('div', { class: 'dash-split-row' }, [
        el('div', { class: 'row-between' }, [
          el('strong', { text: r.label }),
          el('span', { class: 'num dash-split-amt', text: formatPaise(r.valuePaise) }),
        ]),
        barSvg,
        r.meta ? el('div', { class: 'muted num', text: r.meta }) : null,
      ]));
    }
  }

  function renderItemRanking(container, items, emptyText) {
    clear(container);
    if (!Array.isArray(items) || items.length === 0) {
      container.appendChild(el('div', { class: 'muted', text: emptyText || 'No items sold yet.' }));
      return;
    }
    items.forEach((it, idx) => {
      container.appendChild(el('div', { class: 'dash-rank-row' }, [
        el('span', { class: 'dash-rank-num', text: `${idx + 1}` }),
        el('div', { class: 'dash-rank-name' }, [
          el('strong', { text: it.name }),
          el('span', { class: 'muted num', text: `${it.quantity} sold` }),
        ]),
        el('span', { class: 'num dash-split-amt', text: formatPaise(it.revenuePaise) }),
      ]));
    });
  }

  function renderToday(d) {
    $('dashCafeTitle').textContent = d.cafeName;
    $('dashSubtitle').textContent = `Timezone: ${d.timezone} · Business date: ${d.businessDate}`;
    if (!$('todayDateInput').value) $('todayDateInput').value = d.businessDate;

    renderKpiGrid($('todayKpis'), [
      { label: 'Sales', value: formatPaise(d.salesPaise), sub: `${d.completedOrderCount} paid/completed order${d.completedOrderCount === 1 ? '' : 's'}` },
      { label: 'Bills', value: String(d.billCount), sub: d.cancelledOrderCount > 0 ? `${d.cancelledOrderCount} cancelled excluded` : 'Paid or completed bills' },
      { label: 'Average bill', value: formatPaise(d.averageBillPaise), sub: d.discountPaise > 0 ? `After ${formatPaise(d.discountPaise)} discount` : 'Net of discounts' },
      { label: 'Tax (GST)', value: formatPaise(d.taxPaise), sub: 'Included in sales' },
      { label: 'Refunds', value: formatPaise(d.refundsPaise), sub: 'Shown separately' },
      { label: 'Waived', value: formatPaise(d.waivedPaise), sub: 'Shown separately' },
      d.expenses.status === 'RECORDED'
        ? { label: 'Expenses', value: formatPaise(d.expenses.amountPaise), sub: `${d.expenses.expenseCount} exp · ${d.expenses.vendorBillCount} bill${d.expenses.vendorBillCount === 1 ? '' : 's'}` }
        : { label: 'Expenses', value: d.expenses.label, sub: 'Add in Expenses & Vendors', muted: true },
      d.profit.status === 'ESTIMATED'
        ? { label: 'Estimated profit', value: formatPaise(d.profit.amountPaise), sub: 'Sales − Tax − Refunds − Waived − Expenses' }
        : { label: 'Estimated profit', value: d.profit.label, sub: 'Needs expenses first', muted: true },
    ]);

    renderHorizontalBreakdown(
      $('todayExpenseCats'),
      (d.expensesByCategory || []).map((c) => ({
        label: c.name,
        valuePaise: c.amountPaise,
        meta: `${c.count} entr${c.count === 1 ? 'y' : 'ies'}`,
      })),
      'No expenses or vendor bills recorded for this date.',
    );

    renderHorizontalBreakdown(
      $('todayPaymentSplit'),
      d.paymentSplit.list.map((m) => ({
        label: paymentMethodLabel(m.method),
        valuePaise: m.netPaise,
        meta: `Gross ${formatPaise(m.grossPaise)} · Refunded ${formatPaise(m.refundedPaise)}`,
      })),
      'No payments recorded today.',
    );

    renderSvgVerticalBars(
      $('hourlyChartBox'),
      d.salesByHour.map((h) => ({ ...h, shortLabel: String(h.hour).padStart(2, '0') })),
      'shortLabel',
      'salesPaise',
      {
        barWidth: 20,
        gap: 6,
        labelStep: 2,
        alwaysShowLast: true,
        showPeakValue: true,
        ariaLabel: 'Hourly sales bar chart',
        emptyText: 'No completed sales for this date.',
      },
    );

    renderItemRanking($('todayTopItems'), d.topItems, 'No items sold for this date.');
  }

  function renderMonthly(d) {
    renderKpiGrid($('monthKpis'), [
      { label: 'Monthly sales', value: formatPaise(d.salesPaise), sub: `${d.completedOrderCount} paid/completed order${d.completedOrderCount === 1 ? '' : 's'}` },
      { label: 'Bills', value: String(d.billCount), sub: d.cancelledOrderCount > 0 ? `${d.cancelledOrderCount} cancelled excluded` : 'Paid or completed bills' },
      { label: 'Average bill', value: formatPaise(d.averageBillPaise), sub: d.discountPaise > 0 ? `After ${formatPaise(d.discountPaise)} discount` : 'Net of discounts' },
      { label: 'Tax (GST)', value: formatPaise(d.taxPaise), sub: 'Included in sales' },
      { label: 'Refunds', value: formatPaise(d.refundsPaise), sub: 'Shown separately' },
      { label: 'Waived', value: formatPaise(d.waivedPaise), sub: 'Shown separately' },
      d.expenses.status === 'RECORDED'
        ? { label: 'Expenses', value: formatPaise(d.expenses.amountPaise), sub: `${d.expenses.expenseCount} exp · ${d.expenses.vendorBillCount} bill${d.expenses.vendorBillCount === 1 ? '' : 's'}` }
        : { label: 'Expenses', value: d.expenses.label, sub: 'Add in Expenses & Vendors', muted: true },
      d.profit.status === 'ESTIMATED'
        ? { label: 'Estimated profit', value: formatPaise(d.profit.amountPaise), sub: 'Sales − Tax − Refunds − Waived − Expenses' }
        : { label: 'Estimated profit', value: d.profit.label, sub: 'Needs expenses first', muted: true },
    ]);

    renderHorizontalBreakdown(
      $('monthExpenseCats'),
      (d.expensesByCategory || []).map((c) => ({
        label: c.name,
        valuePaise: c.amountPaise,
        meta: `${c.count} entr${c.count === 1 ? 'y' : 'ies'}`,
      })),
      'No expenses or vendor bills recorded for this month.',
    );

    renderSvgVerticalBars(
      $('dailyChartBox'),
      d.salesByDay.map((day) => ({ ...day, shortLabel: String(day.day) })),
      'shortLabel',
      'salesPaise',
      {
        barWidth: 16,
        gap: 5,
        labelStep: 2,
        alwaysShowLast: true,
        showPeakValue: true,
        ariaLabel: 'Daily sales bar chart for the month',
        emptyText: 'No completed sales for this month.',
      },
    );

    renderHorizontalBreakdown(
      $('monthPaymentSplit'),
      d.paymentSplit.list.map((m) => ({
        label: paymentMethodLabel(m.method),
        valuePaise: m.netPaise,
        meta: `Gross ${formatPaise(m.grossPaise)} · Refunded ${formatPaise(m.refundedPaise)}`,
      })),
      'No payments recorded this month.',
    );

    const nonZeroChannels = d.byOrderType.filter((c) => c.orderCount > 0 || c.salesPaise > 0);
    renderHorizontalBreakdown(
      $('monthChannelSplit'),
      (nonZeroChannels.length > 0 ? nonZeroChannels : d.byOrderType).map((c) => ({
        label: channelLabel(c.channel),
        valuePaise: c.salesPaise,
        meta: `${c.orderCount} completed order${c.orderCount === 1 ? '' : 's'}`,
      })),
      'No completed orders this month.',
    );

    renderItemRanking($('monthBestSellers'), d.bestSellers, 'No items sold for this month.');
  }

  async function loadToday() {
    const dt = $('todayDateInput').value;
    const qs = dt ? `?date=${encodeURIComponent(dt)}` : '';
    const data = await api(`/api/v1/staff/reports/dashboard${qs}`);
    renderToday(data);
    setStatus('', 'ok');
  }

  async function loadMonthly() {
    const m = $('monthInput').value;
    const qs = m ? `?month=${encodeURIComponent(m)}` : '';
    const data = await api(`/api/v1/staff/reports/monthly${qs}`);
    $('monthInput').value = data.month;
    renderMonthly(data);
    setStatus('', 'ok');
  }

  async function onAuthenticated(me) {
    isAuthenticated = true;
    $('loginSection').classList.add('hidden');
    $('appSection').classList.remove('hidden');
    $('logoutBtn').classList.remove('hidden');
    $('loginStatus').className = 'hidden';
    $('loginNotice').className = 'muted';
    $('loginNotice').textContent = 'Owner and Manager only. Sign in to view sales reports.';

    if (me.role !== 'OWNER' && me.role !== 'MANAGER') {
      $('forbiddenCard').classList.remove('hidden');
      $('dashContent').classList.add('hidden');
      $('navExpensesLink').classList.add('hidden');
      return;
    }

    $('navExpensesLink').classList.remove('hidden');
    $('forbiddenCard').classList.add('hidden');
    $('dashContent').classList.remove('hidden');
    $('dashSubtitle').textContent = formatStaffLabel(me.user.fullName, me.role);

    try {
      await loadToday();
      await loadMonthly();
    } catch (e) {
      if (e && e.status === 403) {
        $('forbiddenCard').classList.remove('hidden');
        $('dashContent').classList.add('hidden');
        return;
      }
      setStatus(e.message, 'err');
    }
  }

  $('tabTodayBtn').addEventListener('click', () => switchTab('today'));
  $('tabMonthBtn').addEventListener('click', () => switchTab('month'));
  $('refreshTodayBtn').addEventListener('click', () => loadToday().catch((e) => setStatus(e.message, 'err')));
  $('todayDateInput').addEventListener('change', () => loadToday().catch((e) => setStatus(e.message, 'err')));
  $('refreshMonthBtn').addEventListener('click', () => loadMonthly().catch((e) => setStatus(e.message, 'err')));
  $('monthInput').addEventListener('change', () => loadMonthly().catch((e) => setStatus(e.message, 'err')));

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

  $('logoutBtn').addEventListener('click', async () => {
    isAuthenticated = false;
    await api('/api/v1/auth/staff/logout', { method: 'POST', skipAuthHandler: true }).catch(() => {});
    location.reload();
  });

  api('/api/v1/auth/staff/me', { skipAuthHandler: true }).then(onAuthenticated).catch(() => {});
})();

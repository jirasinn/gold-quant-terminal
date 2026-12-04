(() => {
  const state = {
    lang: localStorage.getItem('gq_lang') || 'th',
    theme: localStorage.getItem('gq_theme') || 'light',
    page: 'home',
    interval: '15m',
    journalMode: 'live',
    notifyChannel: 'LINE_BRIDGE',
    account: null,
    openPositions: [],
    botStatus: null,
    journal: null,
    latestTick: null,
    lastCandle: null,
    chart: null,
    candleSeries: null,
    ema20Series: null,
    ema50Series: null,
    priceLines: [],
    rChart: null,
    rBotSeries: null,
    rShadowSeries: null,
    replayChart: null,
    replayBotSeries: null,
    replayShadowSeries: null,
  };

  const I18N = {
    th: {
      brandSub: 'ระบบบอทบริหารพอร์ตทองคำส่วนตัว (Paper Forward-Test)',
      thaiGoldLabel: 'ทองแท่งไทย 96.5%',
      themeDark: 'โหมดมืด',
      themeLight: 'โหมดสว่าง',
      navHome: 'ภาพรวมพอร์ต',
      navBot: 'กฎบอท & นาฬิกา',
      navStats: 'สถิติ & บัญชี',
      navSettings: 'กระเป๋า & ตั้งค่า',
      cbTitle: 'สวิตช์หยุดฉุกเฉิน (Circuit Breaker) ทำงานแล้ว',
      cbResume: 'รับทราบและเปิดบอทใหม่',
      vaultEyebrow: 'กระเป๋าที่ 1 · ปลอดภัย 100%',
      vaultTitle: 'ตู้เซฟ (Safe Vault)',
      vaultBadge: 'บอทห้ามแตะ',
      vaultHint: 'เงินเก็บหลักและกำไรที่โอนเข้ามาเก็บอัตโนมัติทุกครั้งที่บอททำกำไรครบ +5%',
      btnManageWallet: 'ฝาก / โอนเงิน →',
      botEyebrow: 'กระเป๋าที่ 2 · เงินทำงาน',
      botTitle: 'พอร์ตให้บอทบริหาร (Bot Wallet)',
      freeLabel: 'ว่าง:',
      lockedLabel: 'กันความเสี่ยง:',
      unrealizedLabel: 'ลอยตัว:',
      skimProgressLabel: 'ความคืบหน้าจุดตัดกำไร',
      skimHybrid: 'แบ่ง 50/50',
      skimAll: 'เก็บเซฟ 100%',
      skimCompound: 'ทบต้น 100%',
      ctrlEyebrow: 'ควบคุมอัตโนมัติ & เกราะป้องกัน',
      ctrlTitle: 'สถานะบอทตอนนี้',
      totalNetWorth: 'เงินรวม 2 กระเป๋า',
      ddLabel: 'เกราะหยุดฉุกเฉิน (Drawdown)',
      btnGoBot: 'ดูกฎบอทและจำลองเทรด →',
      chartTitle: 'กราฟทองคำสด (XAU / PAXG)',
      openPosTitle: 'ไม้ที่บอทกำลังดูแลอยู่',
      openPosHint: 'อัปเดตราคาสดทุกวินาที · ย้าย SL เท่าทุนตอนถึง 90% TP อัตโนมัติ',
      noOpenPos: 'ยังไม่มีไม้เปิดอยู่ — บอทกำลังเฝ้ารอสัญญาณ R1/R3 (ไปที่หน้า "กฎบอท & นาฬิกา" เพื่อกดฝึกซ้อมได้ทันที)',
      clockEyebrow: 'รอบการทำงานอัตโนมัติ (เวลาประเทศไทย UTC+7)',
      clockTitle: 'นาฬิกาแผนเทรดประจำวัน',
      r3GuardLabel: 'พัก R3 อัตโนมัติเมื่อภาพใหญ่ D1 เป็นขาลง',
      botLogTitle: 'บันทึกการตัดสินใจของบอท (Deterministic Log)',
      kpiTotalR: 'กำไรสะสม (หน่วย R)',
      kpiAvgR: 'ค่าเฉลี่ยต่อไม้ (R/ไม้)',
      kpiTStat: 'ความชัดทางสถิติ (t-stat)',
      costCompareTitle: 'เปรียบเทียบต้นทุนจริง: MT5 Raw ($0.25/oz) vs Binance Spot (0.10%/ข้าง)',
      costCompareHint: 'คำนวณคู่ขนานทั้ง 2 ต้นทุนทุกไม้ เพื่อให้เห็นชัดว่าค่าธรรมเนียม Spot กินขอบกำไรไปเท่าไหร่',
      verdicts: {
        LOW_SAMPLE: 'ข้อมูลยังน้อย (รอเก็บ ≥ 15 ไม้)',
        STRONG: 'ชัดทางสถิติ (t ≥ 3)',
        PROMISING: 'มีแนวโน้มดี (2 ≤ t < 3)',
        NOISE: 'ยังไม่ชัด / อาจเป็นโชค (t < 2)',
      },
    },
    en: {
      brandSub: 'Personal Deterministic Gold Auto-Bot (Paper Forward-Test)',
      thaiGoldLabel: 'Thai 96.5% Gold',
      themeDark: 'Dark',
      themeLight: 'Light',
      navHome: 'Overview',
      navBot: 'Bot & Clock',
      navStats: 'Stats & Ledger',
      navSettings: 'Wallet & Settings',
      cbTitle: 'Circuit Breaker Activated',
      cbResume: 'Acknowledge & Resume Bot',
      vaultEyebrow: 'WALLET 1 · 100% PROTECTED',
      vaultTitle: 'Safe Vault',
      vaultBadge: 'Bot Locked Out',
      vaultHint: 'Protected savings & auto-skimmed profits locked away every +5% Bot gain.',
      btnManageWallet: 'Deposit / Transfer →',
      botEyebrow: 'WALLET 2 · ACTIVE CAPITAL',
      botTitle: 'Bot Allocation Wallet',
      freeLabel: 'Free:',
      lockedLabel: 'Risk Locked:',
      unrealizedLabel: 'Floating:',
      skimProgressLabel: 'Profit Skim Progress',
      skimHybrid: '50/50 Split',
      skimAll: '100% Vault',
      skimCompound: '100% Compound',
      ctrlEyebrow: 'AUTOMATION & SAFETY',
      ctrlTitle: 'Live Bot Status',
      totalNetWorth: 'Combined Equity',
      ddLabel: 'Circuit Breaker (Drawdown)',
      btnGoBot: 'Open Bot Rules & Simulator →',
      chartTitle: 'Live Gold Chart (XAU / PAXG)',
      openPosTitle: 'Active Managed Positions',
      openPosHint: 'Live tick tracking · R1 auto-moves SL to breakeven at 90% TP',
      noOpenPos: 'No open positions — bot is watching R1/R3 signals (visit "Bot & Clock" to run a practice simulation).',
      clockEyebrow: 'DAILY SCHEDULE (BANGKOK UTC+7)',
      clockTitle: '24h Quant Schedule',
      r3GuardLabel: 'Auto-pause R3 during D1 BEAR macro regime',
      botLogTitle: 'Deterministic Bot Decision Log',
      kpiTotalR: 'Cumulative Return (R)',
      kpiAvgR: 'Expectancy (R/Trade)',
      kpiTStat: 'Statistical Significance (t)',
      costCompareTitle: 'Real Cost Comparison: MT5 Raw ($0.25/oz) vs Binance Spot (0.10%/side)',
      costCompareHint: 'Every trade is scored under both cost models side-by-side to show exact fee drag.',
      verdicts: {
        LOW_SAMPLE: 'Low sample (need ≥ 15 trades)',
        STRONG: 'Statistically strong (t ≥ 3)',
        PROMISING: 'Promising edge (2 ≤ t < 3)',
        NOISE: 'Indistinguishable from luck (t < 2)',
      },
    },
  };

  const $ = (id) => document.getElementById(id);

  function fmtThb(val) {
    const n = Number(val || 0);
    const sign = n < 0 ? '-' : '';
    return `${sign}฿${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function fmtUsd(val, decimals = 2) {
    const n = Number(val || 0);
    const sign = n < 0 ? '-' : '';
    return `${sign}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3800);
  }

  // The API key is kept only in this browser (localStorage) and sent with every API call.
  function getApiKey() {
    try {
      return localStorage.getItem('gq_api_key') || '';
    } catch {
      return '';
    }
  }

  function promptForApiKey() {
    const entered = window.prompt('ใส่ API Key ของ Gold Terminal (ค่า API_KEY ในไฟล์ .env)');
    if (!entered || !entered.trim()) return false;
    try {
      localStorage.setItem('gq_api_key', entered.trim());
    } catch {
      // Storage blocked: key lives only for this page load
      state.apiKeyFallback = entered.trim();
    }
    return true;
  }

  async function api(path, opts = {}, retried = false) {
    const key = getApiKey() || state.apiKeyFallback || '';
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers['X-API-Key'] = key;
    const res = await fetch(path, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });
    if (res.status === 401 && !retried) {
      // Parallel calls fail together: only the first one prompts, the rest retry with the new key
      const current = getApiKey() || state.apiKeyFallback || '';
      if (current !== key || promptForApiKey()) return api(path, opts, true);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    return data;
  }

  function switchPage(pageName) {
    state.page = pageName;
    document.querySelectorAll('.nav-btn').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-page') === pageName);
    });
    document.querySelectorAll('.page-view').forEach((v) => {
      v.classList.toggle('active', v.id === `page-${pageName}`);
    });
    if (pageName === 'home' && state.chart) {
      const container = $('gold-chart');
      setTimeout(() => {
        state.chart.applyOptions({ width: container.clientWidth, height: container.clientHeight });
      }, 20);
    }
    if (pageName === 'stats') {
      setTimeout(() => {
        ensureDualRCharts();
        renderRCurves();
      }, 30);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
    localStorage.setItem('gq_theme', state.theme);
    const dict = I18N[state.lang];
    $('btn-theme').textContent = state.theme === 'dark' ? dict.themeLight : dict.themeDark;
    const dark = state.theme === 'dark';
    const chartTheme = {
      layout: {
        background: { color: dark ? '#1c1e22' : '#ffffff' },
        textColor: dark ? '#a3a6ab' : '#5d6166',
      },
      grid: {
        vertLines: { color: dark ? '#2a2d33' : '#ecebe5' },
        horzLines: { color: dark ? '#2a2d33' : '#ecebe5' },
      },
    };
    if (state.chart) state.chart.applyOptions(chartTheme);
    if (state.rChart) state.rChart.applyOptions(chartTheme);
    if (state.replayChart) state.replayChart.applyOptions(chartTheme);
  }

  function createMiniLineChart(containerId) {
    const el = $(containerId);
    if (!el) return null;
    const dark = state.theme === 'dark';
    const chart = LightweightCharts.createChart(el, {
      width: Math.max(el.clientWidth, 300),
      height: el.clientHeight || 220,
      layout: {
        background: { color: dark ? '#1c1e22' : '#ffffff' },
        textColor: dark ? '#a3a6ab' : '#5d6166',
        fontFamily: 'IBM Plex Mono, monospace',
      },
      grid: {
        vertLines: { color: dark ? '#2a2d33' : '#ecebe5' },
        horzLines: { color: dark ? '#2a2d33' : '#ecebe5' },
      },
      timeScale: { timeVisible: true, secondsVisible: false },
      rightPriceScale: { borderColor: dark ? '#33363c' : '#dddcd5' },
    });
    const botSeries = chart.addLineSeries({ color: '#2d7a57', lineWidth: 2, title: 'Bot (R)' });
    const shadowSeries = chart.addLineSeries({ color: '#8a8e94', lineWidth: 1.5, lineStyle: 2, title: 'Random (R)' });
    const ro = new ResizeObserver(() => {
      if (el.clientWidth > 0) chart.applyOptions({ width: el.clientWidth, height: el.clientHeight });
    });
    ro.observe(el);
    return { chart, botSeries, shadowSeries };
  }

  function ensureDualRCharts() {
    if (!state.rChart) {
      const created = createMiniLineChart('r-curve-chart');
      if (created) {
        state.rChart = created.chart;
        state.rBotSeries = created.botSeries;
        state.rShadowSeries = created.shadowSeries;
      }
    }
  }

  function renderRCurves() {
    if (!state.journal || !state.rBotSeries || !state.rShadowSeries) return;
    const botPts = (state.journal.equityCurve || []).map((p) => ({ time: p.time, value: p.valueR }));
    const shPts = (state.journal.shadowCurve || []).map((p) => ({ time: p.time, value: p.valueR }));
    if (botPts.length) state.rBotSeries.setData(botPts);
    if (shPts.length) state.rShadowSeries.setData(shPts);
    state.rChart?.timeScale().fitContent();
  }

  function applyLang() {
    localStorage.setItem('gq_lang', state.lang);
    const dict = I18N[state.lang];
    $('btn-lang').textContent = state.lang === 'th' ? 'EN' : 'TH';
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (dict[key]) el.textContent = dict[key];
    });
    $('btn-theme').textContent = state.theme === 'dark' ? dict.themeLight : dict.themeDark;
    renderAccount();
    renderBotStatus();
    renderJournal();
  }

  function initChart() {
    const container = $('gold-chart');
    const dark = state.theme === 'dark';
    const chart = LightweightCharts.createChart(container, {
      layout: {
        background: { color: dark ? '#1c1e22' : '#ffffff' },
        textColor: dark ? '#a3a6ab' : '#5d6166',
        fontFamily: 'IBM Plex Mono, monospace',
      },
      grid: {
        vertLines: { color: dark ? '#2a2d33' : '#ecebe5' },
        horzLines: { color: dark ? '#2a2d33' : '#ecebe5' },
      },
      timeScale: { timeVisible: true, secondsVisible: false },
      rightPriceScale: { borderColor: dark ? '#33363c' : '#dddcd5' },
    });

    state.chart = chart;
    state.candleSeries = chart.addCandlestickSeries({
      upColor: '#2d7a57',
      downColor: '#b4442f',
      borderVisible: false,
      wickUpColor: '#2d7a57',
      wickDownColor: '#b4442f',
    });
    state.ema20Series = chart.addLineSeries({ color: '#a8760c', lineWidth: 1.5, priceLineVisible: false });
    state.ema50Series = chart.addLineSeries({ color: '#3a5a8c', lineWidth: 1.5, lineStyle: 2, priceLineVisible: false });

    const ro = new ResizeObserver(() => {
      if (container.clientWidth > 0) {
        chart.applyOptions({ width: container.clientWidth, height: container.clientHeight });
      }
    });
    ro.observe(container);
  }

  function redrawChartPriceLines() {
    if (!state.candleSeries) return;
    for (const pl of state.priceLines) {
      state.candleSeries.removePriceLine(pl);
    }
    state.priceLines = [];

    const r1 = state.botStatus?.r1;
    if (r1?.buyLevel) {
      state.priceLines.push(
        state.candleSeries.createPriceLine({
          price: Number(r1.buyLevel),
          color: '#2d7a57',
          lineWidth: 1,
          lineStyle: 2,
          title: `R1 BUY $${r1.buyLevel}`,
        }),
      );
    }
    if (r1?.sellLevel) {
      state.priceLines.push(
        state.candleSeries.createPriceLine({
          price: Number(r1.sellLevel),
          color: '#b4442f',
          lineWidth: 1,
          lineStyle: 2,
          title: `R1 SELL $${r1.sellLevel}`,
        }),
      );
    }

    for (const pos of state.openPositions || []) {
      state.priceLines.push(
        state.candleSeries.createPriceLine({
          price: Number(pos.entryPrice),
          color: '#3a5a8c',
          lineWidth: 1,
          lineStyle: 0,
          title: `${pos.isSimulated ? 'SIM ' : ''}${pos.rule === 'R1_ROUND50' ? 'R1' : pos.rule === 'R3_MORNING' ? 'R3' : 'M'} ${pos.side}`,
        }),
      );
      if (pos.stopLoss) {
        state.priceLines.push(
          state.candleSeries.createPriceLine({
            price: Number(pos.stopLoss),
            color: '#b4442f',
            lineWidth: 1,
            lineStyle: 1,
            title: pos.breakevenMoved ? 'BE SL' : 'SL',
          }),
        );
      }
      if (pos.takeProfit) {
        state.priceLines.push(
          state.candleSeries.createPriceLine({
            price: Number(pos.takeProfit),
            color: '#2d7a57',
            lineWidth: 1,
            lineStyle: 1,
            title: 'TP 2R',
          }),
        );
      }
    }
  }

  async function loadChart() {
    try {
      const data = await api(`/api/market/chart?interval=${state.interval}&limit=160`);
      if (data.bars?.length) {
        state.candleSeries.setData(data.bars);
        state.lastCandle = { ...data.bars[data.bars.length - 1] };
      }
      if (data.ema20) state.ema20Series.setData(data.ema20);
      if (data.ema50) state.ema50Series.setData(data.ema50);
      redrawChartPriceLines();
    } catch {
      // keep previous bars
    }
  }

  function renderTick(tick) {
    state.latestTick = tick;
    $('live-price').textContent = fmtUsd(tick.price, 2);
    const chg = Number(tick.changePct24h || 0);
    const chgEl = $('live-change');
    chgEl.textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`;
    chgEl.className = `mono ticker-chg ${chg >= 0 ? 'pos' : 'neg'}`;

    if (tick.bestBid && tick.bestAsk) {
      $('live-bidask').textContent = `${Number(tick.bestBid).toFixed(2)} / ${Number(tick.bestAsk).toFixed(2)} ($${tick.spreadUsd || '0.00'})`;
    }
    $('thai-gold-price').textContent = `฿${Number(tick.thaiGold965Baht || 0).toLocaleString('en-US')}`;

    if (state.lastCandle && state.candleSeries) {
      const p = Number(tick.price);
      if (Number.isFinite(p)) {
        state.lastCandle.high = Math.max(state.lastCandle.high, p);
        state.lastCandle.low = Math.min(state.lastCandle.low, p);
        state.lastCandle.close = p;
        state.candleSeries.update(state.lastCandle);
      }
    }
  }

  function renderAccount() {
    const a = state.account;
    if (!a) return;

    $('vault-thb').textContent = fmtThb(a.vaultBalanceThb);
    $('vault-usd').textContent = `~${fmtUsd(a.vaultBalanceUsd)}`;

    $('bot-equity-thb').textContent = fmtThb(a.botEquityThb);
    $('bot-equity-usd').textContent = `~${fmtUsd(a.botEquityUsd)}`;
    $('bot-free-thb').textContent = fmtThb(a.botFreeBalanceThb);
    $('bot-margin-thb').textContent = fmtThb(a.botMarginUsedThb);

    const unr = Number(a.botUnrealizedPnlThb || 0);
    const unrEl = $('bot-unrealized-thb');
    unrEl.textContent = `${unr >= 0 ? '+' : ''}${fmtThb(unr)}`;
    unrEl.className = unr > 0 ? 'pos' : unr < 0 ? 'neg' : '';

    $('one-r-badge').textContent = `1R = ${fmtThb(a.oneRThb)} (${a.riskPerTradePct}%)`;
    $('total-equity-thb').textContent = `${fmtThb(a.totalEquityThb)} (~${fmtUsd(a.totalEquityUsd)})`;

    $('skim-target-label').textContent = `${fmtThb(Number(a.botFreeBalanceThb) + Number(a.botMarginUsedThb))} / ${fmtThb(a.skimTargetThb)} (+${a.skimTriggerPct}%)`;
    $('skim-progress-bar').style.width = `${Math.min(100, Math.max(0, Number(a.skimProgressPct || 0)))}%`;

    document.querySelectorAll('[data-skim]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-skim') === a.skimMode);
    });
    document.querySelectorAll('[data-cost]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-cost') === a.costModel);
    });

    const ddPct = Number(a.currentDrawdownPct || 0);
    const maxDd = Number(a.maxDrawdownPct || 15);
    $('dd-value').textContent = `${ddPct.toFixed(2)}% / ${maxDd.toFixed(1)}%`;
    $('dd-bar').style.width = `${Math.min(100, (ddPct / Math.max(maxDd, 1)) * 100)}%`;

    $('toggle-bot-master').checked = Boolean(a.botEnabled);
    $('toggle-r1').checked = Boolean(a.r1Enabled);
    $('toggle-r3').checked = Boolean(a.r3Enabled);
    $('toggle-r3-macro-guard').checked = Boolean(a.r3MacroGuard);
    $('nav-bot-badge').textContent = a.circuitBreakerTripped ? 'HALT' : a.botEnabled ? 'ON' : 'OFF';

    // Sync settings form inputs ONLY when user isn't actively typing in them
    if (document.activeElement !== $('inp-risk-pct')) $('inp-risk-pct').value = a.riskPerTradePct;
    if (document.activeElement !== $('inp-skim-pct')) $('inp-skim-pct').value = a.skimTriggerPct;
    if (document.activeElement !== $('inp-max-dd')) $('inp-max-dd').value = a.maxDrawdownPct;
    if (a.notifyChannel && !state.notifyChannelDirty) {
      setNotifyChannelUI(a.notifyChannel);
    }
    // Bridge URL is server configuration (LINE_BRIDGE_URL) — shown read-only, never editable here
    if (a.lineBridgeUrl) $('inp-bridge-url').value = a.lineBridgeUrl;
    // The saved webhook URL is a credential: the API returns only scheme + host
    if (a.hasNotifyWebhookUrl && a.notifyWebhookUrlMasked && $('inp-webhook')) {
      $('inp-webhook').placeholder = `บันทึกไว้แล้ว (${a.notifyWebhookUrlMasked}) — เว้นว่างเพื่อใช้ค่าเดิม`;
    }
    if (a.lineUserId) {
      if (document.activeElement !== $('inp-line-uid-bridge')) $('inp-line-uid-bridge').value = a.lineUserId;
      if (document.activeElement !== $('inp-line-uid-direct')) $('inp-line-uid-direct').value = a.lineUserId;
    }
    if (a.hasLineToken && $('inp-line-token')) {
      $('inp-line-token').placeholder = 'บันทึก Token ไว้แล้ว (เว้นว่างเพื่อใช้ค่าเดิม)';
    }
    if (a.hasNotifyApiKey && $('inp-notify-key')) {
      $('inp-notify-key').placeholder = 'บันทึก Key ไว้แล้ว (เว้นว่างเพื่อใช้ค่าเดิม)';
    }
    if ($('chk-notify-open')) $('chk-notify-open').checked = Boolean(a.notifyOnOpen);
    if ($('chk-notify-be')) $('chk-notify-be').checked = Boolean(a.notifyOnBreakeven);
    if ($('chk-notify-close')) $('chk-notify-close').checked = Boolean(a.notifyOnClose);
    if ($('chk-notify-cb')) $('chk-notify-cb').checked = Boolean(a.notifyOnCircuitBreaker);
    if ($('chk-notify-daily')) $('chk-notify-daily').checked = Boolean(a.notifyDailySummary);

    const cbBanner = $('cb-banner');
    cbBanner.hidden = !a.circuitBreakerTripped;
    if (a.circuitBreakerTripped) {
      $('cb-reason').textContent = a.circuitBreakerReason || '';
    }

    renderOpenPositions();
  }

  function renderOpenPositions() {
    const list = $('open-positions-list');
    const items = state.openPositions || [];
    $('open-pos-count').textContent = `${items.length} ${state.lang === 'th' ? 'ไม้' : 'open'}`;
    $('nav-open-badge').textContent = String(items.length);

    if (items.length === 0) {
      list.innerHTML = `<div class="empty-state">${I18N[state.lang].noOpenPos}</div>`;
      redrawChartPriceLines();
      return;
    }

    list.innerHTML = items
      .map((p) => {
        const pnlThb = Number(p.unrealizedPnlThb || 0);
        const rNum = Number(p.unrealizedR || 0);
        const cls = pnlThb >= 0 ? 'pos' : 'neg';
        const ruleLabel = p.rule === 'R1_ROUND50' ? 'R1' : p.rule === 'R3_MORNING' ? 'R3' : 'Manual';
        const modeTag = p.isSimulated
          ? '<span class="pill pill-blue">SIM</span>'
          : '<span class="pill pill-gold">LIVE</span>';
        const beTag = p.breakevenMoved ? '<span class="pill pill-good">BE 90%</span>' : '';
        const exitTime = p.timeExitAt
          ? new Date(p.timeExitAt).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })
          : '—';

        return `
        <div class="pos-item">
          <div class="pos-top">
            <div class="pos-title">
              ${modeTag}
              <span class="pill ${p.side === 'LONG' ? 'pill-good' : 'pill-bad'}">${p.side}</span>
              <span>${ruleLabel}</span>
              ${beTag}
            </div>
            <div class="pos-pnl mono ${cls}">${rNum >= 0 ? '+' : ''}${rNum.toFixed(2)}R (${pnlThb >= 0 ? '+' : ''}${fmtThb(pnlThb)})</div>
          </div>
          <div class="pos-meta mono">
            <div>เข้า<b>${fmtUsd(p.entryPrice)}</b></div>
            <div>SL<b>${p.stopLoss ? fmtUsd(p.stopLoss) : '—'}</b></div>
            <div>TP (2R)<b>${p.takeProfit ? fmtUsd(p.takeProfit) : '—'}</b></div>
          </div>
          <div class="progress-head mono">
            <span>1R = ${fmtThb(p.initialRiskThb)} · ปิดตามเวลา ${exitTime}</span>
            <span>ถึง TP: ${p.progressToTpPct}%</span>
          </div>
          <div class="pos-actions">
            <button class="btn btn-outline btn-xs" data-act="close" data-id="${p.id}" type="button">ปิดไม้ทันที</button>
            ${p.isSimulated ? `
            <button class="btn btn-good btn-xs" data-act="sim-tp" data-id="${p.id}" type="button">จำลองชน TP (+2R)</button>
            <button class="btn btn-ghost btn-xs" data-act="sim-be" data-id="${p.id}" type="button">จำลอง BE 90%</button>
            <button class="btn btn-danger-outline btn-xs" data-act="sim-sl" data-id="${p.id}" type="button">จำลองชน SL (-1R)</button>` : ''}
          </div>
        </div>`;
      })
      .join('');

    redrawChartPriceLines();
  }

  function renderBotStatus() {
    const bs = state.botStatus;
    if (!bs) return;
    const isTh = state.lang === 'th';

    $('clock-bkk').textContent = `${bs.clock.bkkTime} ${isTh ? 'น.' : 'BKK'}`;
    $('clock-utc').textContent = `(${bs.clock.utcTime} UTC)`;
    $('tl-now-pin').style.left = `${bs.clock.dayProgressPct}%`;

    $('redis-mode-pill').textContent = bs.persistenceMode === 'redis' ? 'Redis State ✓' : 'Memory State';
    if (bs.spreadGuard) {
      $('spread-pill').textContent = `Spread: $${bs.spreadGuard.liveSpreadUsd}`;
    }

    const r1 = bs.r1;
    $('r1-reason').textContent = isTh ? r1.reasonTh : r1.reasonEn;
    $('r1-p0').textContent = r1.anchorPrice ? `${fmtUsd(r1.anchorPrice)}${r1.isPreview ? ' (พรีวิว)' : ''}` : '--';
    $('r1-atr').textContent = r1.atrWilder ? fmtUsd(r1.atrWilder) : '--';
    $('r1-buy').textContent = r1.buyLevel
      ? `${fmtUsd(r1.buyLevel, 0)} (${r1.distToBuyUsd !== null ? (r1.distToBuyUsd > 0 ? `+${r1.distToBuyUsd}` : r1.distToBuyUsd) : '--'})`
      : '--';
    $('r1-sell').textContent = r1.sellLevel
      ? `${fmtUsd(r1.sellLevel, 0)} (${r1.distToSellUsd !== null ? (r1.distToSellUsd > 0 ? `-${r1.distToSellUsd}` : `+${Math.abs(r1.distToSellUsd)}`) : '--'})`
      : '--';
    $('r1-sltp').textContent = r1.slDistance ? `$${r1.slDistance} / $${r1.tpDistance}` : '--';
    $('r1-open').textContent = `${r1.openCount} / ${r1.maxConcurrent}`;

    const homeR1 = $('home-r1-pill');
    homeR1.textContent = r1.buyLevel
      ? `R1: B $${r1.buyLevel} / S $${r1.sellLevel}`
      : `R1: ${r1.state}`;
    homeR1.className = `pill mono ${r1.state === 'WATCHING' ? 'pill-good' : 'pill-warn'}`;

    const r3 = bs.r3;
    $('r3-reason').textContent = isTh ? r3.reasonTh : r3.reasonEn;
    $('r3-open').textContent = r3.dayOpen ? fmtUsd(r3.dayOpen) : '--';
    const mv = r3.moveInAtr;
    const mvEl = $('r3-move');
    if (mv !== null && mv !== undefined) {
      mvEl.textContent = `${mv >= 0 ? '+' : ''}${mv} ATR`;
      mvEl.className = mv > 1 ? 'pos' : mv < -1 ? 'neg' : '';
    } else {
      mvEl.textContent = '--';
    }
    $('r3-sltp').textContent = r3.slDistance ? `$${r3.slDistance} / $${r3.tpDistance}` : '--';

    const m = bs.macro;
    const regimeText = {
      BULL: isTh ? 'ขาขึ้น (BULL)' : 'BULL',
      MIXED: isTh ? 'แกว่งตัว (MIXED)' : 'MIXED',
      BEAR: isTh ? 'ขาลง (BEAR)' : 'BEAR',
      INSUFFICIENT_DATA: 'Loading...',
    }[m.regime] || m.regime;
    const regimeClass = m.regime === 'BULL' ? 'pill-good' : m.regime === 'BEAR' ? 'pill-bad' : 'pill-warn';
    $('macro-badge').textContent = regimeText;
    $('macro-badge').className = `pill mono ${regimeClass}`;
    $('home-macro-pill').textContent = `D1: ${regimeText}`;
    $('home-macro-pill').className = `pill mono ${regimeClass}`;

    $('macro-close').textContent = m.lastClosedClose ? fmtUsd(m.lastClosedClose) : '--';
    $('macro-40d').textContent = m.close40dAgo ? `${fmtUsd(m.close40dAgo)} (${m.above40d ? 'เหนือ ✓' : 'ต่ำกว่า ✗'})` : '--';
    $('macro-sma200').textContent = m.sma200 ? `${fmtUsd(m.sma200)} (${m.aboveSma200 ? 'เหนือ ✓' : 'ต่ำกว่า ✗'})` : '--';

    const logUl = $('bot-log-list');
    if (bs.recentLogs?.length) {
      logUl.innerHTML = bs.recentLogs
        .slice(0, 15)
        .map((l) => {
          const t = new Date(l.at).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
          return `<li>
            <div class="log-meta"><span>${l.rule} · ${l.level}</span><span>${t}</span></div>
            <span>${isTh ? l.messageTh : l.messageEn}</span>
          </li>`;
        })
        .join('');
    }
    redrawChartPriceLines();
  }

  function renderJournal() {
    const j = state.journal;
    if (!j) return;
    const s = j.stats;
    const q = s.quant;
    const dict = I18N[state.lang];
    const counts = j.counts || { all: s.totalTrades, live: s.totalTrades, sim: 0 };

    $('nav-trades-badge').textContent = String(counts.all);
    $('btn-mode-live').textContent = `บอทจริงเท่านั้น (${counts.live})`;
    $('btn-mode-all').textContent = `ทั้งหมด (${counts.all})`;
    $('btn-mode-sim').textContent = `ไม้ฝึกซ้อม SIM (${counts.sim})`;

    document.querySelectorAll('[data-jmode]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-jmode') === state.journalMode);
    });

    const totR = Number(q.totalR);
    const totEl = $('stat-total-r');
    totEl.textContent = `${totR >= 0 ? '+' : ''}${q.totalR}R`;
    totEl.className = `kpi-val mono ${totR >= 0 ? 'pos' : 'neg'}`;

    const netThb = Number(s.netPnlThb);
    $('stat-net-thb').textContent = `${netThb >= 0 ? '+' : ''}${fmtThb(netThb)} (${s.netPnlPct}%)`;

    $('stat-avg-r').textContent = `${Number(q.avgR) >= 0 ? '+' : ''}${q.avgR}R`;
    $('stat-trades-count').textContent = `${s.totalTrades} ${state.lang === 'th' ? 'ไม้' : 'trades'}`;

    $('stat-tstat').textContent = q.tStat;
    $('stat-tstat-verdict').textContent = dict.verdicts[q.verdictKey] || '';
    $('stat-max-dd').textContent = `${s.maxDrawdownPct}%`;
    $('stat-pf').textContent = `Profit Factor: ${s.profitFactor}`;
    $('stat-winrate').textContent = `${s.winRate}%`;
    $('stat-wl').textContent = state.lang === 'th' ? `ชนะ ${s.wins} / แพ้ ${s.losses}` : `W ${s.wins} / L ${s.losses}`;

    const cc = s.costComparison;
    $('cmp-mt5-r').textContent = `${Number(cc.mt5TotalR) >= 0 ? '+' : ''}${cc.mt5TotalR}R`;
    $('cmp-spot-r').textContent = `${Number(cc.spotTotalR) >= 0 ? '+' : ''}${cc.spotTotalR}R`;
    $('cmp-delta-r').textContent = `${Number(cc.deltaR) >= 0 ? '+' : ''}${cc.deltaR}R`;

    const sh = s.shadowBaseline || { totalR: '0.00', edgeOverRandomR: '0.00' };
    $('sh-bot-r').textContent = `${Number(q.totalR) >= 0 ? '+' : ''}${q.totalR}R`;
    $('sh-rand-r').textContent = `${Number(sh.totalR) >= 0 ? '+' : ''}${sh.totalR}R`;
    const edgeNum = Number(sh.edgeOverRandomR || 0);
    const edgeEl = $('sh-edge-r');
    edgeEl.textContent = `${edgeNum >= 0 ? '+' : ''}${sh.edgeOverRandomR}R`;
    edgeEl.className = edgeNum >= 0 ? 'pos' : 'neg';
    if (state.page === 'stats') {
      ensureDualRCharts();
      renderRCurves();
    }

    const ruleNames = { R1_ROUND50: 'R1 ทะลุ $50', R3_MORNING: 'R3 แรงส่งเช้า', MANUAL: 'กดเอง (Manual)' };
    $('by-rule-body').innerHTML = j.byRule
      .map((r) => `
        <tr>
          <td>${ruleNames[r.rule] || r.rule}</td>
          <td class="mono">${r.trades}</td>
          <td class="mono">${r.winRate}%</td>
          <td class="mono ${Number(r.totalR) >= 0 ? 'pos' : 'neg'}">${Number(r.totalR) >= 0 ? '+' : ''}${r.totalR}R</td>
          <td class="mono">${r.avgR}R</td>
          <td class="mono">${r.tStat}</td>
          <td class="mono ${Number(r.pnlThb) >= 0 ? 'pos' : 'neg'}">${fmtThb(r.pnlThb)}</td>
        </tr>`)
      .join('');

    $('by-session-body').innerHTML = j.bySession
      .map((r) => `
        <tr>
          <td>${r.session}</td>
          <td class="mono">${r.trades}</td>
          <td class="mono">${r.winRate}%</td>
          <td class="mono ${Number(r.totalR) >= 0 ? 'pos' : 'neg'}">${Number(r.totalR) >= 0 ? '+' : ''}${r.totalR}R</td>
          <td class="mono ${Number(r.pnlThb) >= 0 ? 'pos' : 'neg'}">${fmtThb(r.pnlThb)}</td>
        </tr>`)
      .join('');

    $('trades-body').innerHTML = j.trades.length
      ? j.trades
          .map((t) => {
            const dt = new Date(t.closedAt || t.openedAt).toLocaleString('th-TH', {
              month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
            });
            const rVal = Number(t.rMultiple || 0);
            const pnl = Number(t.realizedPnlThb || 0);
            const modeTag = t.isSimulated
              ? '<span class="pill pill-blue">SIM</span>'
              : '<span class="pill pill-gold">LIVE</span>';
            return `<tr>
              <td class="mono">${dt}</td>
              <td>${modeTag}</td>
              <td>${ruleNames[t.rule] || t.rule}</td>
              <td><span class="pill ${t.side === 'LONG' ? 'pill-good' : 'pill-bad'}">${t.side}</span></td>
              <td class="mono">${fmtUsd(t.entryPrice)} → ${fmtUsd(t.exitPrice)}</td>
              <td class="mono">${t.closeReason || '—'}</td>
              <td class="mono ${rVal >= 0 ? 'pos' : 'neg'}">${rVal >= 0 ? '+' : ''}${rVal.toFixed(2)}R</td>
              <td class="mono ${pnl >= 0 ? 'pos' : 'neg'}">${pnl >= 0 ? '+' : ''}${fmtThb(pnl)}</td>
              <td class="mono muted">${fmtThb(t.costThb)}</td>
              <td>${t.setupTag || '—'}</td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="10" class="muted" style="text-align:center;padding:18px;">ยังไม่มีประวัติไม้ในโหมดนี้</td></tr>`;

    const walletBadges = {
      VAULT: '<span class="pill pill-good">VAULT ตู้เซฟ</span>',
      BOT_FREE: '<span class="pill pill-gold">BOT_FREE</span>',
      BOT_MARGIN: '<span class="pill pill-warn">BOT_MARGIN</span>',
      MARKET_PNL: '<span class="pill pill-blue">MARKET_PNL</span>',
      FEES: '<span class="pill pill-bad">FEES</span>',
      EXTERNAL: '<span class="pill">EXTERNAL</span>',
    };
    $('ledger-body').innerHTML = j.ledger.length
      ? j.ledger
          .map((l) => {
            const dt = new Date(l.createdAt).toLocaleString('th-TH', {
              month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
            });
            const amt = Number(l.amountThb || 0);
            const walletTag = walletBadges[l.wallet] || `<span class="pill">${l.wallet}</span>`;
            const balText =
              l.balanceAfter !== null && l.balanceAfter !== undefined
                ? fmtThb(l.balanceAfter)
                : '—';
            return `<tr>
              <td class="mono">${dt}</td>
              <td>${walletTag}</td>
              <td class="mono">${l.type}</td>
              <td class="mono ${amt >= 0 ? 'pos' : 'neg'}">${amt >= 0 ? '+' : ''}${fmtThb(amt)}</td>
              <td class="mono">${balText}</td>
              <td>${l.memo || '—'}</td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="6" class="muted" style="text-align:center;">ไม่มีรายการ</td></tr>`;
  }

  async function refreshAll() {
    const [accRes, botRes, jrRes] = await Promise.all([
      api('/api/trading/account'),
      api('/api/trading/bot/status'),
      api(`/api/trading/journal?mode=${state.journalMode}`),
    ]);
    state.account = accRes.account;
    state.openPositions = accRes.openPositions;
    state.botStatus = botRes;
    state.journal = jrRes;
    renderAccount();
    renderBotStatus();
    renderJournal();
  }

  function setNotifyChannelUI(ch) {
    state.notifyChannel = ch;
    document.querySelectorAll('[data-nch]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-nch') === ch);
    });
    if ($('notify-fields-bridge')) $('notify-fields-bridge').hidden = ch !== 'LINE_BRIDGE';
    if ($('notify-fields-direct')) $('notify-fields-direct').hidden = ch !== 'LINE_DIRECT';
    if ($('notify-fields-webhook')) $('notify-fields-webhook').hidden = ch !== 'WEBHOOK';
    if ($('btn-test-webhook')) {
      $('btn-test-webhook').textContent =
        ch === 'WEBHOOK' ? 'ทดสอบส่ง Webhook ทันที' : 'ทดสอบส่งเข้า LINE ทันที';
    }
  }

  function collectNotifyPayload() {
    const ch = state.notifyChannel || 'LINE_BRIDGE';
    const payload = { notifyChannel: ch };
    if (ch === 'LINE_BRIDGE') {
      const uid = $('inp-line-uid-bridge').value.trim();
      const key = $('inp-notify-key').value.trim();
      if (uid) payload.lineUserId = uid;
      if (key) payload.notifyApiKey = key;
    } else if (ch === 'LINE_DIRECT') {
      const tok = $('inp-line-token').value.trim();
      const uid = $('inp-line-uid-direct').value.trim();
      if (tok) payload.lineChannelToken = tok;
      if (uid) payload.lineUserId = uid;
    } else {
      const url = $('inp-webhook').value.trim();
      if (url) payload.notifyWebhookUrl = url;
    }
    return payload;
  }

  function bindEvents() {
    // 4-Page Navigation
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchPage(btn.getAttribute('data-page')));
    });
    document.querySelectorAll('[data-goto]').forEach((btn) => {
      btn.addEventListener('click', () => switchPage(btn.getAttribute('data-goto')));
    });

    $('btn-lang').addEventListener('click', () => {
      state.lang = state.lang === 'th' ? 'en' : 'th';
      applyLang();
    });
    $('btn-theme').addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      applyTheme();
    });

    const patchConfig = async (payload, okMsg) => {
      try {
        const res = await api('/api/trading/bot/config', { method: 'PATCH', body: JSON.stringify(payload) });
        state.account = res.account;
        state.openPositions = res.openPositions;
        renderAccount();
        state.botStatus = await api('/api/trading/bot/status');
        renderBotStatus();
        if (okMsg) showToast(okMsg);
      } catch (err) {
        showToast(`ผิดพลาด: ${err.message}`);
      }
    };

    $('toggle-bot-master').addEventListener('change', (e) =>
      patchConfig({ botEnabled: e.target.checked }, e.target.checked ? 'เปิดบอทอัตโนมัติแล้ว' : 'หยุดบอทชั่วคราวแล้ว'),
    );
    $('btn-resume-bot').addEventListener('click', () =>
      patchConfig({ botEnabled: true }, 'รีเซ็ต Circuit Breaker และเปิดบอทใหม่แล้ว'),
    );
    $('toggle-r1').addEventListener('change', (e) =>
      patchConfig({ r1Enabled: e.target.checked }, `กฎ R1: ${e.target.checked ? 'เปิด' : 'ปิด'}`),
    );
    $('toggle-r3').addEventListener('change', (e) =>
      patchConfig({ r3Enabled: e.target.checked }, `กฎ R3: ${e.target.checked ? 'เปิด' : 'ปิด'}`),
    );
    $('toggle-r3-macro-guard').addEventListener('change', (e) =>
      patchConfig({ r3MacroGuard: e.target.checked }, 'อัปเดตตัวกรองภาพใหญ่ D1 แล้ว'),
    );

    document.querySelectorAll('[data-skim]').forEach((btn) => {
      btn.addEventListener('click', () =>
        patchConfig({ skimMode: btn.getAttribute('data-skim') }, `เปลี่ยนโหมดตัดกำไรเป็น ${btn.textContent} แล้ว`),
      );
    });
    document.querySelectorAll('[data-cost]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await patchConfig({ costModel: btn.getAttribute('data-cost') }, `เปลี่ยนโมเดลต้นทุนเป็น ${btn.textContent}`);
        state.journal = await api(`/api/trading/journal?mode=${state.journalMode}`);
        renderJournal();
      });
    });

    // Journal Live / All / Sim Filter
    document.querySelectorAll('[data-jmode]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.journalMode = btn.getAttribute('data-jmode');
        state.journal = await api(`/api/trading/journal?mode=${state.journalMode}`);
        renderJournal();
      });
    });

    $('btn-clear-sim').addEventListener('click', async () => {
      if (!confirm('ลบประวัติไม้ฝึกซ้อม (SIM) ที่ปิดแล้วออกจากตารางสถิติใช่ไหม? (ยอดเงินในกระเป๋าไม่ถูกเปลี่ยน)')) return;
      try {
        const res = await api('/api/trading/positions/clear-simulated', { method: 'POST' });
        showToast(`ล้างประวัติไม้ฝึกซ้อมออกแล้ว ${res.deletedCount} ไม้`);
        await refreshAll();
      } catch (err) {
        showToast(`ผิดพลาด: ${err.message}`);
      }
    });

    // Simulate signals
    const simSignal = async (rule, side) => {
      try {
        await api('/api/trading/bot/simulate-signal', {
          method: 'POST',
          body: JSON.stringify(side ? { rule, side } : { rule }),
        });
        showToast(`เปิดไม้ฝึกซ้อม ${rule} แล้ว — กลับไปดูที่หน้า "ภาพรวมพอร์ต"`);
        await refreshAll();
        switchPage('home');
      } catch (err) {
        showToast(`ไม่สามารถจำลองได้: ${err.message}`);
      }
    };
    $('btn-sim-r1-long').addEventListener('click', () => simSignal('R1_ROUND50', 'LONG'));
    $('btn-sim-r1-short').addEventListener('click', () => simSignal('R1_ROUND50', 'SHORT'));
    $('btn-sim-r3').addEventListener('click', () => simSignal('R3_MORNING'));

    // Open position actions
    $('open-positions-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const id = btn.getAttribute('data-id');
      const act = btn.getAttribute('data-act');
      try {
        if (act === 'close') {
          await api(`/api/trading/positions/${id}/close`, { method: 'POST' });
          showToast('ปิดไม้เรียบร้อยแล้ว');
        } else {
          const map = { 'sim-tp': 'TAKE_PROFIT', 'sim-sl': 'STOP_LOSS', 'sim-be': 'BREAKEVEN_90' };
          await api(`/api/trading/positions/${id}/simulate-outcome`, {
            method: 'POST',
            body: JSON.stringify({ outcome: map[act] }),
          });
          showToast(act === 'sim-be' ? 'ย้าย Stop Loss มาเท่าทุน (BE 90%) แล้ว' : 'จำลองปิดไม้ฝึกซ้อมแล้ว — ดูผลที่หน้าสถิติ (โหมด SIM · ไม่กระทบเงินในตู้เซฟ/พอร์ตบอท)');
        }
        await refreshAll();
      } catch (err) {
        showToast(`ผิดพลาด: ${err.message}`);
      }
    });

    // Timeframes
    $('tf-group').addEventListener('click', (e) => {
      const btn = e.target.closest('.tf-btn');
      if (!btn) return;
      document.querySelectorAll('.tf-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.interval = btn.getAttribute('data-tf');
      void loadChart();
    });

    // Sub-tabs on Stats page
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        $(`panel-${btn.getAttribute('data-tab')}`).classList.add('active');
      });
    });

    // Settings Page Forms
    $('form-deposit').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/trading/wallet/deposit', {
          method: 'POST',
          body: JSON.stringify({
            amountThb: String($('inp-deposit').value),
            splitHalfToBot: $('inp-deposit-split').checked,
          }),
        });
        showToast('ฝากเงินจำลองเรียบร้อยแล้ว');
        await refreshAll();
      } catch (err) {
        showToast(`ผิดพลาด: ${err.message}`);
      }
    });

    $('form-transfer').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/trading/wallet/transfer', {
          method: 'POST',
          body: JSON.stringify({
            direction: $('inp-transfer-dir').value,
            amountThb: String($('inp-transfer-amt').value),
          }),
        });
        showToast('โอนเงินระหว่างกระเป๋าเรียบร้อยแล้ว');
        await refreshAll();
      } catch (err) {
        showToast(`ผิดพลาด: ${err.message}`);
      }
    });

    $('form-risk').addEventListener('submit', async (e) => {
      e.preventDefault();
      await patchConfig(
        {
          riskPerTradePct: Number($('inp-risk-pct').value),
          skimTriggerPct: Number($('inp-skim-pct').value),
          maxDrawdownPct: Number($('inp-max-dd').value),
        },
        'บันทึกการตั้งค่าความเสี่ยงเรียบร้อยแล้ว',
      );
    });

    document.querySelectorAll('[data-nch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.notifyChannelDirty = true;
        setNotifyChannelUI(btn.getAttribute('data-nch'));
      });
    });

    $('form-webhook').addEventListener('submit', async (e) => {
      e.preventDefault();
      state.notifyChannelDirty = false;
      const payload = {
        ...collectNotifyPayload(),
        notifyOnOpen: $('chk-notify-open').checked,
        notifyOnBreakeven: $('chk-notify-be').checked,
        notifyOnClose: $('chk-notify-close').checked,
        notifyOnCircuitBreaker: $('chk-notify-cb').checked,
        notifyDailySummary: $('chk-notify-daily').checked,
      };
      await patchConfig(payload, 'บันทึกการตั้งค่าแจ้งเตือน LINE / Webhook เรียบร้อยแล้ว');
    });

    $('btn-test-webhook').addEventListener('click', async () => {
      state.notifyChannelDirty = false;
      try {
        await api('/api/trading/settings/test-webhook', {
          method: 'POST',
          body: JSON.stringify(collectNotifyPayload()),
        });
        showToast('ส่งการ์ดทดสอบเข้า LINE / Webhook สำเร็จแล้ว!');
        await refreshAll();
      } catch (err) {
        showToast(`ส่งแจ้งเตือนไม่สำเร็จ: ${err.message}`);
      }
    });

    $('btn-test-daily').addEventListener('click', async () => {
      try {
        await api('/api/trading/settings/send-daily-summary', { method: 'POST' });
        showToast('ส่งสรุปพอร์ตประจำวันทดสอบเข้า Webhook เรียบร้อยแล้ว!');
      } catch (err) {
        showToast(`ส่งสรุปรายวันไม่สำเร็จ: ${err.message}`);
      }
    });

    $('btn-run-replay').addEventListener('click', async () => {
      const btn = $('btn-run-replay');
      const days = Number($('inp-replay-days').value || 60);
      btn.disabled = true;
      btn.textContent = 'กำลังดึงแท่ง H1 และคำนวณ...';
      try {
        const rp = await api(`/api/trading/replay?days=${days}`, { method: 'POST' });
        $('replay-empty').hidden = true;
        $('replay-results').hidden = false;

        $('rp-vault').textContent = `${fmtThb(rp.startVaultThb)} → ${fmtThb(rp.endVaultThb)}`;
        $('rp-skimmed').textContent = `ตัดกำไรเข้าเซฟ ${rp.skimEventsCount} ครั้ง (+${fmtThb(rp.totalSkimmedToVaultThb)})`;
        $('rp-bot').textContent = `${fmtThb(rp.startBotThb)} → ${fmtThb(rp.endBotThb)}`;
        $('rp-total').textContent = `รวม 2 กระเป๋าจบที่ ${fmtThb(rp.endTotalThb)}`;
        const mc = rp.shadowMonteCarlo;
        const mcSamples = mc ? Number(mc.samples).toLocaleString('en-US') : '';
        const shadowRef = mc ? `${mc.medianTotalR}R (มัธยฐานสุ่ม ${mcSamples} รอบ)` : `${rp.shadowQuant.totalR}R`;
        $('rp-r').textContent = `${Number(rp.botQuant.totalR) >= 0 ? '+' : ''}${rp.botQuant.totalR}R vs ${shadowRef}`;
        $('rp-tstat').textContent = mc
          ? `t=${rp.botQuant.tStat} · เหนือสุ่ม ${Number(rp.edgeOverRandomR) >= 0 ? '+' : ''}${rp.edgeOverRandomR}R · p=${mc.pValue} (ทิศสุ่ม ${mcSamples} รอบ · ทดสอบแค่การเลือกทิศ)`
          : `t=${rp.botQuant.tStat} · เหนือสุ่ม ${Number(rp.edgeOverRandomR) >= 0 ? '+' : ''}${rp.edgeOverRandomR}R`;
        if (mc && mc.nullHypothesis) $('rp-tstat').title = mc.nullHypothesis;
        $('rp-cost').textContent = `${rp.mt5TotalR}R vs ${rp.spotTotalR}R`;
        $('rp-cost-delta').textContent = `Spot กินขอบต่าง ${rp.costDeltaR}R`;
        $('rp-dd').textContent = `${rp.maxDrawdownPct}%${rp.circuitBreakerTripped ? ' (CB ลั่น!)' : ''}`;
        const ambiguous = Number(rp.intrabarAmbiguousEntries || 0);
        $('rp-trades').textContent =
          `${rp.totalTrades} ไม้ (${rp.daysAnalyzed} วัน · Win ${rp.winRate}%)` +
          (ambiguous > 0 ? ` · ${ambiguous} ไม้ผลขึ้นกับลำดับราคาในแท่ง H1` : '');
        if (rp.fillModel) $('rp-trades').title = rp.fillModel;

        if (!state.replayChart) {
          const created = createMiniLineChart('replay-chart');
          if (created) {
            state.replayChart = created.chart;
            state.replayBotSeries = created.botSeries;
            state.replayShadowSeries = created.shadowSeries;
          }
        }
        if (state.replayBotSeries && state.replayShadowSeries) {
          state.replayBotSeries.setData(rp.rCurve.bot || []);
          state.replayShadowSeries.setData(rp.rCurve.shadow || []);
          state.replayChart.timeScale().fitContent();
        }

        const ruleNames = { R1_ROUND50: 'R1 ทะลุ $50', R3_MORNING: 'R3 แรงส่งเช้า' };
        $('replay-trades-body').innerHTML = rp.recentTrades.length
          ? rp.recentTrades
              .map((t) => {
                const dt = new Date(t.openedAt).toLocaleString('th-TH', {
                  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
                });
                return `<tr>
                  <td class="mono">${dt}</td>
                  <td>${ruleNames[t.rule] || t.rule}</td>
                  <td><span class="pill ${t.side === 'LONG' ? 'pill-good' : 'pill-bad'}">${t.side}</span></td>
                  <td class="mono">${fmtUsd(t.entryPrice)} → ${fmtUsd(t.exitPrice)}</td>
                  <td class="mono">${t.closeReason}</td>
                  <td class="mono ${t.rMultiple >= 0 ? 'pos' : 'neg'}">${t.rMultiple >= 0 ? '+' : ''}${t.rMultiple.toFixed(2)}R</td>
                  <td class="mono ${t.pnlThb >= 0 ? 'pos' : 'neg'}">${t.pnlThb >= 0 ? '+' : ''}${fmtThb(t.pnlThb)}</td>
                </tr>`;
              })
              .join('')
          : `<tr><td colspan="7" class="muted" style="text-align:center;">ไม่มีไม้ในช่วง ${days} วันที่ผ่านมา</td></tr>`;

        showToast(`จำลองย้อนหลัง ${rp.daysAnalyzed} วันเสร็จสิ้น (${rp.totalTrades} ไม้)`);
      } catch (err) {
        showToast(`จำลองย้อนหลังไม่สำเร็จ: ${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = 'รันจำลองย้อนหลังทันที';
      }
    });

    $('form-reset').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!confirm('ยืนยันล้างประวัติทั้งหมดและรีเซ็ตยอดเงิน 2 กระเป๋าใหม่ใช่ไหม?')) return;
      try {
        await api('/api/trading/account/reset', {
          method: 'POST',
          body: JSON.stringify({
            vaultThb: String($('inp-reset-vault').value),
            botThb: String($('inp-reset-bot').value),
            skimMode: state.account?.skimMode || 'HYBRID_50_50',
          }),
        });
        showToast('รีเซ็ตพอร์ตจำลองเรียบร้อยแล้ว');
        await refreshAll();
        switchPage('home');
      } catch (err) {
        showToast(`ผิดพลาด: ${err.message}`);
      }
    });
  }

  function connectSocket() {
    let sentKey = getApiKey() || state.apiKeyFallback || '';
    const socket = io({ auth: { apiKey: sentKey } });
    socket.on('auth:error', () => {
      // If a parallel REST 401 already prompted and saved a new key, reuse it without prompting twice
      const current = getApiKey() || state.apiKeyFallback || '';
      if (current !== sentKey || promptForApiKey()) {
        sentKey = getApiKey() || state.apiKeyFallback || '';
        socket.auth = { apiKey: sentKey };
        socket.connect();
      }
    });
    socket.on('connect', () => {
      const el = $('ws-status');
      el.textContent = 'LIVE · สด';
      el.classList.add('live');
    });
    socket.on('disconnect', () => {
      const el = $('ws-status');
      el.textContent = 'กำลังเชื่อมต่อใหม่...';
      el.classList.remove('live');
    });
    socket.on('gold:tick', (tick) => renderTick(tick));
    socket.on('position:closed', (payload) => {
      const skimMsg = Number(payload.skimmedToVaultThb) > 0 ? ` · โอนเข้าตู้เซฟ +฿${payload.skimmedToVaultThb}` : '';
      showToast(`ปิดไม้ ${payload.rule} (${payload.closeReason}) ${Number(payload.rMultiple) >= 0 ? '+' : ''}${payload.rMultiple}R${skimMsg}`);
      void refreshAll();
    });
    socket.on('bot:activity', () => void refreshAll());
  }

  async function boot() {
    applyTheme();
    initChart();
    bindEvents();
    applyLang();
    connectSocket();
    await Promise.all([loadChart(), refreshAll()]);
    setInterval(() => void refreshAll(), 15_000);
  }

  void boot();
})();

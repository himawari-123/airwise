/* ==========================================================================
 * 风信 AirWise · app.js —— 应用层（路由 / 渲染 / 交互 / 建议引擎）
 * --------------------------------------------------------------------------
 * 页面：今日 / 地图 / 模型 / 数据
 * 核心业务：
 *   1) 站点切换 → 全页联动（模型按需训练并缓存）
 *   2) 24h 递归预测曲线 + 置信带 + 实测复核
 *   3) 暴露剂量出行建议引擎（D = C × MV × t）
 * ========================================================================== */
(function () {
  'use strict';

  const D = window.AW_DATA;
  const M = window.AWModel;
  const C = window.AWCharts;
  const MP = window.AWMap;

  if (!D || !M || !C || !MP) {
    console.error('[AirWise] 依赖脚本加载失败');
    return;
  }

  const PAGES = ['today', 'map', 'model', 'data'];
  const state = {
    page: 'today',
    sid: D.stations[0].id,
    pollutant: 'pm25',
    tablePage: 0,
    sensitive: false
  };

  let mounted = []; // 当前页面挂载的图表容器（重渲染前统一销毁）

  /* 作品源码仓库：跳转后直接定位到 README（制作说明） */
  const REPO_URL = 'https://github.com/himawari-123/airwise#readme';

  /** 页脚：一句说明 + 源码仓库入口（新标签页打开） */
  function foot(text) {
    return (
      '<p class="aw-foot">' + text +
      ' · <a class="aw-foot-link" href="' + REPO_URL + '" target="_blank"' +
      ' rel="noopener noreferrer">源码与制作说明 ↗</a></p>'
    );
  }

  /* ================================================================== */
  /* 0. 工具函数                                                        */
  /* ================================================================== */

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const avg = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);

  function num(v, d) {
    if (v == null || !isFinite(v)) return '—';
    const dec = typeof d === 'number' ? d : 0;
    return Number(v).toFixed(dec);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  const reduceMotion = () =>
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /** 数字 count-up（≤ 400ms，尊重 prefers-reduced-motion） */
  function countUp(el, target, digits) {
    if (!el) return;
    const final = num(target, digits || 0);
    if (reduceMotion() || !isFinite(target)) {
      el.textContent = final;
      return;
    }
    const dur = 320;
    const t0 = Date.now();
    let frames = 0;
    function tick() {
      frames += 1;
      const p = Math.min(1, (Date.now() - t0) / dur);
      const e = 1 - Math.pow(1 - p, 3);
      el.textContent = p >= 1 || frames > 60 ? final : num(target * e, digits || 0);
      if (p < 1 && frames <= 60) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
    // 兜底：即使 rAF 被节流/中断，也保证最终值正确
    setTimeout(function () { el.textContent = final; }, dur + 80);
  }

  function chart(el, kind, opts) {
    if (!el) return;
    mounted.push(el);
    C[kind](el, opts);
  }

  function disposeCharts() {
    mounted.forEach((el) => {
      try { C.dispose(el); } catch (e) { /* 忽略 */ }
    });
    mounted = [];
  }

  function dirName(deg) {
    const names = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
    const d = ((deg % 360) + 360) % 360;
    return names[Math.round(d / 45) % 8];
  }

  /* ================================================================== */
  /* 1. 暴露剂量出行建议引擎                                             */
  /* ================================================================== */

  /* 分钟通气量 MV（L/min）取自《中国人群暴露参数手册》成人中等活动强度参考值：
   *   静坐 6、步行 15、骑行 25、慢跑 45
   * 吸入剂量 D(μg) = C(μg/m³) × MV(m³/h) × t(h)，其中 MV(m³/h) = MV(L/min) × 60 / 1000
   */
  const MV_LMIN = { sit: 6, walk: 15, bike: 25, run: 45 };
  const ventOf = (mv) => (mv * 60) / 1000; // L/min → m³/h
  const doseOf = (conc, mv, hours) => conc * ventOf(mv) * hours;

  const SCENARIOS = [
    { key: 'run', name: '操场跑步 5 公里', mv: 45, hours: 0.5, note: '配速 6′00″/km', adj: -1 },
    { key: 'bike', name: '骑行 3 公里', mv: 25, hours: 0.25, note: '约 12 km/h', adj: 0 },
    { key: 'walk', name: '步行通勤 20 分钟', mv: 15, hours: 1 / 3, note: '约 4.5 km/h', adj: 0 },
    { key: 'study', name: '户外自习 1 小时', mv: 6, hours: 1, note: '静坐阅读', adj: 1 }
  ];

  /**
   * 生成出行建议。
   * 依据：未来 6 小时预测均值（近期暴露水平） + 未来 24h 峰值时刻（避峰窗口）。
   */
  function buildAdvice(sid, sensitive) {
    const pred = M.predict(sid, 24);
    const n = pred.mean.length;
    const m6 = avg(pred.mean.slice(0, 6));

    let peakIdx = 0;
    for (let i = 1; i < n; i++) if (pred.mean[i] > pred.mean[peakIdx]) peakIdx = i;

    // 推荐窗口：仅考虑 06:00–22:00 的可出行时段
    let bestIdx = -1;
    let bestV = Infinity;
    for (let i = 2; i < n; i++) {
      const hh = D.hourOf(pred.t[i]);
      if (hh < 6 || hh > 22) continue;
      if (pred.mean[i] < bestV) { bestV = pred.mean[i]; bestIdx = i; }
    }
    if (bestIdx < 0) {
      bestV = Math.min.apply(null, pred.mean);
      bestIdx = pred.mean.indexOf(bestV);
    }

    const proxyAqi = D.iaqi('pm25', m6);
    const lv = D.levelOf(proxyAqi);
    const base = 5 - lv.index;

    const peakTime = D.timeLabelOf(pred.t[peakIdx]);
    const peakVal = pred.mean[peakIdx];
    const bestTime = D.timeLabelOf(pred.t[bestIdx]);

    const items = SCENARIOS.map(function (sc) {
      let idx = clamp(base + sc.adj - (sensitive ? 1 : 0), 0, 5);
      const dNow = doseOf(m6, sc.mv, sc.hours);
      const dBest = doseOf(bestV, sc.mv, sc.hours);
      const red = dNow > 0 ? Math.max(0, Math.round((1 - dBest / dNow) * 100)) : 0;
      const vsSit = sc.mv / MV_LMIN.sit;

      let text;
      if (idx >= 4) {
        text = '当前条件适合' + (sc.key === 'run' ? '跑步' : sc.key === 'study' ? '户外自习' : '出行') +
          '。未来 6 小时 PM2.5 均值 ' + num(m6, 1) + ' μg/m³，' +
          '本次' + (sc.key === 'study' ? '自习' : '活动') + '预计吸入 ' + num(dNow, 0) + ' μg 颗粒物。';
      } else if (idx === 3) {
        text = '可以安排，但建议压缩时长或改到 ' + bestTime + ' 前后：' +
          '届时预测浓度 ' + num(bestV, 1) + ' μg/m³，吸入剂量可从 ' + num(dNow, 0) +
          ' μg 降到 ' + num(dBest, 0) + ' μg（−' + red + '%）。';
      } else {
        text = '不建议现在进行。' + peakTime + ' 前后将达峰 ' + num(peakVal, 1) + ' μg/m³，' +
          '本次吸入剂量约 ' + num(dNow, 0) + ' μg（是静坐同等时长 ' + num(sc.hours, 2) + ' h 的 ' +
          num(vsSit, 1) + ' 倍）。若必须外出，建议改到 ' + bestTime + '，可降低约 ' + red + '%。';
      }

      return {
        key: sc.key,
        name: sc.name,
        note: sc.note,
        index: idx,
        text: text,
        m6: m6,
        dose: dNow,
        doseBest: dBest,
        reduction: red,
        mv: sc.mv,
        hours: sc.hours,
        vent: ventOf(sc.mv),
        bestTime: bestTime
      };
    });

    const summary =
      '未来 6 小时 PM2.5 均值 ' + num(m6, 1) + ' μg/m³（' + lv.label + '），' +
      '预计 ' + peakTime + ' 达峰 ' + num(peakVal, 1) + ' μg/m³。' +
      (bestV < m6 - 1.5
        ? '建议把户外运动安排在 ' + bestTime + ' 前后（预测 ' + num(bestV, 1) + ' μg/m³）。'
        : '未来 24 小时浓度变化平缓，时段选择对暴露量影响有限。');

    return {
      items: items,
      summary: summary,
      m6: m6,
      lv: lv,
      peakTime: peakTime,
      peakVal: peakVal,
      bestTime: bestTime,
      bestV: bestV,
      pred: pred
    };
  }

  /* ================================================================== */
  /* 2. 今日页                                                          */
  /* ================================================================== */

  function stationValues() {
    const out = {};
    D.stations.forEach(function (s) {
      const c = D.current(s.id);
      out[s.id] = { aqi: c.aqi, pm25: c.poll.pm25, primary: c.primary, level: c.level };
    });
    return out;
  }

  function chipsMarkup() {
    const vals = stationValues();
    return D.stations.map(function (s) {
      const v = vals[s.id];
      const on = s.id === state.sid;
      return (
        '<button type="button" class="aw-chip lv-' + v.level.key + (on ? ' is-active' : '') + '" data-sid="' + s.id + '" ' +
        'aria-pressed="' + (on ? 'true' : 'false') + '">' +
        '<i class="aw-chip-dot"></i>' +
        '<span>' + esc(s.name) + '</span>' +
        '<span class="aw-chip-aqi">' + v.aqi + '</span>' +
        '</button>'
      );
    }).join('');
  }

  function pollutantsMarkup(cur) {
    return D.pollutants.map(function (p) {
      const v = cur.poll[p.key];
      const iaqi = cur.iaqi[p.key];
      const lvp = D.levelOf(iaqi);
      const w = clamp((iaqi / 200) * 100, 2, 100);
      const isPrimary = cur.primary === p.key;
      return (
        '<div class="aw-poll lv-' + lvp.key + '" title="' + esc(p.cn) + '">' +
        '<div class="aw-poll-name"><b>' + p.name + '</b>' + (isPrimary ? '<span>首要</span>' : '') + '</div>' +
        '<div class="aw-poll-val aw-num">' + num(v, p.decimals) + '<em>' + p.unit + '</em></div>' +
        '<div class="aw-bar"><span class="aw-bar-fill" style="width:' + w.toFixed(1) + '%"></span></div>' +
        '<div class="aw-poll-iaqi">IAQI ' + iaqi + '</div>' +
        '</div>'
      );
    }).join('');
  }

  function adviceMarkup(adv) {
    const items = adv.items.map(function (it) {
      const color = it.index >= 4 ? 'var(--lv-you)' : it.index === 3 ? 'var(--lv-liang)'
        : it.index === 2 ? 'var(--lv-qingdu)' : it.index === 1 ? 'var(--lv-zhongdu)' : 'var(--lv-yanzhong)';
      let dots = '';
      for (let i = 1; i <= 5; i++) {
        dots += '<i class="aw-dot-i' + (i <= it.index ? ' is-on' : '') + '" style="--dv-color:' + color + '"></i>';
      }
      return (
        '<div class="aw-advice-item" style="border-left-color:' + color + '">' +
        '<div>' +
        '<div class="aw-advice-name">' + esc(it.name) +
        '<span class="aw-advice-note">' + esc(it.note) + '</span></div>' +
        '</div>' +
        '<div class="aw-dots" aria-label="推荐指数 ' + it.index + ' / 5">' + dots + '</div>' +
        '<p class="aw-advice-text">' + esc(it.text) + '</p>' +
        '<div class="aw-advice-dose">' +
        '<span>吸入剂量 <code>' + num(it.dose, 0) + ' μg</code></span>' +
        '<span>MV <code>' + num(it.vent, 2) + ' m³/h</code></span>' +
        '<span>时长 <code>' + num(it.hours * 60, 0) + ' min</code></span>' +
        '<span>避峰 <code>' + it.bestTime + '</code></span>' +
        '</div>' +
        '</div>'
      );
    }).join('');

    return (
      '<div class="aw-advice">' + items + '</div>' +
      '<div class="aw-note">' +
      '<strong>估算模型：</strong>吸入剂量 D = C × MV × t' +
      '<span class="aw-formula">D(μg) = C(μg/m³) × MV(m³/h) × t(h)，MV(m³/h) = MV(L/min) × 60 / 1000</span>' +
      'MV 取值：静坐 6、步行 15、骑行 25、慢跑 45 L/min（成人中等活动强度参考值）。' +
      'C 采用未来时段 PM2.5 预测浓度；剂量仅反映颗粒物吸入量，未计入个体肺沉积率与粒径谱差异。' +
      '</div>'
    );
  }

  function renderToday() {
    const host = $('#page-today');
    if (!host) return;

    const sid = state.sid;
    const st = D.stationOf(sid);
    const cur = D.current(sid);
    const s = D.series[sid];
    const prevAqi = s.aqi[D.currentIndex - 24];
    const dPct = prevAqi > 0 ? ((cur.aqi - prevAqi) / prevAqi) * 100 : 0;
    const dCls = Math.abs(dPct) < 1 ? 'flat' : dPct > 0 ? 'up' : 'down';
    const dSign = dPct > 0 ? '↑' : dPct < 0 ? '↓' : '→';
    const adv = buildAdvice(sid, state.sensitive);
    const pred = adv.pred;
    const truth = D.truth[sid];

    const primaryName = cur.primary ? D.pollutantOf(cur.primary).name : '—';

    host.innerHTML =
      /* ---- 站点 chips ---- */
      '<div class="aw-page-head">' +
      '<div><h1>今日空气</h1><p>' + esc(st.name) + ' · ' + esc(D.dayLabelOf(cur.time)) + '</p></div>' +
      '<div class="aw-page-head-meta">更新于 ' + D.labelOf(cur.time) + '<br>seed ' + D.seed + '</div>' +
      '</div>' +

      '<div class="aw-chips" id="stationChips">' + chipsMarkup() + '</div>' +

      /* ---- 主卡 ---- */
      '<article class="aw-card aw-hero lv-' + cur.level.key + '">' +
      '<div class="aw-hero-head">' +
      '<div class="aw-hero-station">' +
      '<h2>' + esc(st.name) + ' <span class="aw-tag">AQI 站点</span></h2>' +
      '<p>' + esc(st.trait) + '</p>' +
      '</div>' +
      '<span class="aw-pill"><i class="aw-dot"></i>实时</span>' +
      '</div>' +
      '<div class="aw-hero-main">' +
      '<div class="aw-hero-left">' +
      '<div class="aw-aqi-line">' +
      '<span class="aw-aqi-num aw-num" id="aqiNum">0</span>' +
      '<span class="aw-badge"><i class="aw-badge-dot"></i>' + cur.level.label + '</span>' +
      '</div>' +
      '<p class="aw-aqi-sub">' +
      '<span>首要污染物 <b>' + primaryName + '</b></span>' +
      '<span class="aw-dim">·</span>' +
      '<span>较昨日同时段 <b class="aw-delta aw-delta--' + dCls + '">' + dSign + ' ' + num(Math.abs(dPct), 1) + '%</b></span>' +
      '</p>' +
      '</div>' +
      '<div class="aw-gauge" id="gaugeAqi"></div>' +
      '</div>' +
      '<p class="aw-aqi-sub aw-hero-tip"><span class="aw-dim">' + esc(cur.level.advice) + '</span></p>' +
      '</article>' +

      /* ---- 六项污染物 ---- */
      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">六项污染物</h3>' +
      '<span class="aw-card-sub">浓度 / 分指数 IAQI</span>' +
      '</div>' +
      '<div class="aw-poll-grid">' + pollutantsMarkup(cur) + '</div>' +
      '</article>' +

      /* ---- 24h 预测 ---- */
      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">未来 24 小时 PM2.5 预测</h3>' +
      '<span class="aw-card-sub">岭回归 · 递归多步 · 95% 置信带</span>' +
      '</div>' +
      '<div class="aw-chart aw-chart--tall" id="chartForecast"></div>' +
      '<div class="aw-legend">' +
      '<span class="aw-legend-item"><i class="aw-legend-sw" style="background:#0E7C86"></i>AI 预测</span>' +
      '<span class="aw-legend-item"><i class="aw-legend-sw aw-legend-sw--dash" style="color:#8A9BA3"></i>实测复核（真值虚线）</span>' +
      '<span class="aw-legend-item"><i class="aw-legend-sw aw-legend-sw--band"></i>95% 置信区间</span>' +
      '</div>' +
      '<div class="aw-note">' +
      '峰值预计出现在 <strong>' + adv.peakTime + '</strong>，浓度 <strong>' + num(adv.peakVal, 1) + ' μg/m³</strong>；' +
      '浓度相对较低的时段为 <strong>' + adv.bestTime + '</strong>（' + num(adv.bestV, 1) + ' μg/m³）。' +
      '置信带按 ±1.96σ·√h 计算，随预测步长扩张。' +
      '</div>' +
      '</article>' +

      /* ---- 出行建议 ---- */
      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">AI 出行建议</h3>' +
      '<button type="button" class="aw-seg-btn' + (state.sensitive ? ' is-active' : '') + '" id="sensToggle" ' +
      'aria-pressed="' + (state.sensitive ? 'true' : 'false') + '">敏感人群模式</button>' +
      '</div>' +
      '<p class="aw-aqi-sub" style="margin:0 0 10px">' + esc(adv.summary) +
      (state.sensitive ? '<span class="aw-tag">已按敏感人群（哮喘 / 儿童 / 老人）下调一档</span>' : '') +
      '</p>' +
      adviceMarkup(adv) +
      '</article>' +

      foot('风信 AirWise · 数据为参数化合成，仅用于算法验证 · AQI 依据 HJ 633-2012');

    // ---- 图表 ----
    countUp($('#aqiNum'), cur.aqi, 0);

    chart($('#gaugeAqi'), 'gauge', {
      value: cur.aqi,
      max: 500,
      color: cur.level.color,
      label: 'AQI',
      levels: D.levels.map(function (l) { return { max: l.max, color: l.color }; })
    });

    chart($('#chartForecast'), 'lineChart', {
      series: [
        { name: 'AI 预测', data: pred.mean, color: '#0E7C86', fill: true, unit: ' μg/m³', decimals: 1 },
        { name: '实测复核', data: truth.pm25, color: '#8A9BA3', dashed: true, unit: ' μg/m³', decimals: 1 }
      ],
      band: { lower: pred.lower, upper: pred.upper, color: '#0E7C86' },
      xLabels: pred.t.map(D.timeLabelOf),
      tipTitle: function (i) { return D.labelOf(pred.t[i]) + ' ' + D.dayLabelOf(pred.t[i]).slice(6); }
    });

    // ---- 站点切换 ----
    $$('#stationChips .aw-chip').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const next = btn.getAttribute('data-sid');
        if (next === state.sid) return;
        state.sid = next;
        renderCurrentPage();
      });
    });

    // ---- 敏感人群模式切换 ----
    const sens = $('#sensToggle');
    if (sens) {
      sens.addEventListener('click', function () {
        state.sensitive = !state.sensitive;
        renderCurrentPage();
      });
    }
  }

  /* ================================================================== */
  /* 3. 地图页                                                          */
  /* ================================================================== */

  function renderMapPage() {
    const host = $('#page-map');
    if (!host) return;

    const values = stationValues();
    const ranked = D.stations.slice().sort(function (a, b) {
      return values[a.id].aqi - values[b.id].aqi;
    });

    const top3 = ranked.slice(0, 3).map(function (s, i) {
      const v = values[s.id];
      return (
        '<button type="button" class="aw-top3-item lv-' + v.level.key + '" data-sid="' + s.id + '">' +
        '<span class="aw-rank' + (i === 0 ? ' aw-rank--1' : '') + '">' + (i + 1) + '</span>' +
        '<span class="aw-top3-main">' +
        '<span class="aw-top3-name">' + esc(s.name) +
        (s.id === state.sid ? ' <span class="aw-tag">当前</span>' : '') + '</span>' +
        '<span class="aw-top3-trait">' + esc(s.trait) + '</span>' +
        '</span>' +
        '<span class="aw-top3-aqi">' + v.aqi + '<small>' + v.level.label + '</small></span>' +
        '</button>'
      );
    }).join('');

    const list = D.stations.map(function (s) {
      const v = values[s.id];
      return (
        '<button type="button" class="aw-top3-item lv-' + v.level.key + '" data-sid="' + s.id + '">' +
        '<span class="aw-rank">' + s.name.slice(0, 1) + '</span>' +
        '<span class="aw-top3-main">' +
        '<span class="aw-top3-name">' + esc(s.name) + '</span>' +
        '<span class="aw-top3-trait">PM2.5 ' + num(v.pm25, 1) + ' μg/m³ · ' + (v.primary ? D.pollutantOf(v.primary).name : '—') + '</span>' +
        '</span>' +
        '<span class="aw-top3-aqi">' + v.aqi + '<small>' + v.level.label + '</small></span>' +
        '</button>'
      );
    }).join('');

    host.innerHTML =
      '<div class="aw-page-head">' +
      '<div><h1>校园地图</h1><p>' + esc(D.campus.name) + ' · 8 个监测点</p></div>' +
      '<div class="aw-page-head-meta">气泡面积 = PM2.5 浓度<br>气泡颜色 = AQI 等级</div>' +
      '</div>' +

      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">监测点分布</h3>' +
      '<span class="aw-card-sub">点击气泡切换当前站点</span>' +
      '</div>' +
      '<div id="mapCanvas"></div>' +
      '</article>' +

      '<div class="aw-grid aw-grid-2">' +
      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">最佳呼吸点</h3>' +
      '<span class="aw-card-sub">按当前 AQI 升序</span>' +
      '</div>' +
      '<div class="aw-top3">' + top3 + '</div>' +
      '<div class="aw-note">湿地与开阔场地的监测点浓度普遍低 10～20%，' +
      '主要受水面湿沉降与更好的水平扩散条件影响，与校园风场走向一致。</div>' +
      '</article>' +

      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">全部站点</h3>' +
      '<span class="aw-card-sub">点击任意站点联动</span>' +
      '</div>' +
      '<div class="aw-top3">' + list + '</div>' +
      '</article>' +
      '</div>' +

      foot('平面图为示意底图，坐标与建筑尺寸均为教学演示用虚构数据');

    const mapEl = $('#mapCanvas');
    if (mapEl) {
      MP.render(mapEl, {
        campus: D.campus,
        stations: D.stations,
        values: values,
        activeId: state.sid,
        onSelect: function (sid) {
          state.sid = sid;
          renderCurrentPage();
        }
      });
    }

    $$('.aw-top3-item').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.sid = btn.getAttribute('data-sid');
        renderCurrentPage();
      });
    });
  }

  /* ================================================================== */
  /* 4. 模型页                                                          */
  /* ================================================================== */

  function renderModelPage() {
    const host = $('#page-model');
    if (!host) return;

    const sid = state.sid;
    const meta = M.metaOf(sid);
    const st = D.stationOf(sid);
    const pairs = M.testPairs(sid);
    const explain = M.explain(sid);
    const features = meta.features.slice().sort(function (a, b) { return b.weight - a.weight; });

    const bars = features.map(function (f, i) {
      const t = 1 - i / Math.max(1, features.length - 1);
      const r = Math.round(14 + (1 - t) * 60);
      const g = Math.round(124 + (1 - t) * 40);
      const b = Math.round(134 + (1 - t) * 50);
      return { label: f.label, value: f.weight, color: 'rgba(' + r + ',' + g + ',' + b + ',0.86)' };
    });

    const contrib = explain.slice(0, 8).map(function (d) {
      const w = clamp(Math.abs(d.contribution) / Math.max(1, Math.abs(explain[0].contribution)) * 100, 3, 100);
      return (
        '<button type="button" class="aw-contrib-item" data-key="' + d.key + '" ' +
        'data-label="' + esc(d.label) + '" data-val="' + d.contribution + '" data-coef="' + num(d.coef, 3) + '">' +
        '<span>' + esc(d.label) + '</span>' +
        '<span class="aw-contrib-track"><i class="' + (d.contribution < 0 ? 'is-neg' : '') + '" style="width:' + w.toFixed(1) + '%"></i></span>' +
        '<span class="aw-contrib-val">' + (d.contribution > 0 ? '+' : '') + num(d.contribution, 1) + '</span>' +
        '</button>'
      );
    }).join('');

    const scatterPts = pairs.actual.map(function (a, i) {
      return { x: a, y: pairs.predicted[i] };
    });

    host.innerHTML =
      '<div class="aw-page-head">' +
      '<div><h1>模型透视</h1><p>' + esc(st.name) + ' · 浏览器内实时训练</p></div>' +
      '<div class="aw-page-head-meta">训练耗时 ' + num(meta.trainTimeMs, 1) + ' ms<br>纯 JS 闭式解，无依赖</div>' +
      '</div>' +

      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">模型卡</h3>' +
      '<span class="aw-card-sub">测试集评估（时间序列后 20%）</span>' +
      '</div>' +
      '<dl class="aw-kv">' +
      '<div><dt>算法</dt><dd>岭回归（闭式解）</dd></div>' +
      '<div><dt>正则强度 λ</dt><dd>' + meta.lambda + '</dd></div>' +
      '<div><dt>特征维度</dt><dd>' + M.featureDefs.length + '</dd></div>' +
      '<div><dt>训练 / 测试样本</dt><dd>' + meta.trainSize + ' / ' + meta.testSize + '</dd></div>' +
      '<div><dt>预测目标</dt><dd>下一小时 PM2.5</dd></div>' +
      '<div><dt>残差标准差 σ</dt><dd>' + num(meta.residualStd, 2) + '</dd></div>' +
      '</dl>' +
      '<div class="aw-metric-grid" style="margin-top:12px">' +
      '<div class="aw-metric"><div class="aw-metric-label">R²</div><div class="aw-metric-num">' + num(meta.metrics.r2, 3) + '</div></div>' +
      '<div class="aw-metric"><div class="aw-metric-label">MAE</div><div class="aw-metric-num">' + num(meta.metrics.mae, 2) + '<em>μg/m³</em></div></div>' +
      '<div class="aw-metric"><div class="aw-metric-label">RMSE</div><div class="aw-metric-num">' + num(meta.metrics.rmse, 2) + '<em>μg/m³</em></div></div>' +
      '<div class="aw-metric"><div class="aw-metric-label">MAPE</div><div class="aw-metric-num">' + num(meta.metrics.mape, 2) + '<em>%</em></div></div>' +
      '</div>' +
      '</article>' +

      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">特征重要性</h3>' +
      '<span class="aw-card-sub">|标准化系数| 归一化 %</span>' +
      '</div>' +
      '<div class="aw-chart" id="chartImportance" style="height:230px"></div>' +
      '<div class="aw-note">' +
      'PM2.5 的滞后项与滑动均值合计贡献约 ' +
      num(features.slice(0, 5).reduce(function (s, f) { return s + f.weight; }, 0), 1) + '%，' +
      '说明本站在 1 小时尺度上以「自持续」为主；风速与湿度作为稀释/吸湿因子提供负向调节。' +
      '</div>' +
      '</article>' +

      '<div class="aw-grid aw-grid-2">' +
      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">预测 vs 实测</h3>' +
      '<span class="aw-card-sub">测试集 · 蓝线为 y = x</span>' +
      '</div>' +
      '<div class="aw-chart" id="chartScatter"></div>' +
      '<div class="aw-legal" style="margin-top:6px">点越接近蓝色对角线，说明预测越准。</div>' +
      '</article>' +

      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">特征贡献分解</h3>' +
      '<span class="aw-card-sub">当前时刻 · 近似 SHAP</span>' +
      '</div>' +
      '<div class="aw-contrib" id="contribList">' + contrib + '</div>' +
      '<div class="aw-note" id="contribNote">点击任一特征，查看其对当前预测值的贡献（单位：μg/m³）。</div>' +
      '</article>' +
      '</div>' +

      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">模型局限</h3>' +
      '<span class="aw-card-sub">诚实披露</span>' +
      '</div>' +
      '<div class="aw-legal">' +
      '<ul>' +
      '<li><strong>单站点建模</strong>：每个监测点独立训练一套权重，未做空间插值或站点间信息共享，跨站点的可比性依赖各自的样本量。</li>' +
      '<li><strong>样本量小</strong>：仅 96 小时逐时数据（76 训练 / 20 测试），参数估计的方差较大，指标会随所选时段波动。</li>' +
      '<li><strong>未引入关键机制</strong>：模型未包含边界层高度、混合层演化、二次生成（SO₂→硫酸盐、NOx/VOC→臭氧与二次有机气溶胶）、干湿沉降等物理化学过程，仅以滞后项隐式近似。</li>' +
      '<li><strong>递归多步误差累积</strong>：24 小时预测把上一小时预测值回填为 lag 特征，误差随步长放大，因此置信带按 √h 扩张；突发污染过程（如逆温快速建立）无法被外推。</li>' +
      '<li><strong>线性假设</strong>：岭回归是线性模型，无法刻画高浓度下的非线性抑制与阈值效应；作为可解释性基线是合适的，但精度上限有限。</li>' +
      '</ul>' +
      '</div>' +
      '</article>' +

      foot('模型在页面加载后于浏览器本地训练，切换站点时按需训练并缓存');

    chart($('#chartImportance'), 'barChart', { items: bars, unit: '%' });
    chart($('#chartScatter'), 'scatter', {
      points: scatterPts,
      idealLine: true,
      xLabel: '实测 μg/m³',
      yLabel: '预测 μg/m³',
      color: '#0E7C86'
    });

    // 特征贡献交互
    $$('#contribList .aw-contrib-item').forEach(function (btn) {
      btn.addEventListener('click', function () {
        $$('#contribList .aw-contrib-item').forEach(function (b) { b.classList.remove('is-on'); });
        btn.classList.add('is-on');
        const label = btn.getAttribute('data-label');
        const val = parseFloat(btn.getAttribute('data-val'));
        const coef = btn.getAttribute('data-coef');
        const note = $('#contribNote');
        if (!note) return;
        note.innerHTML =
          '<strong>' + esc(label) + '</strong> 在当前时刻对预测值的贡献为 ' +
          '<strong>' + (val > 0 ? '+' : '') + num(val, 2) + ' μg/m³</strong>' +
          '（标准化系数 ' + coef + '）。' +
          (val > 0
            ? '该特征当前处于抬升浓度的方向，是推高预测值的主要因素之一。'
            : '该特征当前处于抑制浓度的方向，对预测值起削减作用。');
      });
    });
  }

  /* ================================================================== */
  /* 5. 数据页                                                          */
  /* ================================================================== */

  const PAGE_SIZE = 12;

  function renderDataPage() {
    const host = $('#page-data');
    if (!host) return;

    const sid = state.sid;
    const st = D.stationOf(sid);
    const s = D.series[sid];
    const p = D.pollutantOf(state.pollutant);
    const rows = [];

    for (let i = s.t.length - 1; i >= 0; i--) {
      rows.push({
        t: s.t[i],
        aqi: s.aqi[i],
        pm25: s.pm25[i],
        temp: s.temp[i],
        rh: s.rh[i],
        wind: s.wind[i],
        dir: s.windDir[i],
        level: D.levelOf(s.aqi[i])
      });
    }

    const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    if (state.tablePage >= totalPages) state.tablePage = totalPages - 1;
    if (state.tablePage < 0) state.tablePage = 0;
    const start = state.tablePage * PAGE_SIZE;
    const pageRows = rows.slice(start, start + PAGE_SIZE);

    const tableBody = pageRows.map(function (r) {
      return (
        '<tr>' +
        '<td>' + D.labelOf(r.t) + '</td>' +
        '<td><span class="aw-aqi-cell lv-' + r.level.key + '"><i></i>' + r.aqi + '</span></td>' +
        '<td>' + num(r.pm25, 1) + '</td>' +
        '<td>' + num(r.temp, 1) + '</td>' +
        '<td>' + num(r.rh, 0) + '</td>' +
        '<td>' + num(r.wind, 1) + '</td>' +
        '<td>' + dirName(r.dir) + ' ' + num(r.dir, 0) + '°</td>' +
        '</tr>'
      );
    }).join('');

    // 分页按钮（最多 5 个页码）
    let pagerBtns = '';
    const winStart = Math.max(0, Math.min(state.tablePage - 2, totalPages - 5));
    for (let i = winStart; i < Math.min(totalPages, winStart + 5); i++) {
      pagerBtns += '<button type="button" class="aw-pagebtn' + (i === state.tablePage ? ' is-on' : '') +
        '" data-page-idx="' + i + '">' + (i + 1) + '</button>';
    }

    const segs = D.pollutants.map(function (pp) {
      return '<button type="button" class="aw-seg-btn' + (pp.key === state.pollutant ? ' is-active' : '') +
        '" data-poll="' + pp.key + '">' + pp.name + '</button>';
    }).join('');

    const stats = D.stats24(sid);

    host.innerHTML =
      '<div class="aw-page-head">' +
      '<div><h1>历史数据</h1><p>' + esc(st.name) + ' · 过去 96 小时逐时观测</p></div>' +
      '<div class="aw-page-head-meta">共 ' + rows.length + ' 条记录<br>seed ' + D.seed + '</div>' +
      '</div>' +

      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">' + p.name + ' 时序曲线</h3>' +
      '<span class="aw-card-sub">96h · ' + p.unit + '</span>' +
      '</div>' +
      '<div class="aw-seg" id="pollSeg" role="tablist" aria-label="选择污染物">' + segs + '</div>' +
      '<div class="aw-chart aw-chart--tall" id="chartHistory" style="margin-top:10px"></div>' +
      '<div class="aw-note">' +
      '过去 24 小时：均值 ' + num(stats.pm25mean, 1) + '、最高 ' + num(stats.pm25max, 1) +
      '、最低 ' + num(stats.pm25min, 1) + ' μg/m³（PM2.5）；AQI 最高 ' + stats.aqimax + '。' +
      '曲线可见早晚双峰与一次持续约 12 小时的累积过程。' +
      '</div>' +
      '</article>' +

      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">逐时明细</h3>' +
      '<span class="aw-card-sub">第 ' + (state.tablePage + 1) + ' / ' + totalPages + ' 页</span>' +
      '</div>' +
      '<div class="aw-table-wrap">' +
      '<table class="aw-table">' +
      '<thead><tr><th>时间</th><th>AQI</th><th>PM2.5</th><th>温度 ℃</th><th>湿度 %</th><th>风速 m/s</th><th>风向</th></tr></thead>' +
      '<tbody>' + tableBody + '</tbody>' +
      '</table>' +
      '</div>' +
      '<div class="aw-pager">' +
      '<span>' + (start + 1) + '–' + Math.min(rows.length, start + PAGE_SIZE) + ' / ' + rows.length + '</span>' +
      '<span class="aw-pager-btns">' +
      '<button type="button" class="aw-pagebtn" data-page-idx="' + (state.tablePage - 1) + '"' +
      (state.tablePage === 0 ? ' disabled' : '') + '>上一页</button>' +
      pagerBtns +
      '<button type="button" class="aw-pagebtn" data-page-idx="' + (state.tablePage + 1) + '"' +
      (state.tablePage >= totalPages - 1 ? ' disabled' : '') + '>下一页</button>' +
      '</span>' +
      '</div>' +
      '</article>' +

      '<article class="aw-card">' +
      '<div class="aw-card-head">' +
      '<h3 class="aw-card-title">数据来源与合规声明</h3>' +
      '<span class="aw-card-sub">必读</span>' +
      '</div>' +
      '<div class="aw-legal">' +
      '<h4>数据性质</h4>' +
      '<p>本应用展示的全部监测数据均为<strong>参数化合成数据</strong>，由固定随机种子（' + D.seed + '）驱动的机理模型生成，' +
      '不来自任何真实监测站点，不具备任何现实指代意义。合成过程模拟了污染物日变化、周末效应、' +
      '风速稀释、湿度吸湿增长与天气系统尺度的累积过程。</p>' +
      '<h4>场景设定</h4>' +
      '<p>界面中的<strong>校园平面图与 8 个监测点</strong>（图书馆、东门主干道、第一教学楼、学生食堂、体育馆、南区宿舍、' +
      '环境工程实验楼、镜湖湿地）同样为教学演示用的<strong>虚构设定</strong>，与任何真实学校的地理位置、建筑布局和点位命名无关。' +
      '作品要验证的是从监测数据到出行建议这条技术链路，而非对某一实际校园作出环境评价。</p>' +
      '<h4>评价依据</h4>' +
      '<p>AQI 与各项 IAQI 依据 <strong>HJ 633-2012《环境空气质量指数（AQI）技术规定（试行）》</strong> 的分段线性公式计算，' +
      '污染物浓度限值参照 <strong>GB 3095-2012《环境空气质量标准》</strong>。AQI = max(IAQI)，首要污染物取 IAQI 最大项（AQI ≤ 50 时不计）。</p>' +
      '<h4>使用范围</h4>' +
      '<ul>' +
      '<li>仅用于环境工程专业课程作业中的算法验证与可视化演示。</li>' +
      '<li>暴露剂量估算采用人群平均通气量，不构成任何个体健康诊断或医疗建议。</li>' +
      '<li>模型为线性岭回归，精度与泛化能力有限，不可用于实际空气质量预报业务。</li>' +
      '</ul>' +
      '</div>' +
      '</article>' +

      foot('风信 AirWise · 零依赖纯静态实现 · 断网可用');

    // 污染物切换
    $$('#pollSeg .aw-seg-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.pollutant = btn.getAttribute('data-poll');
        renderCurrentPage();
      });
    });

    // 分页
    $$('.aw-pagebtn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.hasAttribute('disabled')) return;
        const idx = parseInt(btn.getAttribute('data-page-idx'), 10);
        if (!isFinite(idx)) return;
        state.tablePage = idx;
        renderCurrentPage();
      });
    });

    const series = s[state.pollutant];
    chart($('#chartHistory'), 'lineChart', {
      series: [
        { name: p.name, data: series, color: '#0E7C86', fill: true, unit: ' ' + p.unit, decimals: p.decimals }
      ],
      xLabels: s.t.map(function (t) { return D.labelOf(t); }),
      tipTitle: function (i) { return D.labelOf(s.t[i]) + ' ' + D.dayLabelOf(s.t[i]).slice(6); }
    });
  }

  /* ================================================================== */
  /* 6. 路由与启动                                                      */
  /* ================================================================== */

  function renderCurrentPage() {
    disposeCharts();
    if (state.page === 'today') renderToday();
    else if (state.page === 'map') renderMapPage();
    else if (state.page === 'model') renderModelPage();
    else renderDataPage();
  }

  function setPage(page) {
    const next = PAGES.indexOf(page) >= 0 ? page : 'today';
    state.page = next;

    $$('.aw-page').forEach(function (sec) {
      const on = sec.getAttribute('data-page') === next;
      sec.removeAttribute('hidden');
      sec.classList.toggle('is-active', on);
      sec.setAttribute('aria-hidden', on ? 'false' : 'true');
    });

    $$('[data-page]').forEach(function (btn) {
      if (btn.tagName === 'SECTION') return;
      const on = btn.getAttribute('data-page') === next;
      btn.classList.toggle('is-active', on);
      if (on) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    renderCurrentPage();
    window.scrollTo(0, 0);
    // file:// 协议下部分浏览器会拒绝 replaceState，做静默降级
    try {
      if (window.history && window.history.replaceState) {
        window.history.replaceState(null, '', '#' + next);
      }
    } catch (e) { /* 忽略：不影响功能 */ }
  }

  function bindNav() {
    $$('[data-page]').forEach(function (btn) {
      if (btn.tagName === 'SECTION') return;
      btn.addEventListener('click', function (ev) {
        ev.preventDefault();
        const page = btn.getAttribute('data-page');
        if (page && page !== state.page) setPage(page);
      });
    });

    window.addEventListener('hashchange', function () {
      const page = (window.location.hash || '').replace('#', '');
      if (PAGES.indexOf(page) >= 0 && page !== state.page) setPage(page);
    });
  }

  function hideBoot() {
    const boot = $('#awBoot');
    if (!boot) return;
    boot.classList.add('is-done');
    setTimeout(function () {
      if (boot.parentNode) boot.parentNode.removeChild(boot);
    }, 380);
  }

  function boot() {
    bindNav();

    const hash = (window.location.hash || '').replace('#', '');
    const initial = PAGES.indexOf(hash) >= 0 ? hash : 'today';

    // 预训练当前站点（其余站点在切换时按需训练并缓存）
    try {
      M.train(state.sid);
    } catch (e) {
      console.error('[AirWise] 模型训练失败', e);
    }

    // 先把所有页面的 hidden 属性清掉，交给 CSS class 控制显隐
    $$('.aw-page').forEach(function (sec) { sec.removeAttribute('hidden'); });

    setPage(initial);

    // 首屏至少展示 300ms 骨架屏，避免闪烁
    setTimeout(hideBoot, 320);
  }

  // 全局错误兜底：避免单个图表异常导致整页空白
  window.addEventListener('error', function (e) {
    console.error('[AirWise] 运行时错误：', e.message);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

/* ==========================================================================
 * 风信 AirWise · charts.js —— 手写 Canvas 图表（零依赖）
 * --------------------------------------------------------------------------
 * 统一处理 devicePixelRatio 高清渲染、ResizeObserver 自适应重绘，
 * 并对空数据 / 单点 / 全等值 / NaN 等边界做保护。
 *
 * 导出：
 *   AWCharts.lineChart(el, opts)
 *   AWCharts.barChart(el, opts)
 *   AWCharts.scatter(el, opts)
 *   AWCharts.gauge(el, opts)
 *   AWCharts.dispose(el) / disposeAll()
 * ========================================================================== */
(function (global) {
  'use strict';

  const INK = '#0F2027';
  const INK2 = '#5A6B72';
  const INK3 = '#8497A0';
  const GRID = 'rgba(14, 124, 134, 0.10)';
  const AXIS = 'rgba(15, 32, 39, 0.16)';
  const FONT = '-apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif';

  const REG = new WeakMap(); // el -> state

  /* ---------------------------- 基础工具 ---------------------------- */

  function dpr() {
    return Math.min(3, Math.max(1, global.devicePixelRatio || 1));
  }

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function fmt(v, d) {
    if (!isNum(v)) return '—';
    const dec = typeof d === 'number' ? d : v >= 100 ? 0 : 1;
    return v.toFixed(dec);
  }

  /** 生成"好看"的刻度步长 */
  function niceStep(range, count) {
    if (!(range > 0)) return 1;
    const raw = range / Math.max(1, count);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / mag;
    let step;
    if (norm <= 1) step = 1;
    else if (norm <= 2) step = 2;
    else if (norm <= 2.5) step = 2.5;
    else if (norm <= 5) step = 5;
    else step = 10;
    return step * mag;
  }

  function roundRect(ctx, x, y, w, h, r) {    const rr = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  function alpha(hex, a) {
    if (!hex) return 'rgba(14,124,134,' + a + ')';
    if (hex.charAt(0) !== '#') return hex;
    let h = hex.slice(1);
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    const num = parseInt(h, 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
  }

  /* ---------------------------- 容器准备 ---------------------------- */

  function ensure(el) {
    let st = REG.get(el);
    if (st) return st;

    const cv = document.createElement('canvas');
    cv.className = 'aw-canvas';
    el.appendChild(cv);

    const tip = document.createElement('div');
    tip.className = 'aw-chart-tip';
    el.appendChild(tip);

    st = {
      el: el,
      cv: cv,
      tip: tip,
      ctx: cv.getContext('2d'),
      opts: null,
      render: null,
      geo: null,
      hover: -1,
      bound: false,
      ro: null
    };
    REG.set(el, st);

    if (typeof global.ResizeObserver !== 'undefined') {
      st.ro = new global.ResizeObserver(function () {
        if (st.render) drawNow(st);
      });
      st.ro.observe(el);
    }
    return st;
  }

  function sizeCanvas(st) {
    const rect = st.el.getBoundingClientRect();
    const w = Math.max(0, Math.round(rect.width));
    const h = Math.max(0, Math.round(rect.height));
    if (w < 20 || h < 20) return null;
    const r = dpr();
    const pw = Math.round(w * r);
    const ph = Math.round(h * r);
    if (st.cv.width !== pw || st.cv.height !== ph) {
      st.cv.width = pw;
      st.cv.height = ph;
      st.cv.style.width = w + 'px';
      st.cv.style.height = h + 'px';
    }
    const ctx = st.ctx;
    ctx.setTransform(r, 0, 0, r, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { w: w, h: h, ctx: ctx };
  }

  function drawNow(st) {
    if (!st || !st.render) return;
    const dim = sizeCanvas(st);
    if (!dim) return;
    st.render(dim.w, dim.h, dim.ctx, st);
  }

  function drawEmpty(ctx, w, h, text) {
    ctx.save();
    ctx.font = '11px ' + FONT;
    ctx.fillStyle = INK3;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text || '暂无数据', w / 2, h / 2);
    ctx.restore();
  }

  /* ================================================================ */
  /* 1. 折线图（支持置信带 / 渐变填充 / 十字准星 tooltip）              */
  /* ================================================================ */

  function lineChart(el, opts) {
    const st = ensure(el);
    st.opts = opts || {};
    st.hover = -1;

    st.render = function (w, h, ctx, s) {
      const o = s.opts || {};
      const series = (o.series || []).filter(function (x) {
        return x && Array.isArray(x.data);
      });
      const band = o.band;

      const padL = 40;
      const padR = 12;
      const padT = 14;
      const padB = 24;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;

      if (!series.length || plotW <= 10 || plotH <= 10) {
        drawEmpty(ctx, w, h);
        return;
      }

      const n = series.reduce(function (m, x) {
        return Math.max(m, x.data.length);
      }, 0);
      if (n === 0) {
        drawEmpty(ctx, w, h);
        return;
      }

      // ---- y 值域 ----
      const vals = [];
      series.forEach(function (x) {
        x.data.forEach(function (v) {
          if (isNum(v)) vals.push(v);
        });
      });
      if (band && band.lower && band.upper) {
        band.lower.forEach(function (v) { if (isNum(v)) vals.push(v); });
        band.upper.forEach(function (v) { if (isNum(v)) vals.push(v); });
      }
      if (!vals.length) {
        drawEmpty(ctx, w, h);
        return;
      }

      let lo = Math.min.apply(null, vals);
      let hi = Math.max.apply(null, vals);
      if (hi - lo < 1e-6) {
        lo = lo - 1;
        hi = hi + 1;
      }
      const step = niceStep(hi - lo, 4);
      let yMin = Math.floor((lo - (hi - lo) * 0.06) / step) * step;
      let yMax = Math.ceil((hi + (hi - lo) * 0.06) / step) * step;
      if (yMin > 0 && yMin < (yMax - yMin) * 0.45) yMin = 0;
      if (yMax - yMin < 1e-6) yMax = yMin + step;

      const yOf = function (v) {
        return padT + plotH - ((v - yMin) / (yMax - yMin)) * plotH;
      };
      const xOf = function (i) {
        if (n === 1) return padL + plotW / 2;
        return padL + (i / (n - 1)) * plotW;
      };

      s.geo = { padL: padL, padT: padT, plotW: plotW, plotH: plotH, n: n, yMin: yMin, yMax: yMax, xOf: xOf, yOf: yOf };

      // ---- 网格与 y 轴刻度 ----
      ctx.save();
      ctx.font = '9.5px ' + FONT;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const ticks = [];
      for (let v = yMin; v <= yMax + step * 0.5; v += step) ticks.push(v);
      ticks.forEach(function (v) {
        const y = yOf(v);
        ctx.beginPath();
        ctx.strokeStyle = GRID;
        ctx.lineWidth = 1;
        ctx.moveTo(padL, Math.round(y) + 0.5);
        ctx.lineTo(padL + plotW, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.fillStyle = INK3;
        ctx.fillText(fmt(v, step < 1 ? 1 : 0), padL - 6, y);
      });

      // ---- 基线 ----
      ctx.beginPath();
      ctx.strokeStyle = AXIS;
      ctx.lineWidth = 1;
      ctx.moveTo(padL, Math.round(padT + plotH) + 0.5);
      ctx.lineTo(padL + plotW, Math.round(padT + plotH) + 0.5);
      ctx.stroke();
      ctx.restore();

      // ---- 置信带 ----
      if (band && band.lower && band.upper && band.lower.length === band.upper.length) {
        const bc = band.color || (series[0] && series[0].color) || '#0E7C86';
        ctx.save();
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < band.upper.length; i++) {
          if (!isNum(band.upper[i])) continue;
          const x = xOf(i);
          const y = yOf(band.upper[i]);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
        for (let i = band.lower.length - 1; i >= 0; i--) {
          if (!isNum(band.lower[i])) continue;
          ctx.lineTo(xOf(i), yOf(band.lower[i]));
        }
        if (started) {
          ctx.closePath();
          ctx.fillStyle = alpha(bc, 0.13);
          ctx.fill();
          // 边界虚线
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1;
          ctx.strokeStyle = alpha(bc, 0.35);
          ctx.stroke();
        }
        ctx.restore();
      }

      // ---- 折线 ----
      series.forEach(function (sr) {
        const color = sr.color || '#0E7C86';
        const data = sr.data;

        // 渐变填充
        if (sr.fill) {
          const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
          grad.addColorStop(0, alpha(color, 0.2));
          grad.addColorStop(1, alpha(color, 0.01));
          ctx.save();
          ctx.beginPath();
          let begun = false;
          let lastX = padL;
          for (let i = 0; i < data.length; i++) {
            if (!isNum(data[i])) continue;
            const x = xOf(i);
            const y = yOf(data[i]);
            if (!begun) { ctx.moveTo(x, y); begun = true; } else ctx.lineTo(x, y);
            lastX = x;
          }
          if (begun) {
            ctx.lineTo(lastX, padT + plotH);
            ctx.lineTo(xOf(0), padT + plotH);
            ctx.closePath();
            ctx.fillStyle = grad;
            ctx.fill();
          }
          ctx.restore();
        }

        ctx.save();
        ctx.beginPath();
        ctx.lineWidth = sr.width || 2;
        ctx.strokeStyle = color;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        if (sr.dashed) ctx.setLineDash([5, 4]);
        let moved = false;
        for (let i = 0; i < data.length; i++) {
          if (!isNum(data[i])) { moved = false; continue; }
          const x = xOf(i);
          const y = yOf(data[i]);
          if (!moved) { ctx.moveTo(x, y); moved = true; } else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      });

      // ---- x 轴标签 ----
      const labels = o.xLabels || [];
      if (labels.length) {
        ctx.save();
        ctx.font = '9.5px ' + FONT;
        ctx.fillStyle = INK3;
        ctx.textBaseline = 'top';

        // 按实际文字宽度决定标签密度，避免相邻标签重叠
        let maxTextW = 0;
        for (let i = 0; i < labels.length; i++) {
          const t = labels[i];
          if (!t) continue;
          maxTextW = Math.max(maxTextW, ctx.measureText(t).width);
        }
        const gapMin = Math.max(40, maxTextW + 24);
        const step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(plotW / gapMin))));

        for (let i = 0; i < n; i += step) {
          const txt = labels[i];
          if (!txt) continue;
          const x = xOf(i);
          ctx.textAlign = i === 0 ? 'left' : i + step >= n ? 'right' : 'center';
          ctx.fillText(txt, x, padT + plotH + 7);
        }
        ctx.restore();
      }

      // ---- 十字准星 ----
      if (s.hover >= 0 && s.hover < n) {
        const hx = xOf(s.hover);
        ctx.save();
        ctx.beginPath();
        ctx.strokeStyle = 'rgba(15,32,39,0.22)';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.moveTo(hx, padT);
        ctx.lineTo(hx, padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        series.forEach(function (sr) {
          const v = sr.data[s.hover];
          if (!isNum(v)) return;
          ctx.beginPath();
          ctx.fillStyle = '#fff';
          ctx.strokeStyle = sr.color || '#0E7C86';
          ctx.lineWidth = 2;
          ctx.arc(hx, yOf(v), 3.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        });
        ctx.restore();
      }
    };

    bindHover(st);
    drawNow(st);
    return st;
  }

  /** 绑定十字准星交互（指针 / 触摸） */
  function bindHover(st) {
    if (st.bound) return;
    st.bound = true;
    const cv = st.cv;
    const tip = st.tip;

    function locate(clientX) {
      const geo = st.geo;
      if (!geo || geo.n < 1) return -1;
      const rect = cv.getBoundingClientRect();
      const x = clientX - rect.left;
      if (x < geo.padL - 12 || x > geo.padL + geo.plotW + 12) return -1;
      if (geo.n === 1) return 0;
      const t = (x - geo.padL) / geo.plotW;
      const idx = Math.round(t * (geo.n - 1));
      return Math.max(0, Math.min(geo.n - 1, idx));
    }

    function show(clientX, clientY) {
      const geo = st.geo;
      const o = st.opts || {};
      if (!geo) return;
      const idx = locate(clientX);
      if (idx < 0) return hide();
      st.hover = idx;
      drawNow(st);

      const rows = [];
      if (o.tipTitle && o.tipTitle(idx)) {
        rows.push('<b>' + o.tipTitle(idx) + '</b>');
      }
      (o.series || []).forEach(function (sr) {
        if (!sr || !Array.isArray(sr.data)) return;
        if (!isNum(sr.data[idx])) return;
        rows.push(
          '<span class="aw-tip-row"><i class="aw-tip-sw" style="background:' + (sr.color || '#0E7C86') + '"></i>' +
          '<span>' + (sr.name || '') + '</span>' +
          '<span style="margin-left:auto;font-weight:600">' + fmt(sr.data[idx], sr.decimals) + (sr.unit || '') + '</span></span>'
        );
      });
      if (o.tipExtra) {
        const extra = o.tipExtra(idx);
        if (extra) rows.push(extra);
      }
      if (!rows.length) return hide();

      tip.innerHTML = rows.join('');
      tip.classList.add('is-on');

      const rect = cv.getBoundingClientRect();
      const px = Math.max(58, Math.min(rect.width - 58, geo.xOf(idx)));
      const py = Math.max(48, Math.min(rect.height - 8, clientY - rect.top - 10));
      tip.style.left = px + 'px';
      tip.style.top = py + 'px';
    }

    function hide() {
      st.hover = -1;
      tip.classList.remove('is-on');
      drawNow(st);
    }

    cv.addEventListener('pointermove', function (ev) {
      show(ev.clientX, ev.clientY);
    });
    cv.addEventListener('pointerdown', function (ev) {
      show(ev.clientX, ev.clientY);
    });
    cv.addEventListener('pointerleave', hide);
    cv.addEventListener('pointercancel', hide);
  }

  /* ================================================================ */
  /* 2. 条形图（特征重要性）                                           */
  /* ================================================================ */

  function barChart(el, opts) {
    const st = ensure(el);
    st.opts = opts || {};
    st.render = function (w, h, ctx, s) {
      const o = s.opts || {};
      const items = (o.items || []).filter(function (it) {
        return it && isNum(it.value);
      });
      if (!items.length) {
        drawEmpty(ctx, w, h);
        return;
      }

      const padL = 6;
      const padR = 44;
      const padT = 6;
      const padB = 6;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      if (plotW <= 20) {
        drawEmpty(ctx, w, h);
        return;
      }

      const maxV = Math.max.apply(null, items.map(function (it) { return Math.abs(it.value); })) || 1;
      const rowH = plotH / items.length;
      const barH = Math.max(6, Math.min(16, rowH - 8));
      const labelW = Math.min(96, Math.max(56, plotW * 0.32));

      items.forEach(function (it, i) {
        const y = padT + i * rowH + (rowH - barH) / 2;
        const trackX = padL;
        const trackW = plotW - labelW - 6;
        const ratio = Math.max(0.012, Math.abs(it.value) / maxV);

        // 轨道
        ctx.beginPath();
        roundRect(ctx, trackX, y, trackW, barH, barH / 2);
        ctx.fillStyle = 'rgba(15,32,39,0.05)';
        ctx.fill();

        // 数值条
        ctx.beginPath();
        roundRect(ctx, trackX, y, Math.max(3, trackW * ratio), barH, barH / 2);
        ctx.fillStyle = it.color || 'rgba(14,124,134,0.82)';
        ctx.fill();

        // 标签（条形右侧）
        ctx.font = '10px ' + FONT;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = INK2;
        ctx.fillText(it.label, trackX + trackW + 6, padT + i * rowH + rowH / 2, labelW - 4);

        // 数值（条内或条尾）
        if (o.showValue !== false) {
          ctx.textAlign = 'right';
          ctx.fillStyle = 'rgba(255,255,255,0.95)';
          const inside = trackW * ratio > 34;
          if (inside) {
            ctx.fillText(fmt(it.value, 1) + (o.unit || ''), trackX + trackW * ratio - 6, padT + i * rowH + rowH / 2);
          } else {
            ctx.fillStyle = INK;
            ctx.textAlign = 'left';
            ctx.fillText(fmt(it.value, 1) + (o.unit || ''), trackX + Math.max(3, trackW * ratio) + 4, padT + i * rowH + rowH / 2);
          }
        }
      });
    };
    drawNow(st);
    return st;
  }

  /* ================================================================ */
  /* 3. 散点图（预测 vs 实测）                                         */
  /* ================================================================ */

  function scatter(el, opts) {
    const st = ensure(el);
    st.opts = opts || {};
    st.render = function (w, h, ctx, s) {
      const o = s.opts || {};
      const pts = (o.points || []).filter(function (p) {
        return p && isNum(p.x) && isNum(p.y);
      });
      if (!pts.length) {
        drawEmpty(ctx, w, h);
        return;
      }

      const padL = 34;
      const padR = 12;
      const padT = 22;
      const padB = 26;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      if (plotW <= 20 || plotH <= 20) {
        drawEmpty(ctx, w, h);
        return;
      }

      const all = [];
      pts.forEach(function (p) { all.push(p.x); all.push(p.y); });
      let lo = Math.min.apply(null, all);
      let hi = Math.max.apply(null, all);
      if (hi - lo < 1e-6) { lo -= 1; hi += 1; }
      const step = niceStep(hi - lo, 4);
      lo = Math.floor((lo - (hi - lo) * 0.08) / step) * step;
      hi = Math.ceil((hi + (hi - lo) * 0.08) / step) * step;
      if (hi - lo < 1e-6) hi = lo + step;

      const xOf = function (v) { return padL + ((v - lo) / (hi - lo)) * plotW; };
      const yOf = function (v) { return padT + plotH - ((v - lo) / (hi - lo)) * plotH; };

      // 网格
      ctx.save();
      ctx.font = '9px ' + FONT;
      ctx.fillStyle = INK3;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let v = lo; v <= hi + step * 0.5; v += step) {
        const y = yOf(v);
        ctx.beginPath();
        ctx.strokeStyle = GRID;
        ctx.lineWidth = 1;
        ctx.moveTo(padL, Math.round(y) + 0.5);
        ctx.lineTo(padL + plotW, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.fillText(fmt(v, step < 1 ? 1 : 0), padL - 5, y);
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (let v = lo; v <= hi + step * 0.5; v += step) {
        const x = xOf(v);
        ctx.fillText(fmt(v, step < 1 ? 1 : 0), x, padT + plotH + 6);
      }
      ctx.restore();

      // y = x 参考线
      if (o.idealLine !== false) {
        ctx.save();
        ctx.beginPath();
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = 'rgba(47,128,237,0.55)';
        ctx.lineWidth = 1.2;
        ctx.moveTo(xOf(lo), yOf(lo));
        ctx.lineTo(xOf(hi), yOf(hi));
        ctx.stroke();
        ctx.restore();
      }

      // 散点
      const color = o.color || '#0E7C86';
      pts.forEach(function (p) {
        ctx.beginPath();
        ctx.fillStyle = alpha(color, 0.62);
        ctx.arc(xOf(p.x), yOf(p.y), 3.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.strokeStyle = 'rgba(255,255,255,0.85)';
        ctx.lineWidth = 0.8;
        ctx.arc(xOf(p.x), yOf(p.y), 3.4, 0, Math.PI * 2);
        ctx.stroke();
      });

      // 轴标题
      ctx.save();
      ctx.font = '9px ' + FONT;
      ctx.fillStyle = INK3;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText(o.xLabel || '实测', padL + plotW, h - 1);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(o.yLabel || '预测', 1, 2);
      ctx.restore();
    };
    drawNow(st);
    return st;
  }

  /* ================================================================ */
  /* 4. 半环仪表盘（AQI）                                              */
  /* ================================================================ */
  /* 设计要点（读起来要像"仪表"而不是进度条）：
   *   · 6 段等宽离散色块（每档占弧长 1/6，段间留 1.75° 白缝），六档视觉权重一致
   *   · 刻度线落在六档分割边界上（0/50/100/150/200/300/500）+ 弧两端 0 / 500 标注
   *   · 当前档位满色加粗，其余 0.9 透明度，既突出读数又不把颜色压成灰淡粉彩
   *   · 深色细指针（不跟随等级色，避免与弧糊在一起）+ 针尖圆点 + 圆心轴
   *   · "AQI" caption 居中置于弧下方，与两端标注同一基线
   *   · 指针 200ms 入场旋转，尊重 prefers-reduced-motion
   */

  const GAUGE_LEVELS = [
    { max: 50, color: '#00A65A' },
    { max: 100, color: '#E8B100' },
    { max: 150, color: '#FF8A00' },
    { max: 200, color: '#E03131' },
    { max: 300, color: '#9B1B7A' },
    { max: 500, color: '#7E0023' }
  ];

  function gauge(el, opts) {
    const st = ensure(el);
    st.opts = opts || {};
    st.gaugeProgress = 0;

    if (st.gaugeRaf) {
      cancelAnimationFrame(st.gaugeRaf);
      st.gaugeRaf = 0;
    }

    st.render = function (w, h, ctx, s) {
      const o = s.opts || {};
      const max = o.max || 500;
      const val = isNum(o.value) ? Math.max(0, Math.min(max, o.value)) : 0;
      const prog = isNum(s.gaugeProgress) ? s.gaugeProgress : 1; // 入场动画进度 0~1

      const levels = o.levels && o.levels.length ? o.levels : GAUGE_LEVELS;
      const n = levels.length;
      // 半径按容器宽/高双约束取（并给刻度线外伸的 3px 留余量），描边宽度跟着半径走
      const r = Math.max(26, Math.min(w * 0.46, w / 2 - 10, h * 0.72, 74));
      const lw = Math.max(7, Math.min(13, r * 0.175));
      const cx = w / 2;
      // 圆心高度：下方无条件留出 18px 给「0 / 500 / AQI」标注行，上方也不越界
      const cy = Math.min(h - lw / 2 - 18, r + lw / 2 + 14);

      const start = Math.PI;
      const span = Math.PI;
      const bw = span / n;                // 6 段等宽，每段 30°
      const gap = (1.75 * Math.PI) / 180; // 段间留 1.75° 白缝，让六档边界一眼可辨

      // 值 → 弧上归一化位置（0~1）：先定位所属等级段，再在段内线性插值，最后按等宽换算
      // 这样每个档位在弧上占同样的视觉长度（六档一样粗），指针在档位内部平滑移动。
      const posOf = function (v) {
        let lo = 0;
        for (let i = 0; i < n; i++) {
          const hi = Math.min(max, levels[i].max);
          if (v <= hi) return (i + (v - lo) / Math.max(1e-6, hi - lo)) / n;
          lo = hi;
        }
        return 1;
      };
      const angOf = function (v) {
        return start + posOf(v) * span;
      };

      ctx.save();

      // ---- 底轨 ----
      ctx.beginPath();
      ctx.lineWidth = lw;
      ctx.lineCap = 'butt';
      ctx.strokeStyle = 'rgba(15,32,39,0.055)';
      ctx.arc(cx, cy, r, start, start + span);
      ctx.stroke();

      // ---- 6 段离散等级色（等宽）----
      // 当前值所属等级段：满色 + 加粗强调；其余段 0.9 透明度弱化，但色相依然清晰可辨
      let curIdx = 0;
      for (let i = 0; i < n; i++) {
        curIdx = i;
        if (val <= levels[i].max) break;
      }

      for (let i = 0; i < n; i++) {
        const a0 = start + i * bw + gap / 2;
        const a1 = start + (i + 1) * bw - gap / 2;
        if (a1 <= a0) continue;
        ctx.beginPath();
        ctx.globalAlpha = i === curIdx ? 1 : 0.9;
        ctx.lineWidth = i === curIdx ? lw * 1.15 : lw;
        ctx.lineCap = 'butt';
        ctx.strokeStyle = levels[i].color;
        ctx.arc(cx, cy, r, a0, a1);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // ---- 刻度线：只画 5 条内部分段边界 ----
      // 等宽分段下 0/100/200/300/500 已不再对应分段边界，同时画数值刻度会和边界刻度打架；
      // 因此刻度只表示"档位分界"，量程端点仍由下方 0 / 500 两个标注表示。
      ctx.strokeStyle = 'rgba(15,32,39,0.34)';
      ctx.lineWidth = 1.4;
      for (let k = 1; k < n; k++) {
        const a = start + k * bw;
        const rIn = r - lw / 2 - 3;
        const rOut = r + lw / 2 + 3;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * rIn, cy + Math.sin(a) * rIn);
        ctx.lineTo(cx + Math.cos(a) * rOut, cy + Math.sin(a) * rOut);
        ctx.stroke();
      }

      // ---- 端点标注 + caption（同一基线）----
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '9px ' + FONT;
      ctx.fillStyle = INK3;
      ctx.fillText('0', cx - r + 2, cy + 13);
      ctx.fillText('500', cx + r - 2, cy + 13);

      ctx.save();
      try { ctx.letterSpacing = '1px'; } catch (e1) { /* 旧浏览器忽略 */ }
      ctx.font = '600 10px ' + FONT;
      ctx.fillStyle = INK3;
      ctx.fillText(o.label || 'AQI', cx, cy + 13);
      try { ctx.letterSpacing = '0px'; } catch (e2) { /* 旧浏览器忽略 */ }
      ctx.restore();

      // ---- 指针（入场旋转 + 针尖圆点）----
      const a = angOf(val * prog);
      const tipR = r - lw / 2 + 1;   // 针尖顶到等级环内缘，读数一目了然
      const nx = cx + Math.cos(a) * tipR;
      const ny = cy + Math.sin(a) * tipR;

      ctx.beginPath();
      ctx.strokeStyle = INK;
      ctx.lineWidth = 1.8;
      ctx.lineCap = 'round';
      ctx.moveTo(cx, cy);
      ctx.lineTo(nx, ny);
      ctx.stroke();

      ctx.beginPath();
      ctx.fillStyle = INK;
      ctx.arc(cx, cy, 3, 0, Math.PI * 2);
      ctx.fill();

      ctx.beginPath();
      ctx.fillStyle = INK;
      ctx.arc(nx, ny, 3.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 1.2;
      ctx.arc(nx, ny, 3.4, 0, Math.PI * 2);
      ctx.stroke();

      ctx.restore();
    };

    // ---- 入场动画：指针从 0 扫到目标值（200ms）----
    const reduced =
      typeof global.matchMedia === 'function' &&
      global.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reduced) {
      st.gaugeProgress = 1;
      drawNow(st);
    } else {
      const t0 = Date.now();
      const dur = 200;
      const step = function () {
        const p = Math.min(1, (Date.now() - t0) / dur);
        st.gaugeProgress = 1 - Math.pow(1 - p, 3);
        drawNow(st);
        if (p < 1) st.gaugeRaf = requestAnimationFrame(step);
      };
      drawNow(st);
      st.gaugeRaf = requestAnimationFrame(step);
    }

    return st;
  }

  /* ---------------------------- 销毁 ---------------------------- */

  function dispose(el) {
    const st = REG.get(el);
    if (!st) return;
    if (st.ro) st.ro.disconnect();
    if (st.gaugeRaf) cancelAnimationFrame(st.gaugeRaf);
    REG.delete(el);
  }

  function disposeAll() {
    // WeakMap 不可遍历，由调用方显式 dispose；此处提供空实现以兼容
  }

  global.AWCharts = {
    lineChart: lineChart,
    barChart: barChart,
    scatter: scatter,
    gauge: gauge,
    dispose: dispose,
    disposeAll: disposeAll,
    colors: { INK: INK, INK2: INK2, INK3: INK3 }
  };
})(window);

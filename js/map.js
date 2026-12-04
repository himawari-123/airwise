/* ==========================================================================
 * 风信 AirWise · map.js —— SVG 校园平面示意图 + 监测点气泡
 * --------------------------------------------------------------------------
 * 纯 SVG 手绘（图纸感浅色风格）：
 *   · 底图网格 → 道路中心线 → 镜湖水域 → 建筑块 → 监测点气泡
 *   · 气泡半径映射污染物浓度，填色映射 AQI 等级，带柔和外发光与呼吸动画
 *   · 点击 / 悬停气泡弹出浮层卡片
 *
 * 导出：AWMap.render(el, opts)
 * ========================================================================== */
(function (global) {
  'use strict';

  const D = global.AW_DATA;

  const MAP_W = 1000;
  const MAP_H = 700;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  /** 归一化坐标 → viewBox 坐标 */
  function px(x) { return x * MAP_W; }
  function py(y) { return y * MAP_H; }

  /* ---------------------------- 底图 ---------------------------- */

  function gridMarkup() {
    let out = '<g class="aw-map-grid" stroke="rgba(14,124,134,0.055)" stroke-width="1">';
    for (let x = 0; x <= MAP_W; x += 50) {
      out += '<line x1="' + x + '" y1="0" x2="' + x + '" y2="' + MAP_H + '"/>';
    }
    for (let y = 0; y <= MAP_H; y += 50) {
      out += '<line x1="0" y1="' + y + '" x2="' + MAP_W + '" y2="' + y + '"/>';
    }
    out += '</g>';
    return out;
  }

  function roadsMarkup(campus) {
    const roads = campus.roads || [];
    let out = '<g class="aw-map-roads">';
    roads.forEach(function (r) {
      const pts = (r.points || []).map(function (p) {
        return px(p[0]).toFixed(1) + ',' + py(p[1]).toFixed(1);
      }).join(' ');
      if (!pts) return;
      out += '<polyline points="' + pts + '" fill="none" stroke="#E3EDF2" stroke-width="' + (r.width || 14) + '" stroke-linecap="round" stroke-linejoin="round"/>';
    });
    // 道路中心虚线（图纸感）
    roads.forEach(function (r) {
      const pts = (r.points || []).map(function (p) {
        return px(p[0]).toFixed(1) + ',' + py(p[1]).toFixed(1);
      }).join(' ');
      if (!pts) return;
      out += '<polyline points="' + pts + '" fill="none" stroke="rgba(255,255,255,0.85)" stroke-width="1.2" stroke-dasharray="7 7" stroke-linecap="round"/>';
    });
    out += '</g>';
    return out;
  }

  function waterMarkup(campus) {
    const w = campus.water || [];
    if (!w.length) return '';
    const pts = w.map(function (p) {
      return px(p[0]).toFixed(1) + ',' + py(p[1]).toFixed(1);
    }).join(' ');
    return (
      '<g class="aw-map-water">' +
      '<polygon points="' + pts + '" fill="#DCF0F6" stroke="#B7DDE7" stroke-width="1.4"/>' +
      '<polygon points="' + pts + '" fill="url(#awWaterGrad)"/>' +
      '<text x="' + px(0.290) + '" y="' + py(0.695) + '" text-anchor="middle" font-size="12" fill="#5E9AAB" letter-spacing="2">镜 湖</text>' +
      '</g>'
    );
  }

  function buildingsMarkup(campus) {
    const list = campus.buildings || [];
    let out = '<g class="aw-map-buildings">';
    list.forEach(function (b) {
      const x = px(b.x);
      const y = py(b.y);
      const w = px(b.w);
      const h = py(b.h);
      const isHall = b.type === 'gate';
      out +=
        '<g class="aw-bld">' +
        '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="7" ' +
        'fill="' + (isHall ? '#E6F1F5' : 'url(#awBldGrad)') + '" stroke="#AECFD9" stroke-width="1.4"/>' +
        '<text x="' + (x + w / 2).toFixed(1) + '" y="' + (y + h / 2 + 4.5).toFixed(1) + '" text-anchor="middle" font-size="12" ' +
        'fill="#557A85" letter-spacing="0.4">' + esc(b.name) + '</text>' +
        '</g>';
    });
    out += '</g>';
    return out;
  }

  /* ---------------------------- 气泡 ---------------------------- */

  /** 气泡本体（圆 + 呼吸光晕），label 单独一层以免被相邻气泡遮挡 */
  function bubbleMarkup(st, info, r, active) {
    const cx = px(st.x).toFixed(1);
    const cy = py(st.y).toFixed(1);
    const color = info.color;
    return (
      '<g class="aw-bubble' + (active ? ' is-active' : '') + '" data-sid="' + esc(st.id) + '" ' +
      'transform="translate(' + cx + ',' + cy + ')" role="button" tabindex="0" ' +
      'aria-label="' + esc(st.name + ' AQI ' + info.aqi) + '">' +
      '<circle class="aw-bubble-halo" r="' + (r * 1.45).toFixed(1) + '" fill="' + color + '" opacity="0.22" filter="url(#awGlow)"/>' +
      '<circle class="aw-bubble-core" r="' + r.toFixed(1) + '" fill="' + color + '" fill-opacity="0.96" ' +
      'stroke="#FFFFFF" stroke-width="2.6"/>' +
      '<text text-anchor="middle" y="' + (r * 0.36).toFixed(1) + '" font-size="' + (r > 21 ? 13 : 11.5) + '" ' +
      'font-weight="700" fill="' + (info.ink || '#FFFFFF') + '" style="pointer-events:none">' + info.aqi + '</text>' +
      '</g>'
    );
  }

  /** 站名标签层（在所有气泡之上统一绘制） */
  function labelMarkup(st, r) {
    const cx = px(st.x);
    const cy = py(st.y);
    return (
      '<text x="' + cx.toFixed(1) + '" y="' + (cy + r + 14).toFixed(1) + '" text-anchor="middle" font-size="11.5" ' +
      'fill="#1F3B44" stroke="rgba(255,255,255,0.92)" stroke-width="3.4" paint-order="stroke" ' +
      'style="pointer-events:none">' + esc(st.name) + '</text>'
    );
  }

  /* ---------------------------- 渲染 ---------------------------- */

  /**
   * @param {HTMLElement} el 容器
   * @param {object} opts
   *   { campus, stations, values: {sid: {aqi, pm25, primary, level}}, metricLabel, activeId, onSelect }
   */
  function render(el, opts) {
    const o = opts || {};
    const campus = o.campus || (D && D.campus);
    const stations = o.stations || (D && D.stations) || [];
    const values = o.values || {};
    const activeId = o.activeId;
    const metric = o.metric || 'pm25';

    if (!el || !campus || !stations.length) return;

    // ---- 浓度 → 半径映射 ----
    const metricVals = stations.map(function (s) {
      const v = values[s.id] || {};
      const raw = metric === 'aqi' ? v.aqi : v.pm25;
      return isFinite(raw) ? raw : 0;
    });
    const vMin = Math.min.apply(null, metricVals);
    const vMax = Math.max.apply(null, metricVals);

    el.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'aw-map-wrap';

    const rect = el.getBoundingClientRect();
    const svgW = Math.max(320, Math.round(rect.width || 640));
    const svgH = Math.round((svgW * MAP_H) / MAP_W);

    let svg = '';
    svg += '<svg class="aw-map-svg" viewBox="0 0 ' + MAP_W + ' ' + MAP_H + '" width="' + svgW + '" height="' + svgH + '" role="img" aria-label="校园监测点分布示意图">';
    svg += '<defs>';
    svg += '<linearGradient id="awBldGrad" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0" stop-color="#F2FAFC"/><stop offset="1" stop-color="#E4F3F7"/></linearGradient>';
    svg += '<linearGradient id="awWaterGrad" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0" stop-color="rgba(160,215,230,0.45)"/><stop offset="1" stop-color="rgba(120,190,210,0.62)"/></linearGradient>';
    svg += '<filter id="awGlow" x="-80%" y="-80%" width="260%" height="260%">' +
      '<feGaussianBlur stdDeviation="7" result="blur"/>' +
      '<feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter>';
    svg += '</defs>';
    svg += '<rect width="' + MAP_W + '" height="' + MAP_H + '" fill="#FBFDFF"/>';
    svg += gridMarkup();
    svg += roadsMarkup(campus);
    svg += waterMarkup(campus);
    svg += buildingsMarkup(campus);

    // 指北针
    svg += '<g transform="translate(' + (MAP_W - 46) + ',44)" opacity="0.55">' +
      '<circle r="16" fill="none" stroke="#B7DDE7" stroke-width="1.2"/>' +
      '<path d="M0,-10 L4,4 L0,1 L-4,4 Z" fill="#0E7C86"/>' +
      '<text y="-22" text-anchor="middle" font-size="9" fill="#8A9BA3">N</text></g>';

    // 气泡
    let labels = '';
    svg += '<g class="aw-bubbles">';
    stations.forEach(function (st) {
      const v = values[st.id] || {};
      const raw = metric === 'aqi' ? v.aqi : v.pm25;
      const t = vMax > vMin ? clamp((raw - vMin) / (vMax - vMin), 0, 1) : 0.5;
      const r = 11 + t * 14;
      const info = {
        aqi: v.aqi != null ? v.aqi : 0,
        color: (v.level && v.level.color) || '#0E7C86',
        ink: (v.level && v.level.ink) || '#FFFFFF'
      };
      svg += bubbleMarkup(st, info, r, st.id === activeId);
      labels += labelMarkup(st, r);
    });
    svg += '</g>';
    svg += '<g class="aw-bubble-labels">' + labels + '</g>';
    svg += '</svg>';

    wrap.innerHTML = svg;

    // ---- 图例 ----
    const levels = (D && D.levels) || [];
    let legend = '<div class="aw-map-legend">';
    levels.forEach(function (lv) {
      legend += '<i class="aw-lv-sw" style="background:' + lv.color + '"></i><span>' + esc(lv.label) + '</span>';
    });
    legend += '</div>';
    wrap.insertAdjacentHTML('beforeend', legend);

    // ---- 浮层卡片 ----
    const tip = document.createElement('div');
    tip.className = 'aw-map-tip';
    wrap.appendChild(tip);

    el.appendChild(wrap);

    // ---- 交互 ----
    const svgEl = wrap.querySelector('.aw-map-svg');
    const bubbles = wrap.querySelectorAll('.aw-bubble');

    function placeTip(stEl, st) {
      const tf = stEl.getAttribute('transform') || '';
      const m = tf.match(/translate\(([-\d.]+),([-\d.]+)\)/);
      if (!m) return;
      const bx = parseFloat(m[1]);
      const by = parseFloat(m[2]);
      const r2 = svgEl.getBoundingClientRect();
      const sx = r2.width / MAP_W;
      const sy = r2.height / MAP_H;

      const v = values[st.id] || {};
      const lv = v.level || { label: '—', color: '#0E7C86' };
      const primaryName = v.primary ? (D.pollutantOf(v.primary).name) : '—';

      tip.innerHTML =
        '<h4><i style="width:7px;height:7px;border-radius:50%;background:' + lv.color + ';display:inline-block"></i>' +
        esc(st.name) + '</h4>' +
        '<dl>' +
        '<dt>AQI</dt><dd style="color:' + lv.color + '">' + (v.aqi != null ? v.aqi : '—') + ' · ' + esc(lv.label) + '</dd>' +
        '<dt>PM2.5</dt><dd>' + (v.pm25 != null ? v.pm25.toFixed(1) : '—') + ' μg/m³</dd>' +
        '<dt>首要污染物</dt><dd>' + esc(primaryName) + '</dd>' +
        '</dl>' +
        '<p>' + esc(st.trait) + '</p>';

      tip.style.left = (bx * sx) + 'px';
      tip.style.top = (by * sy) + 'px';
      // 靠近上边缘时把卡片翻到气泡下方，避免被容器裁切
      tip.classList.toggle('is-below', by * sy < 128);
      tip.classList.add('is-on');
    }

    bubbles.forEach(function (b) {
      const sid = b.getAttribute('data-sid');
      const st = stations.filter(function (s) { return s.id === sid; })[0];
      if (!st) return;

      b.addEventListener('pointerenter', function () { placeTip(b, st); });
      b.addEventListener('focus', function () { placeTip(b, st); });
      b.addEventListener('pointerleave', function () { tip.classList.remove('is-on'); });
      b.addEventListener('blur', function () { tip.classList.remove('is-on'); });
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (typeof o.onSelect === 'function') o.onSelect(st.id);
      });
      b.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          if (typeof o.onSelect === 'function') o.onSelect(st.id);
        }
      });
    });

    // 点击空白处收起卡片
    wrap.addEventListener('click', function () { tip.classList.remove('is-on'); });
  }

  global.AWMap = {
    render: render,
    MAP_W: MAP_W,
    MAP_H: MAP_H
  };
})(window);

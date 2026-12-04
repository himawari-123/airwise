/* ==========================================================================
 * 风信 AirWise · data.js —— 数据合成层
 * --------------------------------------------------------------------------
 * 设计原则
 *   1) 确定性可复现：所有随机数来自 mulberry32（seed = 20261203），
 *      不使用 Math.random，因此每次刷新得到完全相同的数据，便于答辩复现。
 *   2) 机理可信：PM2.5 采用「基准 × 日变化 × 周末 × 风速稀释 × 湿度吸湿增长
 *      + 站点偏移 + 高斯噪声」的参数化模型，O3 与日照正相关、与 NO2 负相关。
 *   3) AQI 严格按 HJ 633-2012《环境空气质量指数(AQI)技术规定》的 IAQI
 *      分段线性公式与 GB 3095-2012 的浓度限值断点计算。
 *
 * 时间轴：96h 逐小时历史（含当前时刻）+ 24h 未来真值（仅用于曲线复核）
 * ========================================================================== */
(function (global) {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* 1. 基础工具                                                         */
  /* ------------------------------------------------------------------ */

  const SEED = 20261203;
  const HIST = 96;          // 历史小时数
  const FUT = 24;           // 未来小时数
  const TOTAL = HIST + FUT; // 120
  const HOUR_MS = 3600 * 1000;

  // 当前时刻 = 2026-12-03 20:00 (UTC+8) —— 用 UTC 毫秒表示，与时区无关
  const NOW_MS = Date.UTC(2026, 11, 3, 12, 0, 0);

  const pad2 = (n) => (n < 10 ? '0' + n : '' + n);
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const round1 = (v) => Math.round(v * 10) / 10;
  const round2 = (v) => Math.round(v * 100) / 100;
  const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);

  /** mulberry32：32 位确定性伪随机数发生器，周期 2^32 */
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Box-Muller 变换：由均匀分布得到标准正态分布 */
  function makeGauss(rnd) {
    return function () {
      let u = 0;
      let v = 0;
      while (u === 0) u = rnd();
      v = rnd();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
  }

  /** 北京时间 ISO 字符串（显式 +08:00，避免用户时区影响展示） */
  function isoBJ(ms) {
    const d = new Date(ms + 8 * HOUR_MS);
    return (
      d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) +
      'T' + pad2(d.getUTCHours()) + ':00:00+08:00'
    );
  }

  /* ------------------------------------------------------------------ */
  /* 2. 时间轴                                                           */
  /* ------------------------------------------------------------------ */

  const times = [];
  for (let i = 0; i < TOTAL; i++) {
    times.push(isoBJ(NOW_MS + (i - (HIST - 1)) * HOUR_MS));
  }

  /** 从 ISO 字符串取北京时的小时数（0-23），不依赖本地时区 */
  function hourOf(iso) {
    return parseInt(iso.slice(11, 13), 10);
  }

  /** 从 ISO 字符串取星期（0=周日），不依赖本地时区 */
  function weekdayOf(iso) {
    const ms = Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10), 12);
    return new Date(ms).getUTCDay();
  }

  /** "12/03 20:00" */
  function labelOf(iso) {
    return iso.slice(5, 7) + '/' + iso.slice(8, 10) + ' ' + iso.slice(11, 13) + ':00';
  }

  /** "20:00" */
  function timeLabelOf(iso) {
    return iso.slice(11, 16);
  }

  /** "12-03 周四" */
  function dayLabelOf(iso) {
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return iso.slice(5, 10) + ' ' + names[weekdayOf(iso)];
  }

  /* ------------------------------------------------------------------ */
  /* 3. AQI 计算（HJ 633-2012）                                          */
  /* ------------------------------------------------------------------ */
  /* IAQI 分段线性公式：
   *   IAQI = (IAQI_hi - IAQI_lo) / (BP_hi - BP_lo) * (C - BP_lo) + IAQI_lo
   * AQI = max(IAQI_i)，首要污染物 = 该项（AQI ≤ 50 时无首要污染物）
   *
   * 断点表（GB 3095-2012 浓度限值）：
   *   IAQI        0    50    100   150   200   300   400   500
   *   PM2.5(24h)  0    35    75    115   150   250   350   500   μg/m³
   *   PM10(24h)   0    50    150   250   350   420   500   600   μg/m³
   *   O3(1h)      0    160   200   300   400   800   1000  1200  μg/m³
   *   NO2(24h)    0    40    80    180   280   565   750   940   μg/m³
   *   SO2(24h)    0    50    150   475   800   1600  2100  2620  μg/m³
   *   CO(24h)     0    2     4     14    24    36    48    60    mg/m³
   * 注：本站为逐小时数据，O3 采用 1 小时浓度断点（GB 3095 O3-1h 限值）。
   */
  const IAQI_LEVELS = [0, 50, 100, 150, 200, 300, 400, 500];

  const BREAKPOINTS = {
    pm25: [0, 35, 75, 115, 150, 250, 350, 500],
    pm10: [0, 50, 150, 250, 350, 420, 500, 600],
    o3: [0, 160, 200, 300, 400, 800, 1000, 1200],
    no2: [0, 40, 80, 180, 280, 565, 750, 940],
    so2: [0, 50, 150, 475, 800, 1600, 2100, 2620],
    co: [0, 2, 4, 14, 24, 36, 48, 60]
  };

  const POLLUTANTS = [
    { key: 'pm25', name: 'PM2.5', cn: '细颗粒物', unit: 'μg/m³', decimals: 1 },
    { key: 'pm10', name: 'PM10', cn: '可吸入颗粒物', unit: 'μg/m³', decimals: 1 },
    { key: 'o3', name: 'O₃', cn: '臭氧', unit: 'μg/m³', decimals: 1 },
    { key: 'no2', name: 'NO₂', cn: '二氧化氮', unit: 'μg/m³', decimals: 1 },
    { key: 'so2', name: 'SO₂', cn: '二氧化硫', unit: 'μg/m³', decimals: 1 },
    { key: 'co', name: 'CO', cn: '一氧化碳', unit: 'mg/m³', decimals: 2 }
  ];

  /** 单污染物 IAQI */
  function iaqiOf(key, c) {
    const bp = BREAKPOINTS[key];
    if (!bp || !isFinite(c) || c <= 0) return 0;
    for (let i = 1; i < bp.length; i++) {
      if (c <= bp[i]) {
        const lo = bp[i - 1];
        const hi = bp[i];
        const ilo = IAQI_LEVELS[i - 1];
        const ihi = IAQI_LEVELS[i];
        const v = ((ihi - ilo) / (hi - lo)) * (c - lo) + ilo;
        return Math.max(0, Math.min(500, Math.round(v)));
      }
    }
    return 500;
  }

  /** 由六项浓度计算 AQI / 首要污染物 / 各项 IAQI */
  function aqiOf(poll) {
    const iaqi = {};
    let maxV = -1;
    let primary = null;
    for (let i = 0; i < POLLUTANTS.length; i++) {
      const k = POLLUTANTS[i].key;
      const v = iaqiOf(k, poll[k]);
      iaqi[k] = v;
      if (v > maxV) {
        maxV = v;
        primary = k;
      }
    }
    const aqi = Math.max(0, Math.min(500, Math.round(maxV)));
    return {
      aqi: aqi,
      primary: aqi > 50 ? primary : null,
      iaqi: iaqi
    };
  }

  /** 等级定义（中国标准色系，色彩取自 HJ 633-2012 附录） */
  const LEVELS = [
    { key: 'you', label: '优', color: '#00A65A', ink: '#03291A', max: 50, advice: '空气质量令人满意，基本无空气污染' },
    { key: 'liang', label: '良', color: '#E8B100', ink: '#3A2A00', max: 100, advice: '空气质量可接受，极少数异常敏感人群应减少户外活动' },
    { key: 'qingdu', label: '轻度污染', color: '#FF8A00', ink: '#3F1D00', max: 150, advice: '易感人群症状轻度加剧，健康人群可能出现刺激症状' },
    { key: 'zhongdu', label: '中度污染', color: '#E03131', ink: '#FFFFFF', max: 200, advice: '易感人群症状加剧，可能对健康人群呼吸与心血管系统有影响' },
    { key: 'zhongdu2', label: '重度污染', color: '#9B1B7A', ink: '#FFFFFF', max: 300, advice: '心肺疾病患者症状显著加剧，运动耐受力降低' },
    { key: 'yanzhong', label: '严重污染', color: '#7E0023', ink: '#FFFFFF', max: 1000, advice: '健康人群运动耐受力降低，应避免户外活动' }
  ];

  function levelOf(aqi) {
    const v = Math.max(0, Number(aqi) || 0);
    for (let i = 0; i < LEVELS.length; i++) {
      if (v <= LEVELS[i].max) {
        return {
          index: i,
          key: LEVELS[i].key,
          label: LEVELS[i].label,
          color: LEVELS[i].color,
          ink: LEVELS[i].ink,
          advice: LEVELS[i].advice
        };
      }
    }
    const last = LEVELS[LEVELS.length - 1];
    return { index: LEVELS.length - 1, key: last.key, label: last.label, color: last.color, ink: last.ink, advice: last.advice };
  }

  /* ------------------------------------------------------------------ */
  /* 4. 校园监测点 & 平面图要素                                           */
  /* ------------------------------------------------------------------ */

  const STATIONS = [
    {
      id: 'lib', name: '图书馆', x: 0.52, y: 0.32, baseOffset: -3,
      no2Bias: 0, traffic: 0.90,
      trait: '位于校园几何中心，人流密集但无直接排放源，浓度接近校园本底值。'
    },
    {
      id: 'east_gate', name: '东门主干道', x: 0.815, y: 0.560, baseOffset: 10,
      no2Bias: 13, traffic: 1.45,
      trait: '紧邻城市主干道，受机动车尾气排放影响显著，NO₂ 与 CO 为全校最高。'
    },
    {
      id: 'teach1', name: '第一教学楼', x: 0.265, y: 0.148, baseOffset: -2,
      no2Bias: 1, traffic: 1.00,
      trait: '位于上风向教学区，通风条件较好，早晚通勤高峰受人流与班车影响。'
    },
    {
      id: 'canteen', name: '学生食堂', x: 0.600, y: 0.662, baseOffset: 6,
      no2Bias: 6, traffic: 1.20,
      trait: '餐饮油烟与就餐高峰叠加，午晚餐时段 PM2.5 短时抬升明显。'
    },
    {
      id: 'gym', name: '体育馆', x: 0.190, y: 0.742, baseOffset: -6,
      no2Bias: -2, traffic: 0.60,
      trait: '西南侧开阔场地，边界层较厚，水平扩散条件优于教学区。'
    },
    {
      id: 'south_dorm', name: '南区宿舍', x: 0.575, y: 0.828, baseOffset: 2,
      no2Bias: 0, traffic: 0.85,
      trait: '位于通风廊道下游，夜间逆温层发展时易出现污染物累积。'
    },
    {
      id: 'env_lab', name: '环境工程实验楼', x: 0.732, y: 0.207, baseOffset: 5,
      no2Bias: 5, traffic: 1.15,
      trait: '邻近实验楼排气口与货运通道，VOCs 与 NOx 背景值偏高，适合做对比点位。'
    },
    {
      id: 'lake', name: '镜湖湿地', x: 0.325, y: 0.600, baseOffset: -11,
      no2Bias: -5, traffic: 0.30,
      trait: '湿地水面调节小气候，湿度偏高、颗粒物湿沉降快，为全校最低浓度点位。'
    }
  ];

  const campus = {
    name: '东湖大学 · 主校区（示意图）',
    width: 1000,
    height: 700,
    // 道路中心线（归一化坐标 0~1）
    roads: [
      { name: '学府大道', width: 26, points: [[0, 0.555], [0.18, 0.540], [0.38, 0.548], [0.61, 0.532], [1, 0.503]] },
      { name: '东环路', width: 20, points: [[0.812, 0], [0.806, 0.257], [0.820, 0.471], [0.826, 0.743], [0.838, 1]] },
      { name: '北教学路', width: 16, points: [[0.12, 0.171], [0.24, 0.214], [0.43, 0.200], [0.60, 0.174], [0.79, 0.143]] },
      { name: '南苑路', width: 18, points: [[0.06, 0.836], [0.30, 0.857], [0.52, 0.874], [0.73, 0.857], [0.93, 0.846]] },
      { name: '镜湖环路', width: 11, points: [[0.236, 0.543], [0.210, 0.620], [0.244, 0.700], [0.320, 0.742], [0.404, 0.700], [0.424, 0.600], [0.372, 0.520], [0.300, 0.500], [0.236, 0.543]] }
    ],
    // 镜湖水域（不规则多边形）
    water: [[0.236, 0.543], [0.300, 0.487], [0.368, 0.503], [0.412, 0.567], [0.404, 0.667], [0.352, 0.732], [0.286, 0.716], [0.246, 0.641]],
    // 建筑（x,y = 左上角，w,h = 尺寸，均为归一化值）
    buildings: [
      { name: '第一教学楼', x: 0.195, y: 0.105, w: 0.140, h: 0.085, type: 'teach' },
      { name: '第二教学楼', x: 0.368, y: 0.098, w: 0.115, h: 0.075, type: 'teach' },
      { name: '图书馆', x: 0.455, y: 0.270, w: 0.130, h: 0.100, type: 'library' },
      { name: '环境工程实验楼', x: 0.665, y: 0.160, w: 0.135, h: 0.095, type: 'lab' },
      { name: '学生食堂', x: 0.545, y: 0.620, w: 0.115, h: 0.085, type: 'canteen' },
      { name: '体育馆', x: 0.120, y: 0.685, w: 0.145, h: 0.115, type: 'gym' },
      { name: '南区宿舍 A', x: 0.420, y: 0.790, w: 0.090, h: 0.075, type: 'dorm' },
      { name: '南区宿舍 B', x: 0.535, y: 0.790, w: 0.090, h: 0.075, type: 'dorm' },
      { name: '南区宿舍 C', x: 0.650, y: 0.790, w: 0.090, h: 0.075, type: 'dorm' },
      { name: '行政楼', x: 0.300, y: 0.575, w: 0.100, h: 0.072, type: 'admin' },
      { name: '东门', x: 0.790, y: 0.430, w: 0.075, h: 0.072, type: 'gate' }
    ]
  };

  /* ------------------------------------------------------------------ */
  /* 5. 气象序列（校园尺度，各站点共用）                                  */
  /* ------------------------------------------------------------------ */

  const met = { t: times.slice(), temp: [], rh: [], wind: [], windDir: [] };

  const rndW = mulberry32(SEED);
  const gaussW = makeGauss(rndW);

  /** 以 mu 为峰、sigma 为宽的高斯型日内权重，支持跨零点环绕 */
  function gaussHour(h, mu, sigma) {
    const d0 = Math.abs(h - mu);
    const d = Math.min(d0, 24 - d0);
    return Math.exp(-(d * d) / (2 * sigma * sigma));
  }

  /** 双峰日内变化：早 8:00 / 晚 20:00，夜间 3:00 有弱累积峰 */
  function pmDiurnal(h) {
    return 1 + 0.52 * gaussHour(h, 8, 3.2) + 0.46 * gaussHour(h, 20, 4.0) + 0.10 * gaussHour(h, 3, 2.6);
  }

  /** 交通高峰强度（0~1）：7:30-9:30 与 17:30-20:00 */
  function rushFactor(h) {
    const r = gaussHour(h, 7.9, 1.7) * 0.95 + gaussHour(h, 18.3, 2.0) * 0.95;
    return Math.min(1, r);
  }

  /** 污染过程（天气系统尺度的累积/清除），历史与未来各一次 */
  function episodeFactor(i) {
    const past = Math.exp(-Math.pow(i - 52, 2) / (2 * 13 * 13));
    const future = Math.exp(-Math.pow(i - 108, 2) / (2 * 13 * 13));
    return 1 + 0.72 * past + 0.85 * future;
  }

  let windDirSeed = 132;
  const rawWind = [];
  for (let i = 0; i < TOTAL; i++) {
    const iso = times[i];
    const h = hourOf(iso);

    // 温度：日正弦（14:30 达到峰值）+ 缓慢天气系统趋势 + 噪声
    const trend = 2.6 * Math.sin(i / 41 + 0.6);
    const temp = 15.2 + 5.0 * Math.cos((2 * Math.PI * (h - 14.5)) / 24) + trend + gaussW() * 0.55;

    // 相对湿度：与温度负相关（饱和水汽压随温度上升），叠加天气系统波动
    const rh = clamp(66 - 0.9 * (temp - 15.2) + 5.5 * Math.sin(i / 19 + 1.2) + gaussW() * 2.4, 30, 93);

    // 风速：对数正态倾向，日变化弱，限制在 0.6~4.5 m/s（静稳 ~ 微风）
    const wind = clamp(1.55 + 0.85 * Math.abs(gaussW()) + 0.45 * Math.sin(i / 9.5), 0.6, 4.5);

    // 风向：随机游走 + 环绕
    windDirSeed = (windDirSeed + gaussW() * 16 + 360) % 360;

    met.temp.push(round1(temp));
    met.rh.push(round1(rh));
    rawWind.push(wind);
    met.windDir.push(round1(windDirSeed));
  }

  // 风速做 3 点平滑：真实风速不会逐小时剧烈跳变，平滑后更符合边界层观测特征
  for (let i = 0; i < TOTAL; i++) {
    const a = rawWind[Math.max(0, i - 1)];
    const b = rawWind[i];
    const c = rawWind[Math.min(TOTAL - 1, i + 1)];
    met.wind.push(round1(clamp(0.3 * a + 0.4 * b + 0.3 * c, 0.6, 4.5)));
  }

  /* ------------------------------------------------------------------ */
  /* 6. 逐站点污染物合成                                                 */
  /* ------------------------------------------------------------------ */

  const series = {};
  const truth = {};

  STATIONS.forEach(function (st, si) {
    const rnd = mulberry32(SEED + 7919 * (si + 1));
    const gauss = makeGauss(rnd);

    const full = {
      pm25: [], pm10: [], o3: [], no2: [], so2: [], co: [], aqi: [], primary: []
    };

    for (let i = 0; i < TOTAL; i++) {
      const iso = times[i];
      const h = hourOf(iso);
      const wk = weekdayOf(iso);
      const isWeekend = wk === 0 || wk === 6;

      const t = met.temp[i];
      const rh = met.rh[i];
      const wind = met.wind[i];
      const rush = rushFactor(h);

      // ---- PM2.5 ----
      // 逐项机理：
      //   base 38 μg/m³ 为校园年均本底；
      //   pmDiurnal 反映边界层日变化（夜间逆温累积、早晚交通峰）；
      //   周末机动车与通勤排放下降 ~18%；
      //   风速稀释遵循 1/(1+0.12*u)（箱式模型近似，u 为风速 m/s）；
      //   RH>50% 时颗粒物吸湿增长，增长率 0.6%/1%RH（κ-Köhler 近似线性化）；
      //   episodeFactor 表示天气系统尺度的累积过程。
      const windDil = 1 / (1 + 0.12 * wind);
      const hygro = rh > 50 ? 1 + 0.006 * (rh - 50) : 1 - 0.0015 * (50 - rh);
      const weekend = isWeekend ? 0.82 : 1;

      let pm25 =
        38 * pmDiurnal(h) * weekend * windDil * hygro * episodeFactor(i) +
        st.baseOffset +
        (st.traffic - 1) * 9 * rush +
        1.5 * Math.sin(i / 7 + si * 1.3) +
        gauss() * 2.2;
      pm25 = clamp(round1(pm25), 4, 400);

      // ---- PM10 ----：以 PM2.5 为核，叠加机械扬尘（随风速增强）
      const windNorm = clamp((wind - 0.6) / 3.9, 0, 1);
      const pm10 = clamp(round1(pm25 * (1.58 + 0.45 * windNorm) * (1 + 0.04 * gauss())), pm25, 600);

      // ---- NO2 ----：机动车排放主导，受风速稀释与湿度影响
      const no2raw =
        (16 + 20 * rush + st.no2Bias) * (1 / (1 + 0.16 * wind)) * (1 + 0.004 * (rh - 55)) +
        gauss() * 2.2;
      const no2 = clamp(round1(no2raw), 2, 260);

      // ---- SO2 ----：燃煤/工业残余背景，日变化弱
      const so2 = clamp(round1((7.5 + 4 * rush) * (1 / (1 + 0.1 * wind)) + gauss() * 1.2), 1, 120);

      // ---- CO ----：机动车不完全燃烧产物，与 NO2 同源
      const co = clamp(round2((0.42 + 0.5 * rush + st.traffic * 0.12) * (1 / (1 + 0.08 * wind)) + gauss() * 0.05), 0.1, 6);

      // ---- O3 ----：光化学反应，与太阳辐射正相关、与 NO2 滴定负相关
      const solar = Math.max(0, Math.sin((Math.PI * (h - 6)) / 12)); // 06:00~18:00 有效，12:00 峰值
      const no2n = clamp((no2 - 20) / 45, 0, 1);
      const o3 = clamp(
        round1(24 + 122 * solar * (1 - 0.32 * no2n) * (1 - 0.004 * Math.max(0, rh - 70)) + gauss() * 4.5),
        2,
        400
      );

      const a = aqiOf({ pm25: pm25, pm10: pm10, o3: o3, no2: no2, so2: so2, co: co });

      full.pm25.push(pm25);
      full.pm10.push(pm10);
      full.o3.push(o3);
      full.no2.push(no2);
      full.so2.push(so2);
      full.co.push(co);
      full.aqi.push(a.aqi);
      full.primary.push(a.primary);
    }

    // 历史切片（0~95）
    series[st.id] = {
      t: times.slice(0, HIST),
      pm25: full.pm25.slice(0, HIST),
      pm10: full.pm10.slice(0, HIST),
      o3: full.o3.slice(0, HIST),
      no2: full.no2.slice(0, HIST),
      so2: full.so2.slice(0, HIST),
      co: full.co.slice(0, HIST),
      aqi: full.aqi.slice(0, HIST),
      primary: full.primary.slice(0, HIST),
      temp: met.temp.slice(0, HIST),
      rh: met.rh.slice(0, HIST),
      wind: met.wind.slice(0, HIST),
      windDir: met.windDir.slice(0, HIST)
    };

    // 未来真值（96~119），仅用于"实测复核"曲线
    truth[st.id] = {
      t: times.slice(HIST),
      pm25: full.pm25.slice(HIST),
      aqi: full.aqi.slice(HIST)
    };
  });

  /* ------------------------------------------------------------------ */
  /* 7. 便捷读取接口                                                     */
  /* ------------------------------------------------------------------ */

  const CUR = HIST - 1; // 当前时刻在历史序列中的下标

  /** 某站点当前时刻的完整读数 */
  function current(sid) {
    const s = series[sid];
    if (!s) return null;
    const i = CUR;
    const poll = {
      pm25: s.pm25[i], pm10: s.pm10[i], o3: s.o3[i],
      no2: s.no2[i], so2: s.so2[i], co: s.co[i]
    };
    const a = aqiOf(poll);
    return {
      index: i,
      time: s.t[i],
      poll: poll,
      aqi: a.aqi,
      primary: a.primary,
      iaqi: a.iaqi,
      level: levelOf(a.aqi),
      temp: s.temp[i],
      rh: s.rh[i],
      wind: s.wind[i],
      windDir: s.windDir[i]
    };
  }

  /** 某站点 24h 平均（用于日统计卡片） */
  function stats24(sid) {
    const s = series[sid];
    const a = s.pm25.slice(CUR - 23, CUR + 1);
    return {
      pm25mean: round1(mean(a)),
      pm25max: Math.max.apply(null, a),
      pm25min: Math.min.apply(null, a),
      aqimax: Math.max.apply(null, s.aqi.slice(CUR - 23, CUR + 1))
    };
  }

  /** 站点元信息 */
  function stationOf(sid) {
    for (let i = 0; i < STATIONS.length; i++) if (STATIONS[i].id === sid) return STATIONS[i];
    return STATIONS[0];
  }

  function pollutantOf(key) {
    for (let i = 0; i < POLLUTANTS.length; i++) if (POLLUTANTS[i].key === key) return POLLUTANTS[i];
    return POLLUTANTS[0];
  }

  /* ------------------------------------------------------------------ */
  /* 8. 对外导出                                                         */
  /* ------------------------------------------------------------------ */

  global.AW_DATA = {
    generatedAt: times[CUR],
    seed: SEED,
    histHours: HIST,
    futureHours: FUT,
    currentIndex: CUR,
    stations: STATIONS,
    campus: campus,
    pollutants: POLLUTANTS,
    levels: LEVELS,
    aqiScale: IAQI_LEVELS,
    breakpoints: BREAKPOINTS,
    series: series,
    truth: truth,
    // 完整 120h 气象序列（历史 96 + 未来 24），供模型多步预测作为外生输入
    met: met,
    // 工具函数
    hourOf: hourOf,
    weekdayOf: weekdayOf,
    labelOf: labelOf,
    timeLabelOf: timeLabelOf,
    dayLabelOf: dayLabelOf,
    iaqi: iaqiOf,
    aqiOf: aqiOf,
    levelOf: levelOf,
    current: current,
    stats24: stats24,
    stationOf: stationOf,
    pollutantOf: pollutantOf
  };
})(window);

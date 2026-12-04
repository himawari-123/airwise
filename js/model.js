/* ==========================================================================
 * 风信 AirWise · model.js —— 可解释时序回归模型（纯浏览器训练）
 * --------------------------------------------------------------------------
 * 算法：12 维特征的岭回归（Ridge Regression），闭式解
 *
 *      w = (XᵀX + λI)⁻¹ Xᵀy ,  λ = 1.0
 *
 *   · 特征做 z-score 标准化（仅用训练集统计量，避免信息泄漏）
 *   · 截距不参与惩罚（通过对 y 去均值实现）
 *   · 线性方程组用自写高斯消元（列主元）求解，不依赖任何数学库
 *   · 训练/测试按时间顺序 8:2 切分（前 76h 训练，后 20h 测试），
 *     严格不随机打乱，以模拟"用历史预测未来"的真实场景
 *   · 多步预测采用递归策略：把上一小时预测值回填进 lag / 滑动均值特征
 * ========================================================================== */
(function (global) {
  'use strict';

  const D = global.AW_DATA;
  if (!D) throw new Error('[AirWise] model.js 依赖 data.js，请先引入');

  const LAMBDA = 1.0;      // L2 正则强度
  const TRAIN_RATIO = 0.8; // 时间序列 8:2 切分

  /* ------------------------------------------------------------------ */
  /* 1. 特征定义                                                         */
  /* ------------------------------------------------------------------ */

  const FEATURE_DEFS = [
    { key: 'lag1', label: 'PM2.5 前 1 小时' },
    { key: 'lag2', label: 'PM2.5 前 2 小时' },
    { key: 'lag3', label: 'PM2.5 前 3 小时' },
    { key: 'ma3', label: '3 小时滑动均值' },
    { key: 'ma6', label: '6 小时滑动均值' },
    { key: 'temp', label: '气温' },
    { key: 'rh', label: '相对湿度' },
    { key: 'wind', label: '风速' },
    { key: 'windSin', label: '风向 sin' },
    { key: 'windCos', label: '风向 cos' },
    { key: 'isRush', label: '早晚高峰' },
    { key: 'isWeekend', label: '周末' }
  ];
  const P = FEATURE_DEFS.length;

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const round1 = (v) => Math.round(v * 10) / 10;
  const round2 = (v) => Math.round(v * 100) / 100;
  const meanOf = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);

  /**
   * 构造第 i 小时的特征向量。
   * 边界处理：lag 越界时用最早可用的观测点填充；滑动均值只用已有样本，
   * 无历史时退化为当前值，保证 96 个小时点都能形成一条完整样本。
   *
   * @param {number[]} pm     PM2.5 序列（预测阶段会追加预测值）
   * @param {object}   met    气象序列 {temp, rh, wind, windDir}
   * @param {string[]} times  ISO 时间序列
   * @param {number}   i      目标小时的下标（预测第 i 小时）
   * @returns {number[]} 12 维特征
   */
  function featurize(pm, met, times, i) {
    const at = (k) => pm[Math.max(0, i - k)];
    const maN = (k) => {
      let sum = 0;
      let cnt = 0;
      for (let j = 1; j <= k; j++) {
        const idx = i - j;
        if (idx < 0) break;
        sum += pm[idx];
        cnt++;
      }
      return cnt > 0 ? sum / cnt : pm[i];
    };

    const iso = times[i];
    const h = D.hourOf(iso);
    const wd = D.weekdayOf(iso);
    const rad = (met.windDir[i] * Math.PI) / 180;
    const isRush = (h >= 7 && h <= 9) || (h >= 17 && h <= 19) ? 1 : 0;
    const isWeekend = wd === 0 || wd === 6 ? 1 : 0;

    return [
      at(1),
      at(2),
      at(3),
      maN(3),
      maN(6),
      met.temp[i],
      met.rh[i],
      met.wind[i],
      Math.sin(rad),
      Math.cos(rad),
      isRush,
      isWeekend
    ];
  }

  /* ------------------------------------------------------------------ */
  /* 2. 线性代数：高斯消元（列主元）                                      */
  /* ------------------------------------------------------------------ */

  /**
   * 解线性方程组 A x = b（A 为 n×n）
   * 采用 Gauss-Jordan 消元 + 部分主元选取，提高数值稳定性。
   * @param {number[][]} A
   * @param {number[]} b
   * @returns {number[]}
   */
  function solveLinear(A, b) {
    const n = b.length;
    const M = [];
    for (let i = 0; i < n; i++) M.push(A[i].slice(0, n).concat([b[i]]));

    for (let col = 0; col < n; col++) {
      // 选主元：该列绝对值最大的行
      let piv = col;
      for (let r = col + 1; r < n; r++) {
        if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
      }
      if (Math.abs(M[piv][col]) < 1e-12) continue; // 理论上 λI 保证非奇异
      if (piv !== col) {
        const tmp = M[piv];
        M[piv] = M[col];
        M[col] = tmp;
      }
      const pv = M[col][col];
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const f = M[r][col] / pv;
        if (f === 0) continue;
        for (let k = col; k <= n; k++) M[r][k] -= f * M[col][k];
      }
    }

    const x = new Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = Math.abs(M[i][i]) < 1e-12 ? 0 : M[i][n] / M[i][i];
    }
    return x;
  }

  /* ------------------------------------------------------------------ */
  /* 3. 训练                                                             */
  /* ------------------------------------------------------------------ */

  const cache = Object.create(null); // stationId -> 训练结果
  let currentId = null;

  /** 对外暴露的元信息（训练后被就地更新，保持引用稳定） */
  const meta = {
    stationId: null,
    algorithm: '岭回归（Ridge Regression，闭式解）',
    features: FEATURE_DEFS.map((f) => ({ key: f.key, label: f.label, weight: 0 })),
    lambda: LAMBDA,
    featureCount: P,
    trainSize: 0,
    testSize: 0,
    metrics: { r2: 0, mae: 0, rmse: 0, mape: 0 },
    residualStd: 0,
    intercept: 0,
    trainTimeMs: 0
  };

  /**
   * 归一化站点 id：未知 id 回退到首个站点，避免接入 URL 参数时整页崩溃。
   * @param {string} sid
   * @returns {string}
   */
  function resolveSid(sid) {
    if (sid && D.series[sid]) return sid;
    const fallback = D.stations && D.stations.length ? D.stations[0].id : null;
    if (fallback && D.series[fallback]) return fallback;
    const keys = Object.keys(D.series);
    return keys.length ? keys[0] : sid;
  }

  /**
   * 训练指定站点。
   * @param {string} sid 站点 id（未知 id 自动回退到首个站点）
   * @returns {void}
   */
  function train(sid) {
    sid = resolveSid(sid);
    if (cache[sid]) {
      currentId = sid;
      syncMeta(cache[sid]);
      return;
    }

    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const s = D.series[sid];
    if (!s) throw new Error('[AirWise] 数据缺失，无法训练：' + sid);

    const n = s.pm25.length; // 96
    const X = [];
    const y = [];
    for (let i = 0; i < n; i++) {
      X.push(featurize(s.pm25, D.met, s.t, i));
      y.push(s.pm25[i]);
    }

    const trainSize = Math.max(P + 2, Math.floor(n * TRAIN_RATIO)); // 76
    const testSize = n - trainSize; // 20

    // ---- 3.1 z-score 标准化（仅用训练段统计量）----
    const mu = new Array(P).fill(0);
    const sd = new Array(P).fill(1);
    for (let j = 0; j < P; j++) {
      let sum = 0;
      for (let i = 0; i < trainSize; i++) sum += X[i][j];
      mu[j] = sum / trainSize;
    }
    for (let j = 0; j < P; j++) {
      let acc = 0;
      for (let i = 0; i < trainSize; i++) {
        const d = X[i][j] - mu[j];
        acc += d * d;
      }
      const v = Math.sqrt(acc / Math.max(1, trainSize));
      sd[j] = v > 1e-8 && isFinite(v) ? v : 1;
    }

    const zOf = (row) => {
      const z = new Array(P);
      for (let j = 0; j < P; j++) z[j] = (row[j] - mu[j]) / sd[j];
      return z;
    };

    // ---- 3.2 组装 XᵀX + λI 与 Xᵀy ----
    const yMean = meanOf(y.slice(0, trainSize));
    const A = [];
    for (let a = 0; a < P; a++) A.push(new Array(P).fill(0));
    const b = new Array(P).fill(0);

    for (let i = 0; i < trainSize; i++) {
      const z = zOf(X[i]);
      const yc = y[i] - yMean;
      for (let a = 0; a < P; a++) {
        b[a] += z[a] * yc;
        for (let c = a; c < P; c++) A[a][c] += z[a] * z[c];
      }
    }
    // 对称填充
    for (let a = 0; a < P; a++) {
      for (let c = 0; c < a; c++) A[a][c] = A[c][a];
    }
    // 岭惩罚（截距已通过去均值消除，不受惩罚）
    for (let a = 0; a < P; a++) A[a][a] += LAMBDA;

    const w = solveLinear(A, b);

    // ---- 3.3 预测函数 ----
    const predictRow = (row) => {
      let v = yMean;
      for (let j = 0; j < P; j++) v += (w[j] * (row[j] - mu[j])) / sd[j];
      return v;
    };

    // ---- 3.4 测试集评估 ----
    const actual = [];
    const predicted = [];
    for (let i = trainSize; i < n; i++) {
      actual.push(y[i]);
      predicted.push(clamp(predictRow(X[i]), 1, 500));
    }

    let sse = 0;
    let sae = 0;
    let sape = 0;
    const actMean = meanOf(actual);
    let sst = 0;
    for (let i = 0; i < actual.length; i++) {
      const e = actual[i] - predicted[i];
      sse += e * e;
      sae += Math.abs(e);
      if (actual[i] > 0) sape += Math.abs(e) / actual[i];
      sst += (actual[i] - actMean) * (actual[i] - actMean);
    }
    const mse = sse / Math.max(1, actual.length);
    const rmse = Math.sqrt(mse);
    const r2 = sst > 1e-9 ? 1 - sse / sst : 0;

    // 残差标准差（样本标准差），用于多步预测的置信区间
    let rss = 0;
    for (let i = 0; i < actual.length; i++) {
      const e = actual[i] - predicted[i];
      rss += e * e;
    }
    const residualStd = Math.sqrt(rss / Math.max(1, actual.length - 1));

    // ---- 3.5 特征重要性：|标准化系数| 归一化到 100% ----
    let absSum = 0;
    for (let j = 0; j < P; j++) absSum += Math.abs(w[j]);
    const features = FEATURE_DEFS.map((f, j) => ({
      key: f.key,
      label: f.label,
      weight: absSum > 1e-9 ? (Math.abs(w[j]) / absSum) * 100 : 0,
      coef: w[j]
    }));

    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    cache[sid] = {
      stationId: sid,
      w: w,
      mu: mu,
      sd: sd,
      yMean: yMean,
      predictRow: predictRow,
      features: features,
      trainSize: trainSize,
      testSize: testSize,
      metrics: {
        r2: round2(r2),
        mae: round1(sae / Math.max(1, actual.length)),
        rmse: round1(rmse),
        mape: round2((sape / Math.max(1, actual.length)) * 100)
      },
      residualStd: residualStd,
      actual: actual,
      predicted: predicted,
      trainTimeMs: t1 - t0,
      lastRow: X[n - 1].slice()
    };

    currentId = sid;
    syncMeta(cache[sid]);
  }

  /** 把训练结果写入对外 meta（就地更新） */
  function syncMeta(c) {
    meta.stationId = currentId;
    meta.features = c.features.map((f) => ({ key: f.key, label: f.label, weight: round1(f.weight), coef: f.coef }));
    meta.trainSize = c.trainSize;
    meta.testSize = c.testSize;
    meta.metrics = {
      r2: c.metrics.r2,
      mae: c.metrics.mae,
      rmse: c.metrics.rmse,
      mape: c.metrics.mape
    };
    meta.residualStd = round2(c.residualStd);
    meta.intercept = round2(c.yMean);
    meta.trainTimeMs = Math.round(c.trainTimeMs * 100) / 100;
  }

  /** 确保站点已训练（未知 id 回退到首个站点） */
  function ensure(sid) {
    sid = resolveSid(sid);
    if (!cache[sid]) train(sid);
    else if (currentId !== sid) {
      currentId = sid;
      syncMeta(cache[sid]);
    }
    return cache[sid];
  }

  /* ------------------------------------------------------------------ */
  /* 4. 推理                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * 递归多步预测。
   * 气象要素（温度/湿度/风速/风向）作为外生输入，假定由数值天气预报给定；
   * PM2.5 的 lag 与滑动均值则来自模型自身的滚动预测。
   *
   * 置信区间：mean ± 1.96 × σ_res × √h
   * （σ_res 为测试集残差标准差，√h 反映递归误差随步长累积）
   *
   * @param {string} sid
   * @param {number} [horizon=24]
   * @returns {{t:string[], mean:number[], lower:number[], upper:number[]}}
   */
  function predict(sid, horizon) {
    sid = resolveSid(sid);
    const c = ensure(sid);
    const s = D.series[sid];
    const futureT = D.truth[sid].t;
    // 可用的气象外生变量与未来时间戳只有 24 组，步长上限即为此。
    // 不变式：任何入参下返回的步数恒在 1 ~ futureT.length 之间。
    let hRaw = horizon === undefined || horizon === null ? 24 : Number(horizon);
    if (!Number.isFinite(hRaw)) hRaw = 24;
    const hN = Math.max(1, Math.min(futureT.length, Math.floor(hRaw)));
    const base = s.pm25.length; // 96
    const pm = s.pm25.slice();
    const times = s.t.concat(futureT);

    const out = { t: [], mean: [], lower: [], upper: [] };

    for (let h = 0; h < hN; h++) {
      const i = base + h;
      const row = featurize(pm, D.met, times, i);
      let v = c.predictRow(row);
      if (!isFinite(v)) v = pm[pm.length - 1];
      v = clamp(v, 1, 500);
      pm.push(v);

      // 偏差修正：递归时用测试残差均值（≈0）不做偏置调整，仅给区间
      const w = 1.96 * c.residualStd * Math.sqrt(h + 1);
      out.t.push(times[i]);
      out.mean.push(round1(v));
      out.lower.push(round1(Math.max(0, v - w)));
      out.upper.push(round1(Math.min(520, v + w)));
    }
    return out;
  }

  /** 测试集上的 (实测, 预测) 配对，用于散点图 */
  function testPairs(sid) {
    const c = ensure(sid);
    return { actual: c.actual.slice(), predicted: c.predicted.slice() };
  }

  /**
   * 近似贡献分解（SHAP 风格的一阶近似）：
   *   contribution_j = w_j × z_j(current)
   * 其中 z_j 为当前时刻特征的标准分。返回按 |contribution| 降序的列表。
   *
   * @param {string} sid
   * @returns {{label:string, key:string, contribution:number, coef:number, value:number}[]}
   */
  function explain(sid) {
    const c = ensure(sid);
    const row = c.lastRow;
    const list = FEATURE_DEFS.map((f, j) => ({
      key: f.key,
      label: f.label,
      value: round1(row[j]),
      coef: c.w[j],
      contribution: (c.w[j] * (row[j] - c.mu[j])) / c.sd[j]
    }));
    list.sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution));
    list.forEach((d) => {
      d.contribution = round2(d.contribution);
    });
    return list;
  }

  /** 取指定站点的缓存 meta（不改变当前站点），未训练则先训练 */
  function metaOf(sid) {
    sid = resolveSid(sid);
    if (!cache[sid]) train(sid);
    const c = cache[sid];
    return {
      stationId: sid,
      features: c.features.map((f) => ({ key: f.key, label: f.label, weight: round1(f.weight), coef: f.coef })),
      lambda: LAMBDA,
      trainSize: c.trainSize,
      testSize: c.testSize,
      metrics: { r2: c.metrics.r2, mae: c.metrics.mae, rmse: c.metrics.rmse, mape: c.metrics.mape },
      residualStd: round2(c.residualStd),
      intercept: round2(c.yMean),
      trainTimeMs: Math.round(c.trainTimeMs * 100) / 100,
      isTrained: !!cache[sid]
    };
  }

  /** 当前已训练的站点 id */
  function currentStation() {
    return currentId;
  }

  /* ------------------------------------------------------------------ */
  /* 5. 导出                                                             */
  /* ------------------------------------------------------------------ */

  global.AWModel = {
    meta: meta,
    featureDefs: FEATURE_DEFS,
    lambda: LAMBDA,
    train: train,
    predict: predict,
    testPairs: testPairs,
    explain: explain,
    metaOf: metaOf,
    currentStation: currentStation,
    // 供调试/自检使用
    _solveLinear: solveLinear,
    _featurize: featurize
  };
})(window);

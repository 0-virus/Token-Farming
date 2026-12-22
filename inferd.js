#!/usr/bin/env node
'use strict';
// inferd - LLM serving control plane console
// 실행: node inferd.js    자체 점검: node inferd.js --selftest
const fs = require('fs');
const os = require('os');
const path = require('path');

const VERSION = '3.8.1';
let saveDir = path.join(os.homedir(), '.inferd');

// ------------------------------------------------------------------ 수치
// 모든 양은 log10(값)으로 저장한다. double의 1.8e308 상한이 없어서 끝없이 커질 수 있다.
// ZERO는 10 ** ZERO === 0 이 되는 유한값이라 0을 따로 처리할 필요가 없고 JSON에도 그대로 들어간다.
const ZERO = -1e300;
const LOG2 = Math.log10(2);
const lg = x => (x > 0 ? Math.log10(x) : ZERO);
const add = (a, b) => { const hi = Math.max(a, b), lo = Math.min(a, b); return hi + Math.log1p(10 ** (lo - hi)) / Math.LN10; };
const sub = (a, b) => (b >= a ? ZERO : a + Math.log1p(-(10 ** (b - a))) / Math.LN10);
const gte = (a, b) => a >= b - 1e-9;
const SI = ['', 'K', 'M', 'G', 'T', 'P', 'E', 'Z', 'Y', 'R', 'Q'];
function fmt(l) {
  if (!Number.isFinite(l)) return 'inf';
  if (l < -2) return '0';
  l += 1e-12; // 500이 499.999…로 계산돼도 500으로 보이게
  if (l < 3) { const v = 10 ** l; return v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : String(Math.floor(v)); }
  let e = Math.floor(l), m = 10 ** (l - e);
  if (m >= 9.995) { m = 1; e++; }
  if (e < 33) return (m * 10 ** (e % 3)).toFixed(2) + SI[Math.floor(e / 3)];
  return m.toFixed(2) + 'e' + (e < 1e9 ? e : fmt(Math.log10(e)));
}
const fx = l => (l < 3 ? String(Math.round(10 ** l * 100) / 100) : fmt(l)); // 배수/정수용: 2, 1.25, 1.02K
const cnt = n => (n < 1e5 ? String(n) : fmt(lg(n)));

// ------------------------------------------------------------------ 콘텐츠
// 자원: [이름, 기본 용량]. 풀이 쓰고 *-quota 플러그인이 용량을 늘린다. 100%를 넘기면 그 자원을 쓰는 풀이 넘긴 비율만큼 느려진다
const RES = [['cpu', 120], ['mem', 80], ['gpu', 80]].map(([id, cap]) => ({ id, cap }));
const CAP_X = 1.5; // 용량 플러그인 한 단계의 배수
const USE_CPU = [4, 1, 0], USE_GPU = [1, 1, 4], USE_DC = [2, 4, 2]; // 1대가 쓰는 [cpu, mem, gpu]
// 노드 풀: [이름, 기본 가격, 대당 tok/s, 가격 증가율, 자원 사용량]
// 간격은 시뮬레이션으로 맞춤: 하루 9시간 켜 두면 1일차 6종, 2일차 나머지가 열린다
const POOLS = [
  ['cpu-worker', 10, 0.5, 1.07, USE_CPU],
  ['gpu-t4', 250, 5, 1.08, USE_GPU],
  ['gpu-l40s', 1e4, 60, 1.09, USE_GPU],
  ['gpu-a100', 5e5, 800, 1.1, USE_GPU],
  ['gpu-h100', 4e7, 1.2e4, 1.11, USE_GPU],
  ['gpu-b200', 5e9, 2e5, 1.12, USE_GPU],
  ['tpu-pod', 1e12, 3.5e6, 1.13, USE_DC],
  ['hyperscale-dc', 3e14, 6e7, 1.14, USE_DC],
  ['orbital-dc', 1.5e17, 1.1e9, 1.15, USE_DC],
  ['dyson-swarm', 1e20, 2e10, 1.15, USE_DC],
].map(([name, cost, rate, r, use]) => ({ name, c: lg(cost), p: lg(rate), r, lr: Math.log10(r), use }));
const STEPS = [1, 10, 100, 0]; // 0 = 살 수 있는 만큼
const STEP_NAMES = ['x1', 'x10', 'x100', 'max'];
const BURST_X = 3, BURST_SEC = 300;
const TOKEN_CAP = 1e3, TOKEN_CAP_X = 10; // 토큰 보유 한도: 처음 값, 한 단계의 배수
const GAP_SEC = 10; // 이보다 오래 멈췄으면 (종료, 노트북 절전) 그동안의 몫은 보유 한도와 상관없이 전부 준다
const HPA_TARGET = 0.8, HPA_FILL_SEC = 10; // hpa가 용량을 늘리기 시작하는 사용률, 한도가 찰 때까지 남겨 둘 시간
const asPct = x => `${Math.round(x * 100)}%`;
// 상점. ephemeral = 재학습 때 초기화, persistent = 영구
const PLUGINS = [
  { id: 'flash', name: 'flash-attn', scope: 'ephemeral', desc: 'throughput x2 per version (all pools)',
    price: (s, l) => lg(1e3) + l * lg(100), more: (s, l) => `throughput x${fx(l * LOG2)} -> x${fx((l + 1) * LOG2)}, resets on retrain` },
  { id: 'spot', name: 'spot-instances', scope: 'ephemeral', desc: 'pool scale cost x0.9 per version',
    price: (s, l) => lg(5e3) + l * lg(150), more: (s, l) => `scale cost x${(0.9 ** l).toPrecision(3)} -> x${(0.9 ** (l + 1)).toPrecision(3)}, resets on retrain` },
  { id: 'burst', name: 'burst-capacity', scope: '5m', desc: `throughput x${BURST_X} for ${BURST_SEC / 60} minutes`,
    price: s => Math.max(lg(100), tps(s, false) + lg(150)), more: s => (s.burst > 0 ? `active, ${mmss(s.burst)} left` : 'price = 150s of current throughput') },
  { id: 'hpa', name: 'hpa-autoscaler', scope: 'persistent', desc: 'auto-scale cheapest pool/plugin (a: on/off)', max: 1,
    price: () => lg(5e4), more: (s, l) => (l ? `installed, ${s.auto ? 'on' : 'off'} (a to toggle)` : 'buys the cheapest pool or ephemeral plugin every second') },
  { id: 'sync', name: 'checkpoint-sync', scope: 'persistent', desc: 'offline backfill +10% (base 50%)', max: 5,
    price: (s, l) => lg(1e5) + l * 2, more: (s, l) => `offline backfill ${50 + 10 * l}%` + (l < 5 ? ` -> ${60 + 10 * l}%` : ' (max)') },
  { id: 'distill', name: 'distillation', scope: 'persistent', desc: 'retrain params x1.25 per version',
    price: (s, l) => lg(1e12) + l * 3, more: (s, l) => `retrain params x${fx(l * lg(1.25))} -> x${fx((l + 1) * lg(1.25))}` },
  // 용량 가격은 지수가 단계마다 1.2배: 용량이 차는 시점의 풀 가격을 따라가도록 시뮬레이션으로 맞췄다
  ...RES.map(({ id }, r) => ({ id, res: r, name: `${id}-quota`, scope: 'ephemeral', desc: `${id} capacity x${CAP_X} per version`,
    price: (s, l) => lg(150) * 1.2 ** l, more: s => `${id} ${asPct(loads(s)[r])} -> ${asPct(loads(s)[r] / CAP_X)} (slow over 100%), resets on retrain` })),
  { id: 'token', name: 'token-quota', scope: 'ephemeral', desc: `token capacity x${TOKEN_CAP_X} per version`,
    price: s => tokenCap(s) + lg(0.5), more: s => `token capacity ${fmt(tokenCap(s))} -> ${fmt(tokenCap(s) + lg(TOKEN_CAP_X))}, resets on retrain` },
];
const plugin = id => PLUGINS.find(p => p.id === id);

// ------------------------------------------------------------------ 규칙
const newState = () => ({
  v: 2, saved: Date.now(), gen: 1, played: 0, tokens: ZERO, total: ZERO, params: ZERO,
  pools: POOLS.map((_, i) => +(i === 0)), lv: { flash: 0, spot: 0, hpa: 0, sync: 0, distill: 0, cpu: 0, mem: 0, gpu: 0, token: 0 },
  auto: true, burst: 0, tut: 0, hist: SPANS.map(() => []),
});
const milestones = n => (n >= 10) + (n >= 25) + Math.floor(n / 50); // 10, 25, 50, 100, 150 ... 마다 x2
const nextMilestone = n => (n < 10 ? 10 : n < 25 ? 25 : Math.floor(n / 50) * 50 + 50);
const usage = (s, r) => POOLS.reduce((t, P, i) => t + P.use[r] * s.pools[i], 0);
const capacity = (s, r) => RES[r].cap * CAP_X ** s.lv[RES[r].id];
const loads = s => RES.map((_, r) => usage(s, r) / capacity(s, r)); // 자원별 사용률 (1 = 100%)
const throttle = (i, ld) => Math.min(1, ...ld.map((x, r) => (POOLS[i].use[r] ? 1 / x : 1))); // 100%를 넘긴 비율만큼만 깎는다
const poolRate = (s, i, ld = loads(s)) => (s.pools[i] > 0 ? lg(s.pools[i]) + POOLS[i].p + milestones(s.pools[i]) * LOG2 + lg(throttle(i, ld)) : ZERO);
const baseRate = s => { const ld = loads(s); return s.pools.reduce((t, _, i) => add(t, poolRate(s, i, ld)), ZERO); };
const mult = s => s.lv.flash * LOG2 + add(0, s.params + lg(0.02)); // flash 2^lv, param 1개당 +2%
const tps = (s, burst = true) => baseRate(s) + mult(s) + (burst && s.burst > 0 ? lg(BURST_X) : 0);
const visiblePools = s => Math.min(POOLS.length, s.pools.reduce((m, c, i) => (c > 0 ? i : m), 0) + 3);
const discount = s => s.lv.spot * lg(0.9);
// n대 보유 상태에서 k대 추가 비용 = c * r^n * (r^k - 1) / (r - 1)
const costOf = (s, i, k) => { const P = POOLS[i]; return P.c + discount(s) + (s.pools[i] + k) * P.lr + Math.log10(1 - P.r ** -k) - Math.log10(P.r - 1); };
function maxBuy(s, i) {
  const P = POOLS[i], next = P.c + discount(s) + s.pools[i] * P.lr;
  let k = Math.floor(add(0, s.tokens - next + Math.log10(P.r - 1)) / P.lr + 1e-9);
  while (k > 0 && !gte(s.tokens, costOf(s, i, k))) k--;
  return k;
}
function buyPool(s, i, k) {
  const cost = costOf(s, i, k);
  if (!gte(s.tokens, cost)) return false;
  s.tokens = sub(s.tokens, cost);
  s.pools[i] += k;
  return true;
}
const tokenCap = s => lg(TOKEN_CAP) + s.lv.token * lg(TOKEN_CAP_X);
const isFull = s => gte(s.tokens, tokenCap(s));
const needs = (s, cost) => `needs ${fmt(cost)} tok` + (gte(tokenCap(s), cost) ? '' : `, capacity ${fmt(tokenCap(s))}: add token-quota`);
const level = (s, p) => s.lv[p.id] || 0;
const priceOf = (s, p) => p.price(s, level(s, p));
function buyPlugin(s, p) { // 성공하면 '', 실패하면 사유
  if (p.max && level(s, p) >= p.max) return 'already at latest version';
  if (p.id === 'burst' && s.burst > 0) return 'already active';
  const cost = priceOf(s, p);
  if (!gte(s.tokens, cost)) return needs(s, cost);
  s.tokens = sub(s.tokens, cost);
  if (p.id === 'burst') s.burst = BURST_SEC; else s.lv[p.id]++;
  return '';
}
const fits = (s, i) => POOLS[i].use.every((u, r) => !u || usage(s, r) + u <= capacity(s, r));
function hpaPick(s) { // hpa가 다음에 살 것. 용량을 넘기게 될 풀은 건너뛰고, 용량과 한도는 모자랄 때만 늘린다
  const ld = loads(s), cap = tokenCap(s), quota = plugin('token');
  const offer = p => ({ name: p.name, cost: priceOf(s, p), buy: () => !buyPlugin(s, p) });
  const low = [
    ...POOLS.map((P, i) => fits(s, i) && { name: P.name, cost: costOf(s, i, 1), buy: () => buyPool(s, i, 1) }).filter(Boolean),
    ...PLUGINS.filter(p => p.scope === 'ephemeral' && p !== quota && (p.res === undefined || ld[p.res] >= HPA_TARGET)).map(offer),
  ].reduce((a, b) => (b.cost < a.cost ? b : a));
  const tight = (low.cost > cap && !gte(s.tokens, low.cost)) || tps(s) + lg(HPA_FILL_SEC) > cap;
  return tight && gte(s.tokens, priceOf(s, quota)) ? offer(quota) : low;
}
function autoscale(s) { // 가장 싼 것부터 산다. 반환: {이름: 개수}
  const got = {};
  for (let n = 0; n < 500; n++) {
    const it = hpaPick(s);
    if (!gte(s.tokens, it.cost) || !it.buy()) break;
    got[it.name] = (got[it.name] || 0) + 1;
  }
  return got;
}
function paramsTarget(s) { // 누적 토큰 기준: 10 * sqrt(total / 1e10) * 1.25^distill
  const t = 1 + (s.total - 10) / 2 + s.lv.distill * lg(1.25);
  return t < 15 ? lg(Math.floor(10 ** t)) : t;
}
const paramsGain = s => sub(paramsTarget(s), s.params);
const nextParamAt = s => 10 + 2 * (add(s.params, 0) - 1 - s.lv.distill * lg(1.25));
function retrain(s) {
  s.params = Math.max(s.params, paramsTarget(s));
  Object.assign(s, { gen: s.gen + 1, tokens: ZERO, burst: 0, pools: newState().pools });
  for (const p of PLUGINS) if (p.scope === 'ephemeral') s.lv[p.id] = 0;
}
function earn(s, g) { s.tokens = add(s.tokens, g); s.total = add(s.total, g); }
function intake(s, g) { // 보유 한도까지만 받고 나머지는 버린다. 이미 한도를 넘긴 잔액은 그대로 둔다. 반환: 실제로 받은 양
  const got = Math.min(g, sub(tokenCap(s), s.tokens));
  earn(s, got);
  return got;
}
function tick(s, dt) {
  const b = Math.min(dt, s.burst); // burst 구간만 x3
  (dt < GAP_SEC ? intake : earn)(s, tps(s, false) + lg(dt + b * (BURST_X - 1)));
  s.played += dt;
  s.burst -= b;
}
function backfill(s) { // 꺼져 있던 동안의 보상. 보유 한도를 넘겨도 전부 준다
  const away = (Date.now() - s.saved) / 1000, eff = 0.5 + 0.1 * s.lv.sync;
  if (away < GAP_SEC) return null;
  const g = tps(s, false) + lg(away * eff);
  earn(s, g);
  return [away, g, eff];
}

// ------------------------------------------------------------------ 시계열 (status 창)
// 표본 = [시각(초), tokens, total, tps]. 구간마다 최근 KEEP개를 저장 파일에 보관한다. 첫 구간은 순간값, 다음부터는 앞 구간의 평균이다
const KEEP = 120;
const SPANS = [['10m', 5, 10, 5, 'm'], ['1h', 30, 60, 6, 'm'], ['1d', 720, 24, 6, 'h'], ['7d', 5040, 7, 7, 'd']] // [이름, 간격(초), 길이, 눈금 수, 단위]
  .map(([name, step, size, n, unit]) => ({ name, step, ticks: Array.from({ length: n }, (_, i) => `-${size - size / n * i}${unit}`) }));
const lastAt = rows => (rows.length ? rows[rows.length - 1][0] : -Infinity);
const mean = (rows, k) => rows.reduce((t, r) => add(t, r[k]), ZERO) - lg(rows.length); // log10 값들의 실제 평균
function record(hist, t, now) { // 새 표본을 더한 기록. 간격은 절대 시각으로 끊어서 꺼 둔 시간의 앞뒤가 한 평균에 섞이지 않는다
  return hist.reduce((done, old, i) => {
    const slot = at => Math.floor(at / SPANS[i].step), rows = old.filter(r => r[0] <= t); // 시계가 뒤로 갔으면 미래의 표본은 버린다
    const fresh = i ? done[i - 1].filter(r => r[0] > lastAt(rows)) : [[t, ...now]];
    const group = fresh.filter(r => slot(r[0]) === slot(fresh[0][0])), end = lastAt(group);
    const open = i ? !group.length || slot(end) === slot(t) : slot(lastAt(rows)) === slot(t); // 아직 끝나지 않은 간격
    return [...done, open ? rows : [...rows, [end, ...now.map((_, k) => Math.round(mean(group, k + 1) * 1e3) / 1e3)]].slice(-KEEP)];
  }, []);
}
// 구간 i의 표본 뒤에, 아직 평균을 내지 않은 최근 표본(더 촘촘한 구간)을 잇는다
const series = (hist, i) => hist.slice(0, i).reverse().reduce((rows, fine) => [...rows, ...fine.filter(r => r[0] > lastAt(rows))], hist[i]);
function columns(rows, k, end, len, w, step) { // 화면 w칸마다 그 시간대의 평균. 기록이 끊긴 곳은 null
  const cell = len / w;
  return Array.from({ length: w }, (_, x) => {
    const t = end - len + (x + 1) * cell, past = rows.filter(r => r[0] <= t), hit = past.filter(r => r[0] > t - cell);
    if (hit.length) return mean(hit, k);
    return t - lastAt(past) <= 3 * step ? past[past.length - 1][k] : null;
  });
}
function axis(vals) { // 세로 눈금. 선형이 기본이고, 값 대부분이 최댓값의 1/20보다 작아 바닥에 깔릴 때만 log
  const xs = vals.filter(x => x !== null).sort((a, b) => a - b), hi = xs[xs.length - 1], log = hi - xs[xs.length >> 1] > lg(20);
  if (log) {
    const lo = Math.min(hi - 1, Math.max(-2, xs.find(x => x > ZERO)));
    return { log, y: x => Math.max(0, (x - lo) / (hi - lo)), at: f => lo + (hi - lo) * f };
  }
  const low = 10 ** (xs[0] - hi), base = low >= 0.5 && low < 1 ? low : 0; // 변화가 작으면 아래를 잘라 확대한다
  return { log, y: x => (hi < -2 ? 0 : (10 ** (x - hi) - base) / (1 - base)), at: f => hi + lg(base + (1 - base) * f) };
}
function plot(ys, h) { // 0~1 높이의 열들을 h줄 ASCII 면 그래프로. 윗선은 한 칸을 _ - ' 로 3등분한다
  return Array.from({ length: h }, (_, r) => ys.map(y => {
    if (y === null) return ' ';
    const f = Math.max(y * h, 0.01) - (h - 1 - r); // 이 칸이 차오른 정도
    return f <= 0 ? ' ' : f > 1 ? ':' : f <= 1 / 3 ? '_' : f <= 2 / 3 ? '-' : "'";
  }).join(''));
}

// ------------------------------------------------------------------ 저장
const slotFile = n => path.join(saveDir, `slot-${n}.json`);
const why = e => e.code || (e instanceof SyntaxError ? 'invalid JSON' : e.message); // JSON 오류 문구에는 깨진 파일의 내용이 섞여 있어 화면에 쓰지 않는다
// 저장 파일은 다른 PC에서 가져왔거나 깨졌을 수 있다. 정상 진행으로는 닿지 않는 값이 계산을 멈추게 하는 일을 막는다
const LIMIT = 1e12;
const okAmount = x => Number.isFinite(x) && x >= ZERO && x <= LIMIT, okCount = x => Number.isInteger(x) && x >= 0 && x <= LIMIT; // log10 값, 개수
const valid = s => Array.isArray(s.pools) && [s.tokens, s.total, s.params].every(okAmount) && [s.gen, ...s.pools, ...Object.values(s.lv)].every(okCount) &&
  [s.saved, s.played, s.burst].every(Number.isFinite);
const validHist = h => Array.isArray(h) && h.length === SPANS.length &&
  h.every(rows => Array.isArray(rows) && rows.length <= KEEP && rows.every(r => Array.isArray(r) && r.length === 4 && r.every(okAmount)));
function save(s, n) {
  if (!valid(s)) throw new Error('state check failed, checkpoint not written');
  s.saved = Date.now();
  writeFile(slotFile(n), JSON.stringify(s));
}
function writeFile(f, text) {
  fs.mkdirSync(saveDir, { recursive: true });
  fs.writeFileSync(f + '.tmp', text);
  for (let i = 0; ; i++) {
    try { return fs.renameSync(f + '.tmp', f); } // 통째로 교체: 쓰다가 꺼져도 이전 저장본은 멀쩡하다
    catch (e) { // Windows는 백신/인덱서가 파일을 잡고 있으면 잠깐 EPERM/EBUSY를 낸다
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}
function load(n) {
  let raw;
  try { raw = fs.readFileSync(slotFile(n), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const d = JSON.parse(raw), base = newState(), known = validHist(d.hist);
  const s = { ...base, ...d, lv: { ...base.lv, ...d.lv }, hist: known ? d.hist : base.hist };
  if (!valid(s)) throw new Error('corrupt checkpoint');
  if (!known && d.hist !== undefined) ui.note = `slot-${n}: metrics history unreadable, starting a new one`; // 기록만 깨졌으면 기록만 버린다
  if (!Number.isInteger(s.tut)) s.tut = TUT.length; // 모르는 단계면 안내를 숨긴다
  while (s.pools.length < POOLS.length) s.pools.push(0);
  if (!(d.v >= 2)) upgrade(s);
  return s;
}
const V1_STEPS = 9; // v1의 퀵스타트 단계 수
function upgrade(s) { // 용량과 한도가 없던 v1 저장에는 가진 풀과 토큰에 맞는 단계를 그냥 준다
  RES.forEach((R, r) => { s.lv[R.id] = Math.max(0, Math.ceil(Math.log(usage(s, r) / R.cap / HPA_TARGET) / Math.log(CAP_X))); });
  const top = Math.max(s.tokens, ...POOLS.slice(0, visiblePools(s)).map((_, i) => costOf(s, i, 1)));
  s.lv.token = Math.max(0, Math.ceil((top - lg(TOKEN_CAP)) / lg(TOKEN_CAP_X)));
  if (s.tut >= V1_STEPS) s.tut = TUT.length; // 끝냈거나 꺼 둔 안내는 그대로 둔다
  s.v = 2;
}

// ------------------------------------------------------------------ 설정 (모든 슬롯 공통)
const RATES = [0.25, 0.5, 1, 2, 4, 8], LOG_RATES = [0, ...RATES]; // 줄이 나오는 속도 배율. 0 = 실제 이벤트만
const CONFIG = { logRate: 1, testRate: 1 };
let cfg = CONFIG;
const configFile = () => path.join(saveDir, 'config.json');
function loadConfig() { // 파일이 없거나 모르는 값이면 기본값을 쓴다
  let d = null;
  try { d = JSON.parse(fs.readFileSync(configFile(), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') ui.note = `config.json unreadable (${why(e)}), using defaults`; }
  const known = (key, list) => (d && list.includes(d[key]) ? d[key] : CONFIG[key]);
  return { logRate: known('logRate', LOG_RATES), testRate: known('testRate', RATES) };
}
function saveConfig() {
  try { writeFile(configFile(), JSON.stringify(cfg)); } catch (e) { ui.note = `config not saved: ${e.message}`; }
}

// ------------------------------------------------------------------ 터미널
const out = process.stdout;
const CSI = '\x1b[';
const sgr = code => s => `${CSI}${code}m${s}${CSI}0m`;
const [bold, inv, red, green, yellow, blue, cyan, gray] = [1, 7, 31, 32, 33, 34, 36, 90].map(sgr);
const wide = c => (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
  (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6);
function cut(s, from, to) { // 보이는 [from, to)칸만 정확한 폭으로 자른다 (한글 2칸). 색 코드는 앞부분 것까지 이어받는다
  let o = '', v = 0;
  for (const t of s.match(/\x1b\[[\d;?]*[A-Za-z]|[\s\S]/gu) || []) {
    if (t.length > 1 && t[0] === '\x1b') { o += t; continue; }
    if (v >= to) break;
    const x = wide(t.codePointAt(0)) ? 2 : 1, seen = Math.min(v + x, to) - Math.max(v, from);
    if (seen > 0) o += seen === x ? t : ' '; // 경계에 걸린 한글 반쪽은 빈칸
    v += x;
  }
  return o + ' '.repeat(Math.max(0, to - Math.max(v, from))) + CSI + '0m';
}
const fit = (s, w) => cut(s, 0, w);
const plain = s => s.replace(/\x1b\[[\d;?]*[A-Za-z]/g, '');
const dims = () => [(out.columns || 100) - 1, out.rows || 30]; // 마지막 칸은 비워서 자동 줄바꿈을 피한다
let prev = [];
function paint(lines) { // 바뀐 줄만 다시 그려서 깜빡임이 없다
  const [W, H] = dims();
  let buf = '';
  for (let i = 0; i < H; i++) {
    const l = fit(lines[i] || '', W);
    if (l !== prev[i]) { buf += `${CSI}${i + 1};1H${l}`; prev[i] = l; }
  }
  if (buf) out.write(buf);
}
const lr = (a, b, w) => a + ' '.repeat(Math.max(1, w - a.length - b.length)) + b;
const width = s => [...s].reduce((n, ch) => n + (wide(ch.codePointAt(0)) ? 2 : 1), 0); // 색 코드 없는 문자열의 화면 폭
const padW = (s, w) => s + ' '.repeat(Math.max(0, w - width(s)));
function wrap(text, w) { // 띄어쓰기 단위 줄바꿈
  const lines = [''];
  for (const word of text.split(' ')) {
    const i = lines.length - 1, joined = lines[i] ? lines[i] + ' ' + word : word;
    if (lines[i] && width(joined) > w) lines.push(word); else lines[i] = joined;
  }
  return lines;
}
const z2 = n => String(n).padStart(2, '0');
function dur(sec) {
  sec = Math.max(0, Math.floor(sec));
  const d = Math.floor(sec / 86400), h = Math.floor(sec / 3600) % 24, m = Math.floor(sec / 60) % 60;
  return d ? `${d}d${z2(h)}h` : h ? `${h}h${z2(m)}m` : m ? `${m}m${z2(sec % 60)}s` : `${sec}s`;
}
const mmss = sec => `${Math.floor(sec / 60)}:${z2(Math.floor(sec % 60))}`;
function meter(pct, w) {
  const n = Math.min(w, Math.round(pct / 100 * w)), col = pct < 60 ? green : pct < 85 ? yellow : red;
  return `[${col('|'.repeat(n))}${' '.repeat(w - n)}]`;
}

// ------------------------------------------------------------------ 로그 (진짜 이벤트 + 위장용 잡음)
const logs = [];
const LV = { INFO: green, WARN: yellow, ERROR: red, DEBUG: blue };
function log(lv, comp, msg) {
  const d = new Date();
  logs.push(`${gray(d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0'))} ${LV[lv](lv.padEnd(5))} ${gray('[' + comp + ']')} ${msg}`);
  if (logs.length > 200) logs.shift();
}
const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const pick = a => a[rand(0, a.length - 1)];
const hex = () => Math.random().toString(16).slice(2, 7);
const LOOP_MS = 200, LOG_LINES = 0.35, TEST_LINES = 0.5; // 배율 x1일 때 루프 한 번에 나오는 평균 줄 수
const lineCount = avg => Math.floor(avg) + (Math.random() < avg % 1);
let seq = 48213;
function noise() {
  const pod = () => `${(pick(POOLS.filter((_, i) => S.pools[i] > 0)) || POOLS[0]).name}-${hex()}`, r = Math.random();
  if (r < 0.3) log('INFO', 'scheduler', `batch #${seq++} done tokens=${rand(256, 8192)} latency=${rand(8, 95)}ms node=${pod()}`);
  else if (r < 0.5) log('INFO', 'gateway', `POST /v1/chat/completions 200 ${rand(40, 900)}ms`);
  else if (r < 0.62) log('DEBUG', 'kv-cache', `hit_ratio=${(0.8 + Math.random() * 0.19).toFixed(3)} evicted=${rand(0, 96)} blocks`);
  else if (r < 0.72) log('INFO', 'metrics', `throughput=${fmt(tps(S))} tok/s p50=${rand(18, 60)}ms p99=${rand(90, 380)}ms`);
  else if (r < 0.8) log('DEBUG', 'router', `rebalanced ${rand(2, 64)} streams`);
  else if (r < 0.88) log('INFO', 'gateway', `GET /healthz 200 ${rand(1, 4)}ms`);
  else if (r < 0.95) log('WARN', pod(), `p99 latency ${rand(401, 950)}ms exceeds SLO (400ms)`);
  else if (r < 0.985) log('WARN', 'gateway', `POST /v1/embeddings 429 rate limited tenant=t-${hex()}`);
  else log('ERROR', pod(), 'CUDA error: out of memory, retrying with smaller batch');
}

// ------------------------------------------------------------------ 위장 화면: 끝없이 도는 gradle test
const SUITES = ['PaymentServiceTest', 'OrderControllerTest', 'RefundFacadeTest', 'SettlementBatchJobTest', 'CouponPolicyTest',
  'MemberRepositoryTest', 'AuthTokenProviderTest', 'NotificationConsumerTest', 'InventoryServiceTest', 'DeliveryClientTest'];
const CASES = ['returns404WhenNotFound', 'createsWithDefaults', 'rejectsInvalidRequest', 'rollsBackOnFailure', 'mapsDtoToEntity',
  'retriesOnTimeout', 'publishesDomainEvent', 'appliesPagination', 'validatesOwnership', 'handlesConcurrentUpdate', 'cachesResult'];
const TESTS = 1284;
const boss = { lines: ['$ ./gradlew test', '> Task :api:compileJava UP-TO-DATE', '> Task :api:processResources UP-TO-DATE', '> Task :api:compileTestJava', '> Task :api:test', ''], done: 0, start: Date.now() };
function bossStep() {
  boss.lines.push(`${pick(SUITES)} > ${pick(CASES)}() ${Math.random() < 0.97 ? green('PASSED') : yellow('SKIPPED')}`);
  if (++boss.done >= TESTS) {
    boss.lines.push('', green('BUILD SUCCESSFUL') + ` in ${dur((Date.now() - boss.start) / 1000)}`, '27 actionable tasks: 6 executed, 21 up-to-date', '', '$ ./gradlew test', '> Task :api:test', '');
    boss.done = 0;
    boss.start = Date.now();
  }
  boss.lines.splice(0, boss.lines.length - 200);
}
function bossView() {
  const H = dims()[1], pct = Math.floor(boss.done / TESTS * 100), n = Math.round(pct / 100 * 30), body = boss.lines.slice(-(H - 3));
  return [...body, ...Array(Math.max(0, H - 3 - body.length)).fill(''), '',
    `${green('<' + '='.repeat(n) + '-'.repeat(30 - n) + '>')} ${pct}% EXECUTING [${dur((Date.now() - boss.start) / 1000)}]`,
    gray(`> :api:test > ${boss.done} tests completed`)];
}

const HELP = [
  ` ${bold('inferd 도움말')}   ${gray('아무 키나 누르면 닫힘')}`,
  '',
  ` ${cyan('진행')}`,
  '   TOKENS로 POOL을 스케일(구매)하면 THROUGHPUT(초당 생산량)이 오릅니다.',
  '   TOKENS 막대가 가득 차면 더 쌓이지 않음. token-quota로 한도 x10.',
  '   CPU/MEM/GPU가 100%를 넘으면 그걸 쓰는 풀이 느려짐. *-quota로 증설.',
  '   READY 12/25 = 보유/다음 목표. 10, 25, 50대, 그 뒤 50대마다 생산량 x2.',
  '   PLUGINS(상점, Tab): ephemeral은 재학습 때 초기화, persistent는 영구.',
  '   재학습(r): 토큰/풀/ephemeral을 비우고 PARAMS 획득. 1개당 생산량 +2%.',
  '   꺼 둔 동안에도 생산량의 50%가 쌓임 (checkpoint-sync로 최대 100%).',
  '',
  ` ${cyan('키')}`,
  ...[
    ['위/아래, j/k', '선택', 'Enter, 1~0', '스케일 / 설치'],
    ['x', '단위 x1~max', 'Tab, p', 'POOLS <-> PLUGINS'],
    ['a', 'hpa 자동구매 토글', 'Space', '수동 배치 (초반용)'],
    ['r', '재학습', 's', '설정/저장/메뉴/그래프'],
    ['` 또는 Esc', '위장 화면 전환', 'Ctrl+C', '저장 후 종료'],
  ].map(([a, b, c, d]) => '   ' + padW(a, 15) + padW(b, 20) + padW(c, 13) + d),
  gray('   15초마다 자동 저장 (~/.inferd). 한/영 키는 영문 상태가 편합니다.'),
];

// ------------------------------------------------------------------ 퀵스타트 (튜토리얼)
// [제목, 설명, 목표(s), 완료 조건(s)]. 조건을 채우면 다음 단계로 넘어가고, 이미 해 둔 단계는 바로 지나간다.
const installGoal = id => s => { // 한도보다 비싸면 모을 수 없으니 한도부터 늘리게 한다
  const p = plugin(id), cost = priceOf(s, p), cap = tokenCap(s);
  return gte(cap, cost) ? `Tab -> ${p.name} 설치 (${fmt(cost)} 토큰 필요, 현재 ${fmt(s.tokens)})` : `Tab -> token-quota 먼저 설치 (${p.name} ${fmt(cost)} > 한도 ${fmt(cap)})`;
};
const TUT = [
  ['토큰 모으기', 'TOKENS가 예산입니다. 풀의 노드가 매초 토큰을 처리해 쌓고(THROUGHPUT), Space를 누르면 바로 더 받습니다(1초에 한 번).',
    s => `Space를 눌러 ${fmt(costOf(s, 0, 1))} 토큰 모으기 (현재 ${fmt(s.tokens)})`, s => s.pools[0] > 1 || gte(s.tokens, costOf(s, 0, 1))],
  ['노드 늘리기', 'Enter를 누르면 선택된 줄(반전 표시)의 풀에 노드가 추가됩니다. 노드가 많을수록 THROUGHPUT이 오릅니다.',
    s => `Enter로 cpu-worker 3대 만들기 (현재 ${cnt(s.pools[0])}대)`, s => s.pools[0] >= 3],
  ['10대 달성 효과', 'READY는 보유/다음 목표입니다. 10, 25, 50대(이후 50대마다)를 넘기면 그 풀의 처리량이 2배. x 키로 한 번에 증설할 수량(x1/x10/x100/max)을 바꿉니다.',
    s => `cpu-worker 10대 만들기 (현재 ${cnt(s.pools[0])}대)`, s => s.pools[0] >= 10],
  ['상위 풀 열기', '아래 방향키(또는 j)로 gpu-t4 줄을 고르고 Enter. 숫자키 2를 눌러도 됩니다(줄 번호). 아래쪽 풀일수록 비싸지만 처리량이 훨씬 큽니다.',
    s => `gpu-t4 1대 추가 (${fmt(costOf(s, 1, 1))} 토큰 필요, 현재 ${fmt(s.tokens)})`, s => s.pools[1] >= 1],
  ['화면 전환', '` 키(또는 Esc)를 누르면 테스트 실행 화면으로 바뀌고, 다시 누르면 돌아옵니다. 화면이 바뀐 동안에도 토큰은 계속 쌓입니다.',
    () => '` 를 눌러 전환했다가 다시 ` 로 돌아오기', () => ui.seen.boss],
  ['설정과 저장', 's를 누르면 설정 창이 뜨고 뒤에서는 계속 진행됩니다. 저장, 메인 메뉴, 도움말, 토큰 그래프, 로그 속도가 여기 있습니다. 15초마다 자동 저장되고, 꺼 둔 동안에도 처리량의 50%가 쌓입니다.',
    () => 's 를 누르고 save 를 골라 Enter 로 저장해 보기', () => ui.seen.save],
  ['플러그인 설치', 'Tab을 누르면 POOLS와 PLUGINS(상점) 화면이 바뀝니다. flash-attn은 버전마다 전체 처리량이 2배가 됩니다(재학습하면 초기화).',
    installGoal('flash'), s => s.lv.flash >= 1],
  ['자원 용량', 'CPU/MEM/GPU 막대는 보유한 풀이 쓰는 자원입니다. 100%를 넘기면 그 자원을 쓰는 풀이 넘긴 만큼 느려집니다(STATUS가 Throttled). cpu-quota는 CPU 용량을 1.5배로 늘립니다.',
    installGoal('cpu'), s => s.lv.cpu >= 1],
  ['보유 한도', 'TOKENS 막대가 가득 차면 토큰이 더 쌓이지 않습니다. 빨간색 가격은 한도보다 비싸서 아직 모을 수 없다는 뜻입니다. token-quota는 한도를 10배로 늘립니다.',
    installGoal('token'), s => s.lv.token >= 1],
  ['자동 증설', 'hpa-autoscaler를 설치하면 매초 가장 싼 풀이나 플러그인을 자동으로 증설하고, 용량과 한도도 모자라기 전에 늘립니다(a 키로 켜고 끔).',
    installGoal('hpa'), s => s.lv.hpa >= 1],
  ['재학습', 'r(재학습)은 토큰, 풀, ephemeral 플러그인을 초기화하는 대신 PARAMS를 줍니다. PARAMS 1개당 처리량 +2%가 영구 적용되니, RETRAIN 값이 현재 PARAMS 이상일 때 하는 게 효율적입니다.',
    s => (gte(paramsGain(s), 0) ? `r 로 재학습하기 (지금 하면 PARAMS +${fx(paramsGain(s))})` : `누적 토큰 ${fmt(nextParamAt(s))}부터 가능 (현재 ${fmt(s.total)})`), s => s.gen >= 2],
].map(([t, d, goal, done]) => ({ t, d, goal, done }));
function tutCheck(s) {
  while (TUT[s.tut] && TUT[s.tut].done(s)) {
    log('INFO', 'quickstart', `step ${s.tut + 1}/${TUT.length} done: ${TUT[s.tut].t}`);
    if (++s.tut === TUT.length) ui.note = '퀵스타트 완료! 재학습을 반복하며 키우세요. 전체 키는 s -> help';
  }
}
function guide(s, W, room) { // 퀵스타트 패널. 자리가 모자라면 설명 줄부터 빼고, 그래도 모자라면 목표 한 줄만 남긴다
  const st = TUT[s.tut];
  if (!st) return [];
  const goal = green('   > ' + st.goal(s));
  if (room < 2) return [goal];
  return [fit(gray(' -- ') + yellow(`quickstart ${s.tut + 1}/${TUT.length}`) + '  ' + bold(st.t) + ' ' + gray('-'.repeat(W)), W - 16) + gray(' hide in ') + cyan('<s>') + gray(' --'),
    ...wrap(st.d, W - 4).slice(0, room - 2).map(x => '   ' + x), goal];
}

// ------------------------------------------------------------------ 화면 구성
let S = null, slot = 0, session = Date.now(), last = Date.now(), lastAuto = 0, lastSave = 0, lastBatch = 0, crash = null;
// page: '' = 게임 화면, 'settings' = 그 위에 겹치는 팝업, 'status'/'help' = 전체 화면. 어느 쪽이든 게임은 뒤에서 계속 진행된다
const ui = { screen: 'menu', sel: 0, mode: 'new', slots: [], view: 0, step: 0, ask: null, note: '', page: '', item: 0, metric: 0, span: 0, boss: false, full: false, seen: {} };
const M = { cpu: 0, mem: 0, gpu: 0, net: 1.2 }; // 화면에 보이는 값. cpu/mem/gpu는 실제 사용률을 따라가며 무작위로 흔들린다

function slotInfo(n) {
  try {
    const s = load(n);
    return s ? { s, text: `gen-${s.gen}  ${fmt(s.tokens)} tok  ${fmt(tps(s, false))} tok/s  played ${dur(s.played)}  saved ${dur((Date.now() - s.saved) / 1000)} ago` } : { text: '<empty>' };
  } catch (e) { return { bad: true, text: `<unreadable: ${why(e)}>` }; }
}
function menuView() {
  const L = ['', ` ${bold('inferd ' + VERSION)}  ${gray('LLM serving control plane')}`, ` ${gray(`node ${process.version}  ${process.platform}/${process.arch}  state ~/.inferd`)}`, ''];
  const items = ui.screen === 'menu'
    ? [['new', 'initialize a new workspace'], ['resume', 'resume a workspace from checkpoint'], ['quit', 'exit']]
    : [...ui.slots.map((x, i) => [`slot-${i + 1}`, x.text]), ['back', '']];
  const q = ui.screen === 'menu' ? 'What would you like to do?' : ui.mode === 'new' ? 'Select a slot for the new workspace' : 'Select a workspace to resume';
  L.push(` ${green('?')} ${bold(q)} ${gray('(arrow keys, enter)')}`);
  items.forEach(([k, d], i) => L.push(i === ui.sel ? ` ${cyan('> ' + k.padEnd(10) + d)}` : `   ${k.padEnd(10)}${gray(d)}`));
  if (ui.ask) L.push('', ` ${yellow('? ' + ui.ask.text + ' (y/N)')}`);
  if (ui.note) L.push('', ` ${red(ui.note)}`);
  return L;
}

const priceColor = (s, cost) => (gte(s.tokens, cost) ? green : gte(tokenCap(s), cost) ? gray : red); // 빨강 = 보유 한도보다 비싸다
function poolTable(s) {
  const base = baseRate(s), m = mult(s), step = STEPS[ui.step], ld = loads(s), rows = [];
  for (let i = 0; i < visiblePools(s); i++) {
    const c = s.pools[i], k = step || Math.max(1, maxBuy(s, i)), cost = costOf(s, i, k), slow = throttle(i, ld) < 1;
    rows.push([
      [' ' + POOLS[i].name.padEnd(15)],
      [`${cnt(c)}/${cnt(nextMilestone(c))}`.padEnd(13)],
      [(c ? fmt(poolRate(s, i) + m) : '-').padStart(9)],
      [(c ? (100 * 10 ** (poolRate(s, i) - base)).toFixed(1) + '%' : '-').padStart(8), gray],
      [((step ? '' : '+' + cnt(k) + ' ') + fmt(cost)).padStart(15), priceColor(s, cost)],
      ['  ' + (!c ? 'Pending' : slow ? 'Throttled' : 'Running'), !c ? gray : slow ? yellow : cyan],
    ]);
  }
  return {
    head: ` ${'POOL'.padEnd(15)}${'READY'.padEnd(13)}${'TOK/S'.padStart(9)}${'SHARE'.padStart(8)}${('SCALE ' + STEP_NAMES[ui.step]).padStart(15)}  STATUS`,
    rows,
    desc: i => {
      const P = POOLS[i], c = s.pools[i], k = throttle(i, ld), hot = RES.findIndex((_, r) => P.use[r] && 1 / ld[r] === k);
      if (c && k < 1) return `${P.name}: slowed to ${asPct(k)} by ${RES[hot].id} load ${asPct(ld[hot])}, add ${RES[hot].id}-quota`;
      const uses = RES.map(({ id }, r) => [id, P.use[r] * (c || 1) / capacity(s, r)]).filter(([, x]) => x > 0).map(([id, x]) => `${id} ${x < 0.01 ? '<1%' : asPct(x)}`);
      return `${P.name}: ${fmt(P.p + milestones(c) * LOG2 + m)}/s each, ${c ? `x2 at ${cnt(nextMilestone(c))}, uses` : '+1 uses'} ${uses.join(' ')}`;
    },
  };
}
function pluginTable(s) {
  return {
    head: ` ${'PLUGIN'.padEnd(17)}${'VERSION'.padEnd(10)}${'SCOPE'.padEnd(12)}${'PRICE'.padStart(10)}   DESCRIPTION`,
    rows: PLUGINS.map(p => {
      const l = level(s, p), maxed = p.max && l >= p.max, price = priceOf(s, p);
      const ver = p.id === 'burst' ? (s.burst > 0 ? 'active' : '-') : l ? `${l}.0.0` : '-';
      return [[' ' + p.name.padEnd(17)], [ver.padEnd(10)], [p.scope.padEnd(12), gray],
        [(maxed ? 'latest' : fmt(price)).padStart(10), maxed ? gray : priceColor(s, price)], ['   ' + p.desc]];
    }),
    desc: i => `${PLUGINS[i].name}: ${PLUGINS[i].more(s, level(s, PLUGINS[i]))}`,
  };
}
const hint = (k, d) => `${cyan('<' + k + '>')} ${d}`;
function titleBar(s, W) {
  const hpa = s.lv.hpa ? (s.auto ? 'on' : 'off') : 'n/a';
  return inv(lr(` inferd ${VERSION} | prod-apne2 | slot-${slot} | gen-${s.gen} | hpa ${hpa}` + (s.burst > 0 ? ` | burst ${mmss(s.burst)}` : ''),
    `up ${dur((Date.now() - session) / 1000)}  ${new Date().toTimeString().slice(0, 8)} `, W));
}
function tokenLine(s, W) { // 보유 토큰 / 보유 한도. 꺼 둔 동안의 보상으로 한도를 넘겨도 100%다
  const cap = tokenCap(s), pct = isFull(s) ? 100 : Math.floor(100 * 10 ** (s.tokens - cap));
  return ` ${gray('TOKENS')} ${bold(fmt(s.tokens).padEnd(8))} ${meter(pct, Math.min(100, W - 36))} ${String(pct).padStart(3)}% of ${fmt(cap)}`;
}
const shownLoad = (m, load) => (load > 1 ? Math.max(101, m) : Math.min(100, Math.max(0, m))); // 흔들려 보여도 100%를 넘었는지는 실제와 같게
function resLine(s, W) {
  const ld = loads(s), net = `  ${gray('NET')} ${M.net.toFixed(2)}Gb/s`;
  const bars = ' ' + RES.map(({ id }, r) => { const v = shownLoad(M[id], ld[r]); return `${gray(id.toUpperCase())} ${meter(v, 10)} ${String(Math.min(999, Math.round(v))).padStart(2)}%`; }).join('  ');
  return bars + (width(plain(bars + net)) < W ? net : '');
}
function gameView() {
  const [W, H] = dims(), s = S, gain = paramsGain(s);
  const L = [titleBar(s, W), tokenLine(s, W),
    ` ${gray('THROUGHPUT')} ${bold(fmt(tps(s)) + '/s')}   ${gray('PARAMS')} ${fx(s.params)} ${gray(`(+${fx(s.params + LOG2)}%)`)}   ${gray('RETRAIN')} ${gte(gain, 0) ? green('+' + fx(gain)) : gray('-')}`,
    resLine(s, W)];
  if (H >= 24) L.push('');
  const tb = ui.view ? pluginTable(s) : poolTable(s);
  ui.sel = Math.min(ui.sel, tb.rows.length - 1);
  L.push(bold(tb.head));
  tb.rows.forEach((cells, i) => L.push(i === ui.sel ? inv(cells.map(c => c[0]).join('').padEnd(W)) : cells.map(([x, f]) => (f ? f(x) : x)).join('')));
  L.push(ui.note && !ui.page ? yellow(' ' + ui.note) : cyan(' ' + tb.desc(ui.sel)));
  L.push(...guide(s, W, H - L.length - 3)); // 구분선, 로그 1줄, 하단 키 안내 자리는 남긴다
  if (H - L.length > 2) L.push(gray(' ' + '-'.repeat(W - 2))); // 자리가 모자라면 구분선보다 로그 한 줄이 먼저다
  const room = H - L.length - 1;
  if (room > 0) L.push(...logs.slice(-room).map(l => ' ' + l));
  while (L.length < H - 1) L.push('');
  L.push(ui.ask ? yellow(' ? ' + ui.ask.text + ' (y/N)') : ' ' + [hint('s', 'settings'), hint('enter', ui.view ? 'install' : 'scale'), ui.view ? '' : hint('x', STEP_NAMES[ui.step]),
    hint('tab', ui.view ? 'pools' : 'plugins'), hint('`', 'tests'), hint('r', 'retrain'), hint('space', 'batch')].filter(Boolean).join('  '));
  return L;
}

// ------------------------------------------------------------------ status 창: 토큰 시계열
const METRICS = ['tokens', 'lifetime', 'throughput']; // 표본의 1, 2, 3번째 값
const tabs = (names, on) => names.map((x, i) => (i === on ? inv : gray)(` ${x} `)).join('');
function statusView() {
  const [W, H] = dims(), s = S, k = ui.metric + 1, span = SPANS[ui.span], n = span.ticks.length;
  const L = [titleBar(s, W), tokenLine(s, W), ...(H >= 24 ? [resLine(s, W), ''] : [])], w = W - 13, h = H - L.length - 5;
  const now = [s.tokens, s.total, tps(s)][ui.metric], past = columns(series(s.hist, ui.span), k, Date.now() / 1000, span.step * KEEP, w, span.step);
  const vals = [...past.slice(0, -1), now], seen = vals.filter(x => x !== null), ax = axis(seen), label = f => fmt(ax.at(f)).padStart(9); // 맨 오른쪽 칸은 지금 값
  const stats = [['now', now], ['min', Math.min(...seen)], ['avg', mean(seen.map(x => [x]), 0)], ['max', Math.max(...seen)]];
  L.push(` ${tabs(METRICS, ui.metric)}   ${tabs(SPANS.map(x => x.name), ui.span)}   ${gray(ax.log ? 'log scale' : 'linear scale')}`);
  L.push(' ' + stats.map(([t, x]) => `${gray(t)} ${bold(fmt(x))}`).join('   '));
  plot(vals.map(x => (x === null ? null : ax.y(x))), h).forEach((row, r) =>
    L.push(`${gray(r % 4 ? ' '.repeat(9) : label((h - r) / h))} ${gray('|')}${row.replace(/:+/g, x => gray(x)).replace(/[_'-]+/g, x => green(x))}`));
  const at = i => Math.round(w * i / n), rule = Array.from({ length: w }, (_, x) => (x && span.ticks.some((_, i) => at(i) === x) ? '+' : '-')).join('');
  L.push(gray(`${label(0)} +${rule}`));
  L.push(gray(' '.repeat(11) + span.ticks.reduce((line, t, i) => line.padEnd(at(i)) + t, '').padEnd(w - 3) + 'now'));
  L.push(' ' + [hint('tab', 'metric'), hint('left/right', 'range'), hint('`', 'tests'), hint('s', 'back')].join('  '));
  return L;
}

// ------------------------------------------------------------------ 설정 팝업
const cycle = (list, cur, d) => list[(list.indexOf(cur) + d + list.length) % list.length];
const setRate = (key, list) => d => { cfg = { ...cfg, [key]: cycle(list, cfg[key], d) }; saveConfig(); };
const rateName = x => (x ? `x${x}` : 'off');
const SETTINGS = [ // turn = 값 바꾸기 (좌우 키, Enter), run = 실행 (Enter)
  { name: 'log rate', desc: 'new lines on this console', value: () => rateName(cfg.logRate), turn: setRate('logRate', LOG_RATES) },
  { name: 'test rate', desc: 'new lines on the tests screen', value: () => rateName(cfg.testRate), turn: setRate('testRate', RATES) },
  { name: 'quickstart', desc: 'guide panel under the table', value: () => (TUT[S.tut] ? 'on' : 'off'), turn: toggleGuide },
  { name: 'status', desc: 'token metrics over time', run: () => { ui.page = 'status'; } },
  { name: 'help', desc: 'terms and keys', run: () => { ui.page = 'help'; } },
  { name: 'save', desc: 'write a checkpoint now', run: () => { ui.note = persist(true) ? `saved slot-${slot}` : 'save failed, see the log'; } },
  { name: 'main menu', desc: 'save and detach this workspace', run: detach },
];
const BOX_W = 58; // 테두리 안쪽 폭
function settingsBox() {
  const row = s => ` |${fit(s, BOX_W)}| `, rule = t => ` +${t.padEnd(BOX_W, '-')}+ `;
  return [rule('- settings '),
    ...SETTINGS.map((x, i) => {
      const line = `${x.name.padEnd(12)}${(x.value ? `< ${x.value()} >` : '').padEnd(12)}`;
      return row(i === ui.item ? ` ${cyan('> ' + line + x.desc)}` : `   ${line}${gray(x.desc)}`);
    }),
    row(ui.note ? ` ${yellow(ui.note)}` : ''),
    row(` ${hint('arrows', 'select/change')}  ${hint('enter', 'run')}  ${hint('s', 'close')}`),
    rule('')];
}
function overlay(lines, box, W, H) { // 뒤 화면을 살린 채 상자를 겹친다. 위쪽 게이지 네 줄은 가리지 않는다
  const w = width(plain(box[0])), x = (W - w) >> 1, y = Math.max(5, (H - box.length) >> 1);
  return lines.map((l, i) => (box[i - y] ? cut(l, 0, x) + box[i - y] + cut(l, x + w, W) : l));
}

function frame() { // 지금 보여 줄 화면 (줄 배열)
  if (ui.screen !== 'game') return menuView();
  if (ui.boss) return bossView();
  if (ui.page === 'help') return HELP;
  const [W, H] = dims();
  if (W < 72 || H < 18) return ['', ` terminal too small (${W + 1}x${H}), need at least 73x18`, '', gray(' resize the panel, or ctrl-c to save and exit')];
  if (ui.page === 'status') return statusView();
  return ui.page === 'settings' ? overlay(gameView(), settingsBox(), W, H) : gameView();
}
const render = () => paint(frame());

// ------------------------------------------------------------------ 동작
function startGame(n, s, resumed) {
  Object.assign(ui, { screen: 'game', sel: 0, view: 0, ask: null, note: '', page: '', item: 0, boss: false, full: false, seen: {} });
  S = s;
  slot = n;
  loads(s).forEach((x, r) => { M[RES[r].id] = x * 100; });
  logs.length = 0;
  session = lastSave = Date.now();
  log('INFO', 'inferd', `control plane v${VERSION} started, pid=${process.pid}`);
  log('INFO', 'inferd', `slot-${n} attached, model gen-${s.gen} (s: settings, help)`);
  const b = resumed && backfill(s);
  if (b) log('INFO', 'checkpoint', `restored after ${dur(b[0])} offline, backfilled ${fmt(b[1])} tok (sync ${Math.round(b[2] * 100)}%)`);
  tutCheck(s);
  persist();
}
function persist(manual) {
  try {
    save(S, slot);
    if (manual) { log('INFO', 'checkpoint', `saved slot-${slot}`); ui.seen.save = true; }
    return true;
  } catch (e) {
    log('ERROR', 'checkpoint', `save failed: ${e.message}`);
    return false;
  }
}
function detach() { // 저장하고 메인 메뉴로. 저장에 실패하면 게임에 남는다
  if (!persist()) return void (ui.note = 'save failed, see the log');
  S = null;
  Object.assign(ui, { screen: 'menu', sel: 0, page: '' });
}
function toggleGuide() {
  S.tut = TUT[S.tut] ? TUT.length : 0;
  log('INFO', 'quickstart', S.tut ? 'guide closed' : 'guide reopened');
}
function toggleBoss() { // 돌아오면 보던 창 그대로다
  ui.boss = !ui.boss;
  if (!ui.boss) return void (ui.seen.boss = true);
  boss.start = Date.now() - boss.done * LOOP_MS / (TEST_LINES * cfg.testRate); // 경과 시간을 진행률과 맞춘다
}
const tpLog = (i, before) => { const d = milestones(S.pools[i]) - milestones(before); if (d > 0) log('INFO', POOLS[i].name, `tensor-parallel degree up, throughput x${fx(d * LOG2)}`); };
function scale(i) {
  const P = POOLS[i], before = S.pools[i], k = STEPS[ui.step] || Math.max(1, maxBuy(S, i)), cost = costOf(S, i, k);
  const was = loads(S);
  if (!buyPool(S, i, k)) return void (ui.note = `${P.name} +${cnt(k)} ${needs(S, cost)}`);
  log('INFO', 'scheduler', `scaled ${P.name} ${cnt(before)} -> ${cnt(S.pools[i])} replicas (-${fmt(cost)} tok)`);
  tpLog(i, before);
  loads(S).forEach((x, r) => { if (x > 1 && was[r] <= 1) log('WARN', 'scheduler', `${RES[r].id} load ${asPct(x)}, throttled, add ${RES[r].id}-quota`); });
}
function install(i) {
  const p = PLUGINS[i], err = buyPlugin(S, p);
  if (err) return void (ui.note = `${p.name}: ${err}`);
  if (p.id === 'hpa') S.auto = true;
  log('INFO', 'plugins', p.id === 'burst' ? `burst-capacity on: throughput x${BURST_X} for ${BURST_SEC / 60}m` : `installed ${p.name}@${level(S, p)}.0.0`);
}
function batch() {
  const now = Date.now();
  if (now - lastBatch < 1000) return log('WARN', 'gateway', 'POST /v1/batch 429 Too Many Requests (retry-after: 1s)');
  if (isFull(S)) return log('WARN', 'gateway', 'POST /v1/batch 507 Insufficient Storage');
  lastBatch = now;
  const g = intake(S, Math.max(lg(5), tps(S)));
  log('INFO', 'gateway', `POST /v1/batch 200 ${rand(30, 120)}ms +${fmt(g)} tok`);
}
function askRetrain() {
  const g = paramsGain(S);
  if (!gte(g, 0)) return void (ui.note = `retrain: next param at ${fmt(nextParamAt(S))} lifetime tok (now ${fmt(S.total)})`);
  ui.ask = {
    text: `retrain for +${fx(g)} params? clears all but persistent plugins`,
    yes: () => {
      retrain(S);
      ui.sel = 0;
      log('INFO', 'trainer', `model gen-${S.gen} deployed with ${fx(S.params)} params (+${fx(S.params + LOG2)}% throughput)`);
      persist();
    },
  };
}

// ------------------------------------------------------------------ 입력
const KEYS = { '\x1b[A': 'up', '\x1bOA': 'up', '\x1b[B': 'down', '\x1bOB': 'down', '\x1b[C': 'right', '\x1bOC': 'right', '\x1b[D': 'left', '\x1bOD': 'left', '\r': 'enter', '\n': 'enter', '\t': 'tab', '\x1b': 'esc', ' ': 'space', '\x03': 'ctrl-c' };
const JAMO = {}; // 한글 입력 상태로 눌린 키를 영문 자판 글자로 (두벌식)
'ㅂqㅈwㄷeㄱrㅅtㅛyㅕuㅑiㅐoㅔpㅁaㄴsㅇdㄹfㅎgㅗhㅓjㅏkㅣlㅋzㅌxㅊcㅍvㅠbㅜnㅡm'.replace(/(.)(.)/g, (_, h, k) => (JAMO[h] = k));
JAMO['₩'] = '`'; // 맥 한글 자판의 ` 자리

const BOSS_KEYS = ['`', 'esc'];
function onKey(k) {
  if (k === 'ctrl-c') return exit();
  const { ask } = ui;
  Object.assign(ui, { ask: null, note: '' });
  if (ui.screen === 'game' && BOSS_KEYS.includes(k)) return toggleBoss(); // 질문이나 창이 떠 있어도 위장 화면이 먼저다
  if (ask) { if (k === 'y' || k === 'Y') ask.yes(); return; }
  if (ui.screen === 'game') gameKey(k); else menuKey(k);
}
function menuKey(k) {
  const n = ui.screen === 'menu' ? 3 : 4;
  if (k === 'up' || k === 'k') return void (ui.sel = (ui.sel + n - 1) % n);
  if (k === 'down' || k === 'j') return void (ui.sel = (ui.sel + 1) % n);
  if (k === 'q' || k === 'esc') return ui.screen === 'menu' ? exit() : void Object.assign(ui, { screen: 'menu', sel: 0 });
  if (k !== 'enter') return;
  if (ui.screen === 'menu') {
    if (ui.sel === 2) return exit();
    const mode = ui.sel ? 'resume' : 'new', slots = [1, 2, 3].map(slotInfo);
    return void Object.assign(ui, { screen: 'slots', mode, slots, sel: mode === 'resume' ? Math.max(0, slots.findIndex(x => x.s)) : 0 });
  }
  if (ui.sel === 3) return void Object.assign(ui, { screen: 'menu', sel: 0 });
  const n2 = ui.sel + 1, x = ui.slots[ui.sel];
  if (ui.mode === 'resume') {
    if (x.s) startGame(n2, x.s, true); else ui.note = `slot-${n2}: ${x.bad ? 'checkpoint unreadable' : 'empty'}`;
  } else if (x.s || x.bad) {
    ui.ask = { text: `slot-${n2} already has a workspace. Overwrite it?`, yes: () => startGame(n2, newState(), false) };
  } else startGame(n2, newState(), false);
}
function settingsKey(k) {
  const n = SETTINGS.length, it = SETTINGS[ui.item];
  if (k === 'up' || k === 'k') ui.item = (ui.item + n - 1) % n;
  else if (k === 'down' || k === 'j') ui.item = (ui.item + 1) % n;
  else if (k === 's') ui.page = '';
  else if (k === 'enter') (it.run || it.turn)(1);
  else if (it.turn && (k === 'left' || k === 'h')) it.turn(-1);
  else if (it.turn && (k === 'right' || k === 'l')) it.turn(1);
}
function statusKey(k) {
  const n = SPANS.length;
  if (k === 'tab' || k === 'p') ui.metric = (ui.metric + 1) % METRICS.length;
  else if (k === 'left' || k === 'h') ui.span = (ui.span + n - 1) % n;
  else if (k === 'right' || k === 'l') ui.span = (ui.span + 1) % n;
  else if (k === 's') ui.page = 'settings';
}
const PAGE_KEYS = { settings: settingsKey, status: statusKey, help: () => { ui.page = 'settings'; } };
function gameKey(k) {
  if (ui.boss) return; // 위장 화면에서는 돌아오는 키만 받는다
  if (ui.page) return PAGE_KEYS[ui.page](k);
  const n = ui.view ? PLUGINS.length : visiblePools(S), act = i => (ui.view ? install(i) : scale(i));
  if (k === 'up' || k === 'k') ui.sel = (ui.sel + n - 1) % n;
  else if (k === 'down' || k === 'j') ui.sel = (ui.sel + 1) % n;
  else if (k === 'enter') act(ui.sel);
  else if (/^[0-9]$/.test(k)) { const i = (Number(k) + 9) % 10; if (i < n) { ui.sel = i; act(i); } }
  else if (k === 'tab' || k === 'p') { ui.view ^= 1; ui.sel = 0; }
  else if (k === 'x') ui.step = (ui.step + 1) % STEPS.length;
  else if (k === 'a') {
    if (!S.lv.hpa) ui.note = 'hpa-autoscaler plugin is not installed (Tab -> PLUGINS)';
    else { S.auto = !S.auto; log('INFO', 'hpa', `autoscaling ${S.auto ? 'enabled' : 'disabled'}`); }
  }
  else if (k === 'r') askRetrain();
  else if (k === 'space') batch();
  else if (k === 's') ui.page = 'settings';
}

// ------------------------------------------------------------------ 메인 루프
function loop() {
  const now = Date.now();
  if (S) {
    tick(S, Math.max(0, (now - last) / 1000)); // 시계가 뒤로 가도 음수 dt는 버린다
    tutCheck(S);
    if (S.lv.hpa && S.auto && now - lastAuto >= 1000) {
      lastAuto = now;
      const before = S.pools.slice(), got = Object.entries(autoscale(S));
      if (got.length) log('INFO', 'hpa', 'scaled ' + got.map(([k, v]) => `${k} +${v}`).join(', '));
      POOLS.forEach((_, i) => tpLog(i, before[i]));
    }
    const full = isFull(S) && !(S.lv.hpa && S.auto); // hpa가 켜져 있으면 바로 쓰거나 한도를 늘리므로 알리지 않는다
    if (full && !ui.full) log('WARN', 'gateway', 'token capacity full, add token-quota');
    ui.full = full;
    S.hist = record(S.hist, Math.floor(now / 1000), [S.tokens, S.total, tps(S)]);
    if (now - lastSave >= 15000) { lastSave = now; persist(); }
    for (let n = lineCount(LOG_LINES * cfg.logRate); n > 0; n--) noise();
    if (ui.boss) for (let n = lineCount(TEST_LINES * cfg.testRate); n > 0; n--) bossStep();
    loads(S).forEach((x, r) => { const k = RES[r].id; M[k] += (x * 100 - M[k]) * 0.2 + (Math.random() - 0.5) * 8; });
    M.net = Math.max(0.1, M.net + (Math.random() - 0.5) * 0.2);
  }
  last = now;
  render();
}
function exit() {
  let err = crash;
  if (S) try { save(S, slot); } catch (e) { err = err || e; }
  out.write(`${CSI}0m${CSI}?25h${CSI}?1049l`);
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  if (err) console.error('inferd:', err.stack || err.message);
  process.exit(err ? 1 : 0);
}
function main() {
  if (process.argv.includes('--selftest')) return selftest();
  if (!process.stdin.isTTY || !out.isTTY) {
    console.error('inferd: interactive terminal required (Git Bash/mintty: winpty node inferd.js)');
    process.exit(1);
  }
  cfg = loadConfig();
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => {
    for (const t of d.match(/\x1b\[[\d;]*[A-Za-z~]|\x1bO.|[\s\S]/gu) || []) onKey(KEYS[t] || JAMO[t] || t);
    render();
  });
  out.on('resize', () => { prev = []; out.write(CSI + '2J'); render(); });
  ['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(sig => process.on(sig, exit));
  process.on('uncaughtException', e => { crash = e; exit(); });
  out.write(`${CSI}?1049h${CSI}?25l${CSI}2J`);
  setInterval(loop, LOOP_MS);
  render();
}

// ------------------------------------------------------------------ 자체 점검
const near = (a, b) => { if (!(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)))) throw new Error(`${a} != ${b}`); };
function testMath(assert) {
  near(10 ** add(lg(2), lg(3)), 5);
  near(10 ** sub(lg(5), lg(3)), 2);
  assert.strictEqual(sub(lg(3), lg(5)), ZERO);
  assert.strictEqual(add(ZERO, ZERO), ZERO);
  assert.deepStrictEqual([ZERO, lg(5), lg(1234), lg(999999), 40, 1e5].map(fmt), ['0', '5.00', '1.23K', '1.00M', '1.00e40', '1.00e100000']);
  assert.strictEqual(fmt(priceOf(newState(), plugin('token'))), '500'); // 499.999…를 499로 자르지 않는다
  assert.deepStrictEqual([Infinity, NaN].map(fmt), ['inf', 'inf']);
  assert.deepStrictEqual([0, 9, 10, 25, 49, 50, 100, 149, 150].map(milestones), [0, 0, 1, 2, 2, 3, 4, 4, 5]);
  const s = { ...newState(), pools: POOLS.map(() => 37) };
  for (const t of [0.5, 2, 3.3, 7, 40, 400, 5e5]) {
    s.tokens = t;
    POOLS.forEach((_, i) => {
      const k = maxBuy(s, i);
      assert(k === 0 || gte(s.tokens, costOf(s, i, k)), 'maxBuy overshoots');
      assert(!gte(s.tokens, costOf(s, i, k + 1)), 'maxBuy undershoots');
    });
  }
}
function testRules(assert) {
  const t = newState();
  t.burst = 10;
  tick(t, 30); // burst 10초(x3) + 평소 20초 = 0.5 tok/s * 50초
  near(10 ** t.tokens, 25);
  const s = newState();
  Object.assign(s, { tokens: lg(1e6), total: lg(1e14), pools: POOLS.map(() => 37) });
  Object.assign(s.lv, { hpa: 1, flash: 3, cpu: 4, mem: 4, gpu: 4, token: 5 });
  near(10 ** nextParamAt(newState()), 1e8); // 첫 param은 누적 1e8 토큰
  retrain(s); // ephemeral(용량, 한도 포함)은 초기화, persistent는 유지
  assert.deepStrictEqual([s.gen, s.tokens, s.pools[0]], [2, ZERO, 1]);
  assert.deepStrictEqual(s.lv, { ...newState().lv, hpa: 1 });
  near(10 ** s.params, 1000); // 10 * sqrt(1e14 / 1e10)
  const g = newState();
  g.pools[0] = 12;
  tutCheck(g); // 이미 해 둔 단계(토큰, 3대, 10대)는 바로 지나가고 gpu-t4 단계에서 멈춘다
  assert.strictEqual(g.tut, 3);
}
function testResources(assert) {
  const s = newState();
  s.pools[0] = 30; // cpu 4 * 30 = 120, 용량과 같다
  assert.deepStrictEqual(loads(s), [1, 30 / 80, 0]);
  near(10 ** tps(s), 30 * 0.5 * 4); // 100%까지는 깎이지 않는다 (30대 = x4)
  s.pools[0] = 40;
  near(10 ** tps(s), 40 * 0.5 * 4 / (160 / 120)); // 넘긴 비율만큼만 깎인다
  s.lv.cpu = 1; // 용량 x1.5
  near(10 ** tps(s), 40 * 0.5 * 4);
  const g = newState();
  g.pools[0] = 10; g.pools[1] = 40; // gpu 160/80. cpu-worker는 gpu를 쓰지 않으므로 그대로다
  near(10 ** poolRate(g, 0), 10 * 0.5 * 2);
  near(10 ** poolRate(g, 1), 40 * 5 * 4 / 2);
  assert(RES.every((R, r) => R.cap * (1 - HPA_TARGET) >= Math.max(...POOLS.map(P => P.use[r]))), '한 대도 못 넣는데 hpa가 용량을 늘리지 않는 틈이 있다');
}
function testTokenCap(assert) {
  const s = newState();
  s.pools[0] = 20;
  Object.assign(s, { tokens: lg(999), total: lg(5000) });
  tick(s, 5);
  near(10 ** s.tokens, 1000); // 한도에서 멈추고
  near(10 ** s.total, 5001); // 누적도 실제로 받은 만큼만 는다
  tick(s, 5);
  near(10 ** s.total, 5001);
  s.saved = Date.now() - 3600e3;
  assert(backfill(s), '오프라인 보상');
  const rich = s.tokens;
  assert(10 ** rich > 5000, '오프라인 보상은 한도를 넘겨도 전부 받는다');
  tick(s, 5);
  assert.strictEqual(s.tokens, rich); // 넘친 잔액은 줄지도 늘지도 않는다
  tick(s, 3600); // 노트북 절전처럼 오래 멈췄다 깨어난 시간의 몫도 한도를 넘겨 받는다
  assert(s.tokens > rich + 0.1);
  s.lv.token = 2;
  near(10 ** tokenCap(s), 1e5);
  const e = newState();
  e.pools[0] = 20;
  e.tokens = lg(990);
  tick(e, 9);
  assert.strictEqual(buyPlugin(e, plugin('flash')), ''); // 가격이 한도와 똑같아도 살 수 있다
}
function testAutoscale(assert) {
  const s = newState();
  Object.assign(s, { tokens: lg(500), lv: { ...s.lv, hpa: 1 } });
  const run = (sec, goal) => { // 용량을 넘기지 않으면서 goal번째 풀까지 스스로 연다
    for (let t = 0; t < sec; t++) {
      tick(s, 1);
      autoscale(s);
      assert(loads(s).every(x => x <= 1), 'hpa가 용량을 넘겼다');
      if (s.pools[goal]) return t;
    }
    return assert.fail(`${sec}초 안에 ${POOLS[goal].name}을 열지 못했다 (보유 ${s.pools}, lv ${JSON.stringify(s.lv)})`);
  };
  run(1200, 3);
  assert(s.lv.cpu > 0 && s.lv.gpu > 0 && s.lv.token > 0, 'hpa가 용량과 한도를 늘린다');
  Object.assign(s, { params: 15 }); // 재학습 직후 수입이 한도보다 훨씬 커도 막히지 않는다
  retrain(s);
  run(600, 9);
  const over = newState(); // 용량 300% 이상, 잔액이 한도의 1000배여도 구매가 끊기지 않는다
  Object.assign(over, { tokens: 6, pools: over.pools.map((_, i) => (i < 2 ? 90 : 0)), lv: { ...over.lv, hpa: 1 } });
  for (let t = 0; t < 600; t++) { tick(over, 1); autoscale(over); }
  assert(loads(over).every(x => x <= 1) && over.pools[3] > 0, `hpa가 멈췄다: ${over.pools}, lv ${JSON.stringify(over.lv)}`);
}
function testHistory(assert) {
  let h = newState().hist;
  for (let t = 0; t < 7200; t++) h = record(h, 1e9 + t, [t % 10 < 5 ? ZERO : lg(200), lg(1 + t), 2]);
  assert.deepStrictEqual(h.map(rows => rows.length), [KEEP, KEEP, 10, 2]);
  assert(h[0].every((r, i) => !i || r[0] - h[0][i - 1][0] === SPANS[0].step));
  assert(Math.abs(10 ** h[2][5][1] - 100) < 2, '윗단은 실제 값의 평균이다 (0과 200이 반반)');
  assert(validHist(h) && !validHist([[], [], [], [['x', 1, 1, 1]]]) && !validHist(undefined));
  const end = h[0][KEEP - 1][0], full = h.map((rows, i) => Array.from({ length: KEEP }, (_, k) => [1e9 + k * SPANS[i].step, 12.345, 12.345, 12.345]));
  assert(JSON.stringify(full).length < 20480, '기록이 저장 파일을 20KB 넘게 키운다');
  assert.strictEqual(series(h, 3).slice(-1)[0][0], end); // 긴 구간도 가장 최근 표본까지 이어진다
  const gap = [...h[0].slice(0, 40), ...h[0].slice(80)], cols = columns(gap, 1, end, 600, 60, 5);
  assert.strictEqual(cols.length, 60);
  assert(cols.slice(25, 38).every(x => x === null) && cols[0] !== null && cols[59] !== null, '꺼 둔 구간은 비운다');
  let d = newState().hist;
  const day = 86400, play = (from, v) => { for (let t = from; t < from + 900; t++) d = record(d, t, [v, v, v]); };
  play(1e9, 1); play(1e9 + day, 6);
  d.forEach((rows, i) => assert(rows.length && rows.every(r => r[1] === (r[0] < 1e9 + day ? 1 : 6)), `${SPANS[i].name}: 꺼 둔 시간의 앞뒤가 섞였다`));
  play(1e9 + 2000, 3); // 시계를 뒤로 돌리면 미래의 표본은 버리고 이어서 기록한다
  assert(d.every((rows, i) => rows.every((r, k) => r[0] < 1e9 + 2900 && (!k || r[0] > rows[k - 1][0]))) && lastAt(d[0]) >= 1e9 + 2895, '시계가 뒤로 간 뒤 기록이 꼬인다');
}
function testPlot(assert) {
  assert.deepStrictEqual(plot([0, 0.5, 1, null], 2), ["  ' ", "_': "]);
  const lin = axis([lg(50), lg(100), null]), log = axis([lg(1), lg(10), lg(1e6)]), flat = axis([ZERO, ZERO]);
  assert.deepStrictEqual([lin.log, log.log, flat.log], [false, true, false]);
  near(lin.y(lg(100)), 1); near(10 ** lin.at(1), 100);
  near(log.y(lg(1e3)), 0.5); near(log.at(0.5), 3);
  assert.deepStrictEqual([flat.y(ZERO), fmt(flat.at(1))], [0, '0']);
  assert(axis([5, 5, 5]).y(5) <= 1 && Number.isFinite(axis([ZERO, 4]).y(4)));
  assert([400, 400.2, 401].every(x => { const y = axis([400, 400.2, 401]).y(x); return y >= 0 && y <= 1; }), '1e308을 넘는 값');
}
function testText(assert) {
  assert.deepStrictEqual(wrap('가나 다라 ab cd', 5), ['가나', '다라', 'ab cd']);
  assert.strictEqual(plain(fit('가나다', 5)), '가나 ');
  assert.strictEqual(plain(cut(green('가나') + 'abc', 1, 6)), ' 나ab'); // 경계에 걸린 한글 반쪽은 공백
  assert(cut(green('abcdef'), 3, 6).startsWith(CSI + '32m'), '잘린 앞부분의 색을 이어받는다');
  assert.strictEqual(plain(cut('ab', 4, 8)), '    ');
  assert.deepStrictEqual([0, 100, 105, 1e6].map(p => plain(meter(p, 10))), [`[${' '.repeat(10)}]`, ...Array(3).fill(`[${'|'.repeat(10)}]`)]);
  assert.strictEqual(lineCount(0), 0);
  for (let i = 0; i < 50; i++) assert([2, 3].includes(lineCount(2.8)));
}
function testSave(assert) {
  const s = newState();
  s.hist = record(s.hist, 1e9, [1, 2, 3]);
  for (let i = 0; i < 30; i++) save(s, 2); // 연달아 덮어써도 (Windows 파일 잠금) 실패하지 않아야 한다
  assert.deepStrictEqual(load(2), s);
  assert.strictEqual(load(3), null);
  fs.writeFileSync(slotFile(1), '{"tokens":"x"}');
  assert.throws(() => load(1));
  fs.writeFileSync(slotFile(1), JSON.stringify({ ...s, v: 1 }).replace(/"tokens":[^,]+/, '"tokens":1e999'));
  assert.throws(() => load(1), /corrupt/);
  const long = Array.from({ length: KEEP + 1 }, (_, i) => [1e9 + i, 1, 1, 1]);
  for (const hist of [null, 'x', [[1], 'x'], [[], [], [], [[1, 2, 3, null]]], [[], [], [], [[1, 2, 3, 1e306]]], [[], [], [], long]]) { // 기록만 깨졌으면 기록만 버리고 알린다
    fs.writeFileSync(slotFile(1), JSON.stringify({ ...s, hist }));
    ui.note = '';
    assert.deepStrictEqual(load(1), { ...s, hist: newState().hist });
    assert(/slot-1.*history/.test(ui.note), `기록을 버렸는데 알리지 않는다: ${JSON.stringify(hist).slice(0, 40)}`);
  }
  ui.note = '';
  for (const bad of [{ tokens: 1e300 }, { params: 1e308 }, { gen: 'x' }, { burst: 'x' }, { played: {} }, { lv: { flash: 1e308 } }, { lv: { cpu: 0.5 } }, { v: 1, pools: [1e308, 1e308] }, { pools: [-1] }]) {
    fs.writeFileSync(slotFile(1), JSON.stringify({ ...s, ...bad })); // 유한한 숫자라도 말이 안 되는 값이면 계산이 멈추거나 죽는다
    assert.throws(() => load(1), /corrupt/, JSON.stringify(bad));
  }
  fs.writeFileSync(slotFile(1), JSON.stringify({ ...s, tut: 'length' }));
  assert.strictEqual(load(1).tut, TUT.length); // 모르는 단계면 안내를 숨긴다
  const old = { v: 1, saved: Date.now(), gen: 3, played: 9, tokens: 15.2, total: 17, params: 3, pools: [310, 250, 200, 150, 110, 80, 40, 0, 0, 0],
    lv: { flash: 5, spot: 3, hpa: 1, sync: 2, distill: 0 }, auto: true, burst: 0, tut: 9 };
  fs.writeFileSync(slotFile(3), JSON.stringify(old));
  const m = load(3); // 예전 저장은 가진 풀과 토큰에 맞는 용량, 한도를 받아서 생산량이 그대로다
  assert(loads(m).every(x => x <= 1) && gte(tokenCap(m), m.tokens));
  assert.deepStrictEqual([m.v, m.tut, m.lv.flash, m.lv.sync, m.tokens], [2, TUT.length, 5, 2, 15.2]);
  save(m, 3);
  assert.deepStrictEqual(load(3), m); // 두 번 변환하지 않는다
}
function testConfig(assert) {
  assert.deepStrictEqual(loadConfig(), CONFIG); // 파일이 없으면 기본값
  cfg = { ...CONFIG, logRate: 4, testRate: 0.5 };
  saveConfig();
  assert.deepStrictEqual(loadConfig(), cfg);
  for (const bad of ['{', 'null', '[]', '{"logRate":"fast","testRate":0}', '{"logRate":1e9}']) {
    fs.writeFileSync(path.join(saveDir, 'config.json'), bad);
    assert.deepStrictEqual(loadConfig(), CONFIG, bad);
  }
  fs.writeFileSync(configFile(), 'x\x1b[2J\n\x07');
  loadConfig();
  assert(/config\.json/.test(ui.note) && !/[\x00-\x1f]/.test(ui.note), '깨진 파일의 내용이 화면에 섞인다');
  ui.note = '';
  cfg = CONFIG;
}
function testRates(assert) { // 설정한 속도가 실제로 나오는 줄 수에 반영된다
  const grown = rates => {
    cfg = { ...CONFIG, ...rates };
    startGame(1, newState(), false);
    const from = [logs.length, boss.done];
    toggleBoss();
    for (let i = 0; i < 20; i++) loop();
    toggleBoss();
    return [logs.length - from[0], boss.done - from[1]];
  };
  const [fastLogs, fastTests] = grown({ logRate: 8, testRate: 8 }), [noLogs, slowTests] = grown({ logRate: 0, testRate: 0.25 });
  assert(fastLogs >= 40 && fastLogs <= 60, `로그 x8: 20번에 ${fastLogs}줄`); // 0.35 * 8 = 2.8줄씩
  assert.strictEqual(fastTests, 80); // 0.5 * 8 = 4줄씩
  assert(noLogs === 0 && slowTests < 15, `로그 off: ${noLogs}줄, 테스트 x0.25: ${slowTests}줄`);
  cfg = CONFIG;
}
function testMenu(assert) { // 시작 메뉴: 새로 만들기, 덮어쓰기 질문, 이어하기
  [1, 2, 3].forEach(n => fs.rmSync(slotFile(n), { force: true }));
  S = null;
  Object.assign(ui, { screen: 'menu', sel: 0, ask: null, boss: false });
  const text = () => frame().map(plain).join('\n');
  fs.writeFileSync(slotFile(2), 'x\x1b[2J\n\x07');
  onKey('enter'); assert(ui.screen === 'slots' && /slot-1 +<empty>/.test(text()));
  assert(ui.slots[1].bad && !/[\x00-\x1f]/.test(ui.slots[1].text), '깨진 파일의 내용이 화면에 섞인다');
  onKey('enter'); assert(ui.screen === 'game' && S.pools[0] === 1);
  S.pools[0] = 7;
  onKey('s'); ui.item = SETTINGS.length - 1; onKey('enter'); assert.strictEqual(S, null);
  onKey('enter'); onKey('enter'); assert(/Overwrite it\? \(y\/N\)/.test(text()));
  onKey('esc'); assert.deepStrictEqual([ui.ask, ui.screen, ui.boss, S], [null, 'slots', false, null]); // 메뉴에서 Esc는 질문만 닫는다
  onKey('esc'); onKey('down'); onKey('enter'); assert(/> slot-1 +gen-1 /.test(text()));
  onKey('enter'); assert.strictEqual(S.pools[0], 7);
}
function testScreens(assert) { // 최소 크기부터 큰 화면까지: 줄 수, 폭, ASCII, 하단 안내
  const late = { ...newState(), pools: POOLS.map(() => 60), tokens: 21.3, total: 30, params: 9 };
  late.hist = record(late.hist, Math.floor(Date.now() / 1000) - 60, [20, 30, 15]);
  for (const s of [newState(), late]) for (const [c, r] of [[73, 18], [81, 24], [101, 30], [220, 60]]) {
    Object.assign(out, { columns: c, rows: r });
    s.tut = TUT.length; // 한국어 퀵스타트(패널, 완료 로그)를 빼면 전부 ASCII여야 한다
    startGame(1, s, false);
    for (const [page, view] of [['', 0], ['', 1], ['settings', 0], ['status', 0]]) {
      Object.assign(ui, { page, view });
      const L = frame().map(plain), at = `${page || 'game'} view ${view} ${c}x${r}`;
      assert.strictEqual(L.length, r, `${at}: ${L.length}줄`);
      assert(L.every(l => /^[\x20-\x7e]*$/.test(l)), `${at}: ASCII가 아닌 글자`);
      assert(/<[a-z`]+> /.test(L[r - 1]), `${at}: 하단 안내가 없다`);
      assert(L.slice(1, 4).every(l => width(l.trimEnd()) < c), `${at}: 게이지가 잘린다`);
    }
  }
  assert(HELP.every(l => width(plain(l)) <= 72) && HELP.length <= 18, '도움말이 최소 화면을 넘는다');
  Object.assign(out, { columns: 73, rows: 18 });
  Object.assign(ui, { page: '', view: 1 });
  S.tut = 7; // 표가 가장 긴 화면에서도 목표 한 줄은 남는다
  assert(frame().some(l => l.includes(TUT[7].goal(S))) && frame().length === 18, '최소 화면에서 퀵스타트가 사라진다');
  for (const [c, r] of [[72, 17], [40, 6]]) for (const page of ['', 'settings', 'status']) { // 팝업을 연 채 창을 줄여도 멈추지 않는다
    Object.assign(out, { columns: c, rows: r });
    ui.page = page;
    assert(frame()[1].includes('terminal too small'));
  }
  Object.assign(ui, { page: '', view: 0 });
  for (const [W, max] of [[80, 5], [72, 6]]) TUT.forEach((_, i) => { S.tut = i; const g = guide(S, W, 9); assert(g.length <= max && g.every(l => width(plain(l)) <= W), `퀵스타트 ${i + 1}단계가 길다 (${W}칸)`); });
}
function testMessages(assert) { // 할 일을 알려 주는 문구는 가장 좁은 화면(73칸)에서도 잘리면 안 된다
  const short = x => assert(x && width(plain(x)) < 72, `문구가 길다 (${width(plain(x))}칸): ${plain(x)}`);
  const huge = { ...newState(), pools: POOLS.map(() => 1060), tokens: 36.5, params: 12.1 }, roomy = { ...huge, lv: { ...huge.lv, cpu: 20, mem: 20, gpu: 20, token: 34 } };
  for (const s of [newState(), huge, roomy]) {
    for (const tb of [poolTable(s), pluginTable(s)]) tb.rows.forEach((_, i) => short(tb.desc(i)));
    assert(width(plain(resLine(s, 72)).trimEnd()) <= 72, '게이지가 잘린다');
    poolTable(s).rows.forEach(cells => assert(width(cells.map(c => c[0]).join('')) <= 72, `표가 잘린다: ${cells.map(c => c[0]).join('')}`));
  }
  assert(poolTable(huge).rows.every(cells => cells[5][0].trim() === 'Throttled'));
  const hpaStep = TUT.find(x => x.t === '자동 증설'), early = newState();
  assert(/token-quota/.test(hpaStep.goal(early)), 'hpa가 한도보다 비싸면 한도부터 늘리라고 알려 준다');
  early.lv.token = 2;
  assert(/hpa-autoscaler/.test(hpaStep.goal(early)));
  startGame(1, { ...newState(), pools: POOLS.map(() => 60) }, false);
  ui.step = 2;
  POOLS.forEach((_, i) => { scale(i); short(ui.note); });
  PLUGINS.forEach((_, i) => { install(i); short(ui.note); });
  ui.step = 0;
  Object.assign(S, { params: 11.9, total: 34.9 });
  askRetrain(); assert(width(` ? ${ui.ask.text} (y/N)`) <= 72, `질문이 잘린다: ${ui.ask.text}`);
  ui.ask = null;
  Object.assign(S, { params: lg(3), total: lg(999.99e6) });
  askRetrain(); short(ui.note);
  startGame(1, { ...newState(), pools: POOLS.map((_, i) => (i ? 0 : 30)), tokens: lg(999.9) }, false);
  scale(0); // cpu 120/120 -> 124/120
  S.tokens = tokenCap(S);
  last = Date.now();
  loop();
  batch();
  const warned = logs.map(plain).filter(l => /quota|507/.test(l));
  assert.strictEqual(warned.length, 3, `경고 로그: ${warned}`);
  warned.forEach(short);
}
function testKeys(assert) {
  startGame(1, newState(), false);
  const tut = S.tut, at = name => { ui.item = SETTINGS.findIndex(x => x.name === name); }, logged = x => logs.some(l => l.includes(x));
  ['w', 'q', '?', 't'].forEach(onKey); // 옮긴 키는 게임 화면에서 아무 일도 하지 않는다
  assert.deepStrictEqual([ui.screen, ui.page, ui.boss, S.tut, logged('saved slot-1')], ['game', '', false, tut, false]);
  onKey('s');
  S.tokens = lg(500);
  ['1', 'x', 'r', 'space', 'tab'].forEach(onKey); // 팝업이 열려 있으면 뒤쪽 화면을 조작하지 않는다
  assert.deepStrictEqual([ui.page, S.pools[0], ui.step, ui.ask, ui.view], ['settings', 1, 0, null, 0]);
  last = Date.now() - 1000;
  loop(); // 팝업 뒤에서도 게임은 진행된다
  assert(10 ** S.tokens > 500.4);
  for (const page of ['', 'settings', 'status', 'help']) for (const key of ['`', 'esc', JAMO['\u20a9']]) { // 어느 창에서든 위장 화면으로 갔다가 그대로 돌아온다
    ui.page = page;
    onKey(key); assert(ui.boss && !frame().some(l => /inferd|settings|quota|tok\/s/i.test(l)), '위장 화면에 흔적이 있다');
    onKey('1'); onKey('s'); onKey('y'); // 위장 화면에서는 다른 키를 무시한다
    onKey(key); assert.deepStrictEqual([ui.boss, ui.page, S.pools[0]], [false, page, 1]);
  }
  ui.page = '';
  S.total = 12;
  onKey('r'); assert(ui.ask);
  onKey('`'); assert.deepStrictEqual([ui.boss, ui.ask], [true, null]); // 질문이 떠 있어도 위장 화면이 먼저고, 질문은 닫힌다
  onKey('y'); onKey('`'); assert.deepStrictEqual([ui.boss, S.gen], [false, 1]);
  onKey('r'); onKey('n'); assert.deepStrictEqual([ui.ask, S.gen], [null, 1]);
  onKey('r'); onKey('y'); assert.strictEqual(S.gen, 2);
  onKey('s');
  at('save'); onKey('enter'); assert(logged('saved slot-1') && ui.seen.save && ui.note);
  at('log rate'); onKey('right'); assert.strictEqual(loadConfig().logRate, 2);
  onKey('left'); assert.strictEqual(loadConfig().logRate, 1);
  at('quickstart'); onKey('enter'); assert.strictEqual(S.tut, TUT.length);
  onKey('enter'); assert.strictEqual(S.tut, 0);
  at('help'); onKey('enter'); assert.strictEqual(frame(), HELP);
  onKey('x'); assert.strictEqual(ui.page, 'settings');
  at('status'); onKey('enter'); onKey('tab'); onKey('right');
  assert.deepStrictEqual([ui.page, ui.metric, ui.span], ['status', 1, 1]);
  onKey('s'); assert.strictEqual(ui.page, 'settings');
  onKey('s'); assert.strictEqual(ui.page, '');
  onKey('s'); at('main menu'); onKey('enter');
  assert.deepStrictEqual([ui.screen, ui.page, S], ['menu', '', null]);
  assert(load(1), '메뉴로 나가면서 저장한다');
}
function selftest() {
  const assert = require('assert'), { write, columns: c, rows: r } = out;
  saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inferd-'));
  out.write = () => true; // 화면 점검이 그리는 내용은 버린다
  try {
    for (const t of [testMath, testRules, testResources, testTokenCap, testAutoscale, testHistory, testPlot, testText, testSave, testConfig, testRates, testMenu, testScreens, testMessages, testKeys]) t(assert);
  } finally {
    Object.assign(out, { write, columns: c, rows: r });
    fs.rmSync(saveDir, { recursive: true, force: true });
  }
  console.log('selftest ok');
}

if (require.main === module) main();
else module.exports = { POOLS, PLUGINS, RES, ZERO, lg, fmt, fx, newState, tick, tps, costOf, maxBuy, buyPool, buyPlugin, priceOf, autoscale, retrain, paramsGain, milestones, loads, tokenCap, intake };

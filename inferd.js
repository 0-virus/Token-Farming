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
  if (l < -2) return '0';
  if (l < 3) { const v = 10 ** l; return v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : String(Math.floor(v)); }
  let e = Math.floor(l), m = 10 ** (l - e);
  if (m >= 9.995) { m = 1; e++; }
  if (e < 33) return (m * 10 ** (e % 3)).toFixed(2) + SI[Math.floor(e / 3)];
  return m.toFixed(2) + 'e' + (e < 1e9 ? e : fmt(Math.log10(e)));
}
const fx = l => (l < 3 ? String(Math.round(10 ** l * 100) / 100) : fmt(l)); // 배수/정수용: 2, 1.25, 1.02K
const cnt = n => (n < 1e5 ? String(n) : fmt(lg(n)));

// ------------------------------------------------------------------ 콘텐츠
// 노드 풀: [이름, 기본 가격, 대당 tok/s, 가격 증가율]
// 간격은 시뮬레이션으로 맞춤: 하루 9시간 켜 두면 1일차 6종, 2일차 나머지가 열린다
const POOLS = [
  ['cpu-worker', 10, 0.5, 1.07],
  ['gpu-t4', 250, 5, 1.08],
  ['gpu-l40s', 1e4, 60, 1.09],
  ['gpu-a100', 5e5, 800, 1.1],
  ['gpu-h100', 4e7, 1.2e4, 1.11],
  ['gpu-b200', 5e9, 2e5, 1.12],
  ['tpu-pod', 1e12, 3.5e6, 1.13],
  ['hyperscale-dc', 3e14, 6e7, 1.14],
  ['orbital-dc', 1.5e17, 1.1e9, 1.15],
  ['dyson-swarm', 1e20, 2e10, 1.15],
].map(([name, cost, rate, r]) => ({ name, c: lg(cost), p: lg(rate), r, lr: Math.log10(r) }));
const STEPS = [1, 10, 100, 0]; // 0 = 살 수 있는 만큼
const STEP_NAMES = ['x1', 'x10', 'x100', 'max'];
const BURST_X = 3, BURST_SEC = 300;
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
];

// ------------------------------------------------------------------ 규칙
const newState = () => ({
  v: 1, saved: Date.now(), gen: 1, played: 0, tokens: ZERO, total: ZERO, params: ZERO,
  pools: POOLS.map((_, i) => +(i === 0)), lv: { flash: 0, spot: 0, hpa: 0, sync: 0, distill: 0 }, auto: true, burst: 0, tut: 0,
});
const milestones = n => (n >= 10) + (n >= 25) + Math.floor(n / 50); // 10, 25, 50, 100, 150 ... 마다 x2
const nextMilestone = n => (n < 10 ? 10 : n < 25 ? 25 : Math.floor(n / 50) * 50 + 50);
const poolRate = (s, i) => (s.pools[i] > 0 ? lg(s.pools[i]) + POOLS[i].p + milestones(s.pools[i]) * LOG2 : ZERO);
const baseRate = s => s.pools.reduce((t, _, i) => add(t, poolRate(s, i)), ZERO);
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
const level = (s, p) => s.lv[p.id] || 0;
const priceOf = (s, p) => p.price(s, level(s, p));
function buyPlugin(s, p) { // 성공하면 '', 실패하면 사유
  if (p.max && level(s, p) >= p.max) return 'already at latest version';
  if (p.id === 'burst' && s.burst > 0) return 'already active';
  const cost = priceOf(s, p);
  if (!gte(s.tokens, cost)) return `insufficient quota (need ${fmt(cost)} tok)`;
  s.tokens = sub(s.tokens, cost);
  if (p.id === 'burst') s.burst = BURST_SEC; else s.lv[p.id]++;
  return '';
}
function autoscale(s) { // 가장 싼 풀/ephemeral 플러그인부터 산다. 반환: {이름: 개수}
  const got = {};
  for (let n = 0; n < 500; n++) {
    let best = null, low = Infinity;
    s.pools.forEach((_, i) => { const c = costOf(s, i, 1); if (c < low) { low = c; best = () => buyPool(s, i, 1) && POOLS[i].name; } });
    for (const p of PLUGINS) if (p.scope === 'ephemeral' && priceOf(s, p) < low) { low = priceOf(s, p); best = () => !buyPlugin(s, p) && p.name; }
    const name = gte(s.tokens, low) && best();
    if (!name) break;
    got[name] = (got[name] || 0) + 1;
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
  s.lv.flash = s.lv.spot = 0;
}
function earn(s, g) { s.tokens = add(s.tokens, g); s.total = add(s.total, g); }
function tick(s, dt) {
  const b = Math.min(dt, s.burst); // burst 구간만 x3
  earn(s, tps(s, false) + lg(dt + b * (BURST_X - 1)));
  s.played += dt;
  s.burst -= b;
}
function backfill(s) { // 꺼져 있던 동안의 보상
  const away = (Date.now() - s.saved) / 1000, eff = 0.5 + 0.1 * s.lv.sync;
  if (away < 10) return null;
  const g = tps(s, false) + lg(away * eff);
  earn(s, g);
  return [away, g, eff];
}

// ------------------------------------------------------------------ 저장
const slotFile = n => path.join(saveDir, `slot-${n}.json`);
const valid = s => Array.isArray(s.pools) && [s.tokens, s.total, s.params, s.gen, ...s.pools].every(Number.isFinite);
function save(s, n) {
  if (!valid(s)) throw new Error('state check failed, checkpoint not written');
  s.saved = Date.now();
  fs.mkdirSync(saveDir, { recursive: true });
  const f = slotFile(n);
  fs.writeFileSync(f + '.tmp', JSON.stringify(s));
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
  const d = JSON.parse(raw), s = Object.assign(newState(), d, { lv: Object.assign(newState().lv, d.lv) });
  if (!valid(s)) throw new Error('corrupt checkpoint');
  while (s.pools.length < POOLS.length) s.pools.push(0);
  return s;
}

// ------------------------------------------------------------------ 터미널
const out = process.stdout;
const CSI = '\x1b[';
const sgr = code => s => `${CSI}${code}m${s}${CSI}0m`;
const [bold, inv, red, green, yellow, blue, cyan, gray] = [1, 7, 31, 32, 33, 34, 36, 90].map(sgr);
const wide = c => (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
  (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6);
function fit(s, w) { // 색 코드는 살리고 보이는 폭을 정확히 w칸으로 (한글 2칸)
  let o = '', v = 0;
  for (const t of s.match(/\x1b\[[\d;?]*[A-Za-z]|[\s\S]/gu) || []) {
    if (t.length > 1 && t[0] === '\x1b') { o += t; continue; }
    const x = wide(t.codePointAt(0)) ? 2 : 1;
    if (v + x > w) break;
    o += t;
    v += x;
  }
  return o + ' '.repeat(w - v) + CSI + '0m';
}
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
function bar(label, pct) {
  const n = Math.round(pct / 10), col = pct < 60 ? green : pct < 85 ? yellow : red;
  return `${gray(label)} [${col('|'.repeat(n))}${' '.repeat(10 - n)}] ${String(Math.round(pct)).padStart(2)}%`;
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
  '',
  ` ${bold('inferd 도움말')}   ${gray('아무 키나 누르면 닫힘')}`,
  '',
  ` ${cyan('진행')}`,
  '   TOKENS로 POOL을 스케일(구매)하면 THROUGHPUT(초당 생산량)이 오릅니다.',
  '   READY 12/25 = 보유/다음 목표. 10, 25, 50대, 그 뒤 50대마다 생산량 x2.',
  '   PLUGINS(상점, Tab): ephemeral은 재학습 때 초기화, persistent는 영구.',
  '   재학습(r): 토큰/풀/ephemeral을 비우고 PARAMS 획득. 1개당 생산량 +2%.',
  '   꺼 둔 동안에도 생산량의 50%가 쌓임 (checkpoint-sync로 최대 100%).',
  `   15초마다 자동 저장: ${path.join(saveDir, 'slot-N.json')}`,
  '',
  ` ${cyan('키')}`,
  ...[
    ['위/아래, j/k', '선택', 'Enter, 1~0', '스케일 / 설치'],
    ['x', '단위 x1~max', 'Tab, p', 'POOLS <-> PLUGINS'],
    ['a', 'hpa 자동구매 토글', 'Space', '수동 배치 (초반용)'],
    ['r', '재학습', 'w', '지금 저장'],
    ['` 또는 Esc', '위장 화면 전환', 'q', '저장 후 메뉴'],
    ['Ctrl+C', '저장 후 종료', 't', '퀵스타트 끄기/다시'],
  ].map(([a, b, c, d]) => '   ' + padW(a, 15) + padW(b, 20) + padW(c, 13) + d),
  '',
  gray('   한/영 키는 영문 상태가 편합니다 (한글 상태도 대부분 인식).'),
];

// ------------------------------------------------------------------ 퀵스타트 (튜토리얼)
// [제목, 설명, 목표(s), 완료 조건(s)]. 조건을 채우면 다음 단계로 넘어가고, 이미 해 둔 단계는 바로 지나간다.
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
  ['저장과 오프라인', '15초마다 자동 저장되고, 꺼 둔 동안에도 처리량의 50%가 쌓입니다. q는 저장 후 메뉴, Ctrl+C는 저장 후 종료입니다.',
    () => 'w 를 눌러 지금 저장해 보기', () => ui.seen.save],
  ['플러그인 설치', 'Tab을 누르면 POOLS와 PLUGINS(상점) 화면이 바뀝니다. flash-attn은 버전마다 전체 처리량이 2배가 됩니다(재학습하면 초기화).',
    s => `Tab -> flash-attn 설치 (${fmt(priceOf(s, PLUGINS.find(p => p.id === 'flash')))} 토큰 필요, 현재 ${fmt(s.tokens)})`, s => s.lv.flash >= 1],
  ['자동 증설', 'hpa-autoscaler를 설치하면 매초 가장 싼 풀이나 플러그인을 자동으로 증설합니다(a 키로 켜고 끔). 그 전까지는 직접 증설하세요.',
    s => `hpa-autoscaler 설치 (${fmt(priceOf(s, PLUGINS.find(p => p.id === 'hpa')))} 토큰 필요, 현재 ${fmt(s.tokens)})`, s => s.lv.hpa >= 1],
  ['재학습', 'r(재학습)은 토큰, 풀, ephemeral 플러그인을 초기화하는 대신 PARAMS를 줍니다. PARAMS 1개당 처리량 +2%가 영구 적용되니, RETRAIN 값이 현재 PARAMS 이상일 때 하는 게 효율적입니다.',
    s => (gte(paramsGain(s), 0) ? `r 로 재학습하기 (지금 하면 PARAMS +${fx(paramsGain(s))})` : `누적 토큰 ${fmt(nextParamAt(s))}부터 가능 (현재 ${fmt(s.total)})`), s => s.gen >= 2],
].map(([t, d, goal, done]) => ({ t, d, goal, done }));
function tutCheck(s) {
  while (TUT[s.tut] && TUT[s.tut].done(s)) {
    log('INFO', 'quickstart', `step ${s.tut + 1}/${TUT.length} done: ${TUT[s.tut].t}`);
    if (++s.tut === TUT.length) ui.note = '퀵스타트 완료! 재학습을 반복하며 키우세요. 전체 키는 ? 키';
  }
}
function guide(s, W, room) { // 퀵스타트 패널. 자리가 모자라면 설명 줄부터 뺀다
  const st = TUT[s.tut];
  if (!st || room < 2) return [];
  return [fit(gray(' -- ') + yellow(`quickstart ${s.tut + 1}/${TUT.length}`) + '  ' + bold(st.t) + ' ' + gray('-'.repeat(W)), W - 13) + ' ' + cyan('<t>') + gray(' skip --'),
    ...wrap(st.d, W - 4).slice(0, room - 2).map(x => '   ' + x), green('   > ' + st.goal(s))];
}

// ------------------------------------------------------------------ 화면 구성
let S = null, slot = 0, session = Date.now(), last = Date.now(), lastAuto = 0, lastSave = 0, lastBatch = 0, crash = null;
const ui = { screen: 'menu', sel: 0, mode: 'new', slots: [], view: 0, step: 0, ask: null, note: '', help: false, boss: false, seen: {} };
const M = { cpu: 42, mem: 37, gpu: 71, net: 1.2 };

function slotInfo(n) {
  try {
    const s = load(n);
    return s ? { s, text: `gen-${s.gen}  ${fmt(s.tokens)} tok  ${fmt(tps(s, false))} tok/s  played ${dur(s.played)}  saved ${dur((Date.now() - s.saved) / 1000)} ago` } : { text: '<empty>' };
  } catch (e) { return { bad: true, text: `<unreadable: ${e.message}>` }; }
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

function poolTable(s) {
  const base = baseRate(s), m = mult(s), step = STEPS[ui.step], rows = [];
  for (let i = 0; i < visiblePools(s); i++) {
    const c = s.pools[i], k = step || Math.max(1, maxBuy(s, i)), cost = costOf(s, i, k);
    rows.push([
      [' ' + POOLS[i].name.padEnd(15)],
      [`${cnt(c)}/${cnt(nextMilestone(c))}`.padEnd(13)],
      [(c ? fmt(poolRate(s, i) + m) : '-').padStart(9)],
      [(c ? (100 * 10 ** (poolRate(s, i) - base)).toFixed(1) + '%' : '-').padStart(8), gray],
      [((step ? '' : '+' + cnt(k) + ' ') + fmt(cost)).padStart(15), gte(s.tokens, cost) ? green : gray],
      ['   ' + (c ? 'Running' : 'Pending'), c ? cyan : gray],
    ]);
  }
  return {
    head: ` ${'POOL'.padEnd(15)}${'READY'.padEnd(13)}${'TOK/S'.padStart(9)}${'SHARE'.padStart(8)}${('SCALE ' + STEP_NAMES[ui.step]).padStart(15)}   STATUS`,
    rows,
    desc: i => {
      const c = s.pools[i], ms = milestones(c);
      return `${POOLS[i].name}: ${cnt(c)} replica(s), ${fmt(POOLS[i].p + ms * LOG2 + m)} tok/s each, tensor-parallel x${fx(ms * LOG2)}, next x2 at ${cnt(nextMilestone(c))}`;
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
        [(maxed ? 'latest' : fmt(price)).padStart(10), !maxed && gte(s.tokens, price) ? green : gray], ['   ' + p.desc]];
    }),
    desc: i => `${PLUGINS[i].name}: ${PLUGINS[i].more(s, level(s, PLUGINS[i]))}`,
  };
}
const hint = (k, d) => `${cyan('<' + k + '>')} ${d}`;
function gameView() {
  const [W, H] = dims(), s = S;
  if (W < 72 || H < 18) return ['', ` terminal too small (${W + 1}x${H}), need at least 73x18`, '', gray(' resize the panel, or q to quit')];
  const gain = paramsGain(s), hpa = s.lv.hpa ? (s.auto ? 'on' : 'off') : 'n/a';
  const L = [inv(lr(` inferd ${VERSION} | prod-apne2 | slot-${slot} | gen-${s.gen} | hpa ${hpa}` + (s.burst > 0 ? ` | burst ${mmss(s.burst)}` : ''),
    `up ${dur((Date.now() - session) / 1000)}  ${new Date().toTimeString().slice(0, 8)} `, W))];
  L.push(` ${gray('TOKENS')} ${bold(fmt(s.tokens))}   ${gray('THROUGHPUT')} ${bold(fmt(tps(s)) + '/s')}   ${gray('PARAMS')} ${fx(s.params)} ${gray(`(+${fx(s.params + LOG2)}%)`)}   ${gray('RETRAIN')} ${gte(gain, 0) ? green('+' + fx(gain)) : gray('-')}`);
  if (H >= 24) L.push(` ${bar('CPU', M.cpu)}  ${bar('MEM', M.mem)}  ${bar('GPU', s.burst > 0 ? 99 : M.gpu)}  ${gray('NET')} ${M.net.toFixed(2)}Gb/s`);
  L.push('');
  const tb = ui.view ? pluginTable(s) : poolTable(s);
  ui.sel = Math.min(ui.sel, tb.rows.length - 1);
  L.push(bold(tb.head));
  tb.rows.forEach((cells, i) => L.push(i === ui.sel ? inv(cells.map(c => c[0]).join('').padEnd(W)) : cells.map(([x, f]) => (f ? f(x) : x)).join('')));
  L.push(ui.note ? yellow(' ' + ui.note) : cyan(' ' + tb.desc(ui.sel)));
  L.push(...guide(s, W, H - L.length - 3)); // 구분선, 로그 1줄, 하단 키 안내 자리는 남긴다
  L.push(gray(' ' + '-'.repeat(W - 2)));
  const room = H - L.length - 1;
  if (room > 0) L.push(...logs.slice(-room).map(l => ' ' + l));
  while (L.length < H - 1) L.push('');
  L.push(ui.ask ? yellow(' ? ' + ui.ask.text + ' (y/N)') : ' ' + [hint('?', 'help'), hint('enter', ui.view ? 'install' : 'scale'), ui.view ? '' : hint('x', STEP_NAMES[ui.step]),
    hint('tab', ui.view ? 'pools' : 'plugins'), hint('r', 'retrain'), hint('`', 'tests'), hint('space', 'batch'), hint('q', 'quit')].filter(Boolean).join('  '));
  return L;
}
const render = () => paint(ui.screen !== 'game' ? menuView() : ui.boss ? bossView() : ui.help ? HELP : gameView());

// ------------------------------------------------------------------ 동작
function startGame(n, s, resumed) {
  Object.assign(ui, { screen: 'game', sel: 0, view: 0, ask: null, note: '', help: false, boss: false, seen: {} });
  S = s;
  slot = n;
  logs.length = 0;
  session = lastSave = Date.now();
  log('INFO', 'inferd', `control plane v${VERSION} started, pid=${process.pid}`);
  log('INFO', 'inferd', `workspace slot-${n} attached, model gen-${s.gen} (type ? for usage)`);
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
const tpLog = (i, before) => { const d = milestones(S.pools[i]) - milestones(before); if (d > 0) log('INFO', POOLS[i].name, `tensor-parallel degree up, throughput x${fx(d * LOG2)}`); };
function scale(i) {
  const P = POOLS[i], before = S.pools[i], k = STEPS[ui.step] || Math.max(1, maxBuy(S, i)), cost = costOf(S, i, k);
  if (!buyPool(S, i, k)) return void (ui.note = `insufficient quota: ${P.name} +${cnt(k)} needs ${fmt(cost)} tok`);
  log('INFO', 'scheduler', `scaled ${P.name} ${cnt(before)} -> ${cnt(S.pools[i])} replicas (-${fmt(cost)} tok)`);
  tpLog(i, before);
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
  lastBatch = now;
  const g = Math.max(lg(5), tps(S));
  earn(S, g);
  log('INFO', 'gateway', `POST /v1/batch 200 ${rand(30, 120)}ms +${fmt(g)} tok`);
}
function askRetrain() {
  const g = paramsGain(S);
  if (!gte(g, 0)) return void (ui.note = `retrain: not enough data, next param at ${fmt(nextParamAt(S))} lifetime tok (now ${fmt(S.total)})`);
  ui.ask = {
    text: `retrain model gen-${S.gen + 1}? drains tokens, pools and ephemeral plugins for +${fx(g)} params`,
    yes: () => {
      retrain(S);
      ui.sel = 0;
      log('INFO', 'trainer', `model gen-${S.gen} deployed with ${fx(S.params)} params (+${fx(S.params + LOG2)}% throughput)`);
      persist();
    },
  };
}

// ------------------------------------------------------------------ 입력
const KEYS = { '\x1b[A': 'up', '\x1bOA': 'up', '\x1b[B': 'down', '\x1bOB': 'down', '\r': 'enter', '\n': 'enter', '\t': 'tab', '\x1b': 'esc', ' ': 'space', '\x03': 'ctrl-c' };
const JAMO = {}; // 한글 입력 상태로 눌린 키를 영문 자판 글자로 (두벌식)
'ㅂqㅈwㄷeㄱrㅅtㅛyㅕuㅑiㅐoㅔpㅁaㄴsㅇdㄹfㅎgㅗhㅓjㅏkㅣlㅋzㅌxㅊcㅍvㅠbㅜnㅡm'.replace(/(.)(.)/g, (_, h, k) => (JAMO[h] = k));

function onKey(k) {
  if (k === 'ctrl-c') return exit();
  if (ui.ask) {
    const a = ui.ask;
    ui.ask = null;
    if (k === 'y' || k === 'Y') a.yes();
    return;
  }
  ui.note = '';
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
function gameKey(k) {
  if (ui.boss) { if (k === '`' || k === 'esc') { ui.boss = false; ui.seen.boss = true; } return; }
  if (ui.help) { ui.help = false; return; }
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
  else if (k === 'w') persist(true);
  else if (k === 't') { S.tut = TUT[S.tut] ? TUT.length : 0; log('INFO', 'quickstart', S.tut ? 'guide closed (t to reopen)' : 'guide reopened'); }
  else if (k === '?') ui.help = true;
  else if (k === '`' || k === 'esc') { ui.boss = true; boss.start = Date.now() - boss.done * 400; } // 경과 시간을 진행률과 맞춘다
  else if (k === 'q' && persist()) { S = null; Object.assign(ui, { screen: 'menu', sel: 0 }); }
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
    if (now - lastSave >= 15000) { lastSave = now; persist(); }
    if (Math.random() < 0.35) noise();
    if (ui.boss && Math.random() < 0.5) bossStep();
    for (const k of ['cpu', 'mem', 'gpu']) M[k] = Math.min(97, Math.max(8, M[k] + (Math.random() - 0.5) * 8));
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
  setInterval(loop, 200);
  render();
}

function selftest() {
  const assert = require('assert');
  const near = (a, b) => assert(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)), `${a} != ${b}`);
  near(10 ** add(lg(2), lg(3)), 5);
  near(10 ** sub(lg(5), lg(3)), 2);
  assert.strictEqual(sub(lg(3), lg(5)), ZERO);
  assert.strictEqual(add(ZERO, ZERO), ZERO);
  assert.deepStrictEqual([ZERO, lg(5), lg(1234), lg(999999), 40, 1e5].map(fmt), ['0', '5.00', '1.23K', '1.00M', '1.00e40', '1.00e100000']);
  assert.deepStrictEqual([0, 9, 10, 25, 49, 50, 100, 149, 150].map(milestones), [0, 0, 1, 2, 2, 3, 4, 4, 5]);
  const s = newState();
  s.pools = POOLS.map(() => 37);
  for (const t of [0.5, 2, 3.3, 7, 40, 400, 5e5]) {
    s.tokens = t;
    POOLS.forEach((_, i) => {
      const k = maxBuy(s, i);
      assert(k === 0 || gte(s.tokens, costOf(s, i, k)), 'maxBuy overshoots');
      assert(!gte(s.tokens, costOf(s, i, k + 1)), 'maxBuy undershoots');
    });
  }
  const t = newState();
  t.burst = 10;
  tick(t, 30); // burst 10초(x3) + 평소 20초 = 0.5 tok/s * 50초
  near(10 ** t.tokens, 25);
  s.tokens = lg(1e6); s.total = lg(1e14); s.lv.hpa = 1; s.lv.flash = 3;
  near(10 ** nextParamAt(newState()), 1e8); // 첫 param은 누적 1e8 토큰
  retrain(s);
  assert.deepStrictEqual([s.gen, s.tokens, s.lv.flash, s.lv.hpa, s.pools[0]], [2, ZERO, 0, 1, 1]);
  near(10 ** s.params, 1000); // 10 * sqrt(1e14 / 1e10)
  const g = newState();
  g.pools[0] = 12;
  tutCheck(g); // 이미 해 둔 단계(토큰, 3대, 10대)는 바로 지나가고 gpu-t4 단계에서 멈춘다
  assert.strictEqual(g.tut, 3);
  assert.deepStrictEqual(wrap('가나 다라 ab cd', 5), ['가나', '다라', 'ab cd']);
  saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inferd-'));
  try {
    for (let i = 0; i < 30; i++) save(s, 2); // 연달아 덮어써도 (Windows 파일 잠금) 실패하지 않아야 한다
    assert.deepStrictEqual(load(2), s);
    assert.strictEqual(load(3), null);
    fs.writeFileSync(slotFile(1), '{"tokens":"x"}');
    assert.throws(() => load(1));
  } finally { fs.rmSync(saveDir, { recursive: true, force: true }); }
  console.log('selftest ok');
}

if (require.main === module) main();
else module.exports = { POOLS, PLUGINS, ZERO, lg, fmt, fx, newState, tick, tps, costOf, maxBuy, buyPool, buyPlugin, priceOf, autoscale, retrain, paramsGain, milestones };

// 움직임 분석 — 지도자용. 화면 ① 영상 올리기 → ② 선수 짚기 → 분석 중 → ③ 보기(시안 B).
// 영상은 이 기기 안에서만 쓴다. 이 파일은 같은 주소의 정적 파일 말고는 어디에도 요청하지 않는다.
import { openVideo, probeTiming, makeSeeker, fitEnd, frameBitmap, setFrameMode, getFrameMode, frameSource } from './video.js';

const $ = (id) => document.getElementById(id);
const app = $('app'), cv = $('cv'), ctx = cv.getContext('2d');
const S = 720, THR = 0.5, GOOD = 0.3;   // 확대 화면 크기 · 「추측」 기준 · 따라가기 기준
const params = new URLSearchParams(location.search);

// ── 일꾼 ──
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let workerInfo = null, workerErr = null;
const workerReady = new Promise((res) => { worker._ready = res; });
const waiters = {};                                    // 종류별로 한 번 오는 답을 기다린다
const expect = (type) => new Promise((res, rej) => { waiters[type] = { res, rej }; });
worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'ready') { workerInfo = m; worker._ready(m); }
  else if (m.type === 'frame') onFrame(m);
  else if (m.type === 'ep') { if (workerInfo) workerInfo.ep = m.ep; diag.switched = true; }
  else if (m.type === 'error') {
    workerErr = m.message;
    const key = { detect: 'detected', probe: 'probed' }[m.where];
    if (key && waiters[key]) { waiters[key].rej(new Error(m.message)); delete waiters[key]; }
    if (m.where === 'init') worker._ready(null);
    if (m.where === 'frame') failRun(m.message);
  } else if (waiters[m.type]) { waiters[m.type].res(m); delete waiters[m.type]; }
};
worker.onerror = (e) => { workerErr = e.message; worker._ready(null); };
worker.postMessage({ type: 'init', ep: params.get('ep') || 'auto' });

// ── 안 될 때 알려 줄 정보(선수 짚기 화면 아래에 접어 둔다). 영상 그림은 들어가지 않고 숫자만 ──
const diag = { inputDiff: null, top: null, tries: null, switched: false };
if (params.get('fm')) setFrameMode(+params.get('fm') || 0);   // 시험용: 장면 그림 뜨는 방식을 정해 놓고 연다
function showDiag() {
  const w = workerInfo || {}, g = w.gpuCheck, L = [];
  L.push('계산: ' + (w.ep === 'webgpu' ? '그래픽(WebGPU)' : w.ep === 'wasm' ? '기본(wasm)' : '준비 안 됨') + (g ? ' · 자가 시험 ' + (g.ok ? '통과' : '실패 → 기본으로 바꿈') + (g.diff != null ? ' (' + (+g.diff).toPrecision(2) + ')' : '') + (g.why ? ' ' + g.why : '') : '') + (diag.switched ? ' · 도중에 기본으로 바꿈' : ''));
  L.push('장면 그림: 방식 ' + getFrameMode() + (getFrameMode() === 0 ? '(' + frameSource() + ')' : '') + (diag.inputDiff != null ? ' · 화면과 차이 ' + diag.inputDiff.toFixed(1) : ''));
  if (diag.top) L.push('자동 찾기 점수: ' + (diag.top.length ? diag.top.join(', ') : '없음'));
  if (diag.tries) L.push('직접 짚기: ' + diag.tries.map((t) => t.frac + '→' + t.mean + '(' + t.good + ')').join(' '));
  if (st.vw) L.push('영상: ' + st.vw + '×' + st.vh + ' · 1초에 ' + (+st.fps).toFixed(2) + '장 · ' + st.n + '장');
  if (workerErr) L.push('오류: ' + String(workerErr).slice(0, 160));
  L.push('브라우저: ' + navigator.userAgent.replace(/Mozilla\/5\.0 |\(KHTML, like Gecko\) /g, '').slice(0, 150));
  $('diagText').textContent = L.join('\n');
}

// ── 상태 ──
const st = {
  vid: null, timing: null, seeker: null, n: 0, fps: 30, vw: 0, vh: 0, dur: 0,
  box: null, kp: null, sc: null, lostFlags: null, lost: 0, wins: null, series: null,
  frame: 0, sel: 'knee', playing: false, speed: 0.25, aborting: false, failed: false, runId: 0,
  stats: { frameMs: [], wallMs: 0 },
};
window.LFC = { st, params, setBox(b) { st.box = b.slice(0, 4); }, info: () => workerInfo };

// ── 화면 바꾸기 ──
function screen(v) {
  app.dataset.screen = v;
  $('btnOther').style.display = v === 'view' ? '' : 'none';
  if (v !== 'view') { stop(); $('meta').textContent = ''; }
}
function startError(msg) { $('startErr').textContent = msg; screen('start'); }

// ── ① 영상 고르기 ──
$('btnUpload').onclick = () => $('file').click();
$('file').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) loadFile(f); };
$('btnOther').onclick = reset;
$('btnStop').onclick = () => { st.aborting = true; worker.postMessage({ type: 'abort' }); };

function reset() {
  stop();
  worker.postMessage({ type: 'abort' });
  if (st.vid) st.vid.dispose();
  Object.assign(st, { vid: null, timing: null, seeker: null, n: 0, box: null, kp: null, sc: null, lostFlags: null, lost: 0, wins: null, series: null, frame: 0, aborting: false, stats: { frameMs: [], wallMs: 0 } });
  $('startErr').textContent = '';
  screen('start');
}

const OPEN_ERR = '이 영상은 이 브라우저에서 열 수 없어요. 원본 파일(mp4·mov)로 다시 골라 주세요.';

async function loadFile(file) {
  reset();
  screen('pick');
  setPick('wait');
  try {
    const vid = await openVideo(file);
    st.vid = vid;
    st.vw = vid.video.videoWidth; st.vh = vid.video.videoHeight; st.dur = vid.video.duration;
    st.timing = await probeTiming(vid.video);
    st.fps = st.timing.fps;
    st.seeker = makeSeeker(vid.video, st.timing, vid.reopen);
    st.n = await fitEnd(st.seeker, st.timing);
    if (st.n < 2) throw new Error('장면이 너무 적음');
  } catch (err) {
    console.warn('영상 열기 실패:', err.message);
    if (st.vid) { st.vid.dispose(); st.vid = null; }
    return startError(OPEN_ERR);
  }
  await showFirstFrame();
}

// ── ② 선수 짚기 ──
const pickCv = $('pickCv'), pctx = pickCv.getContext('2d'), pickBox = $('pickBox');
let tapMode = false, pickBusy = false, firstCanvas = null, pickToken = 0;

function setPick(kind, extra) {
  const T = {
    wait: ['선수를 찾고 있어요', '첫 장면에서 선수를 찾고 있어요. 잠시만 기다려 주세요.', '', false, false],
    found: ['이 선수가 맞나요?', '첫 장면에서 선수를 찾았어요. 맞으면 이 선수를 끝까지 따라가며 분석해요.', '다른 사람이 잡혔거나 못 찾았으면, 화면에서 선수를 직접 짚어 주세요.', true, true],
    none: ['선수를 눌러 주세요', '첫 장면에서 선수를 자동으로 찾지 못했어요. 화면에서 분석할 선수의 몸통을 한 번 눌러 주세요.', '', false, false],
    tap: ['선수를 눌러 주세요', '왼쪽 첫 장면에서 분석할 선수의 몸통을 한 번 눌러 주세요.', '잘못 눌렀으면 다시 누르면 돼요.', false, true],
    busy: ['누른 곳에서 선수를 찾고 있어요', '잠시만 기다려 주세요.', '', false, false],
    weak: ['이 상자가 선수에 맞나요?', '선수가 작거나 가려져 있어서 확실하지 않아요. 상자가 선수 몸에 맞으면 분석을 시작하고, 아니면 선수를 다시 눌러 주세요.', '', true, true],
    picked: ['이 선수로 할까요?', '누른 자리에서 찾은 선수예요. 맞으면 이 선수를 끝까지 따라가며 분석해요.', '아니면 선수를 다시 눌러 주세요.', true, true],
    miss: ['여기서는 선수를 찾지 못했어요', '선수의 몸통 가운데를 다시 한 번 눌러 주세요.', '선수가 너무 작거나 가려져 있으면 찾기 어려울 수 있어요.', false, true],
    fail: ['분석 도구를 불러오지 못했어요', '이 페이지를 새로 고친 뒤 다시 해 주세요. 계속 안 되면 다른 브라우저(크롬·사파리)로 열어 주세요.', '', false, false],
  }[kind];
  $('pickTitle').textContent = T[0]; $('pickMsg').textContent = T[1]; $('pickMsg2').textContent = T[2];
  $('btnStart').disabled = !T[3]; $('btnRepick').disabled = !T[4];
  tapMode = kind === 'none' || kind === 'tap' || kind === 'picked' || kind === 'miss' || kind === 'weak';
  showDiag();
  $('pickImg').classList.toggle('tap', tapMode);
  if (kind === 'wait' || kind === 'none' || kind === 'tap' || kind === 'miss' || kind === 'fail') { pickBox.style.display = 'none'; }
  if (kind === 'tap') { pickBox.style.display = 'none'; }
}

function drawPick(kp, sc) {
  pctx.drawImage(firstCanvas, 0, 0);
  if (!kp) return;
  const k = pickCv.width / st.vw;
  for (let j = 0; j < 26; j++) {
    if (sc[j] < GOOD) continue;
    pctx.fillStyle = '#140C09'; pctx.beginPath(); pctx.arc(kp[j * 2] * k, kp[j * 2 + 1] * k, 4, 0, 7); pctx.fill();
    pctx.fillStyle = j % 2 === 1 ? '#F07018' : '#FCFCFC'; pctx.beginPath(); pctx.arc(kp[j * 2] * k, kp[j * 2 + 1] * k, 2.5, 0, 7); pctx.fill();
  }
}
function showBox(b) {
  pickBox.style.display = '';
  pickBox.style.left = (b[0] / st.vw * 100) + '%'; pickBox.style.top = (b[1] / st.vh * 100) + '%';
  pickBox.style.width = ((b[2] - b[0]) / st.vw * 100) + '%'; pickBox.style.height = ((b[3] - b[1]) / st.vh * 100) + '%';
}

function gridFp(c) {
  const t = document.createElement('canvas'); t.width = 48; t.height = 64;
  const x = t.getContext('2d', { willReadFrequently: true }); x.imageSmoothingQuality = 'medium'; x.drawImage(c, 0, 0, 48, 64);
  const px = x.getImageData(0, 0, 48, 64).data, out = [];
  for (let r = 0; r < 8; r++) for (let q = 0; q < 6; q++) {
    let s = 0;
    for (let y = r * 8; y < r * 8 + 8; y++) for (let xx = q * 8; xx < q * 8 + 8; xx++) { const i = (y * 48 + xx) * 4; s += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; }
    out.push(s / 64);
  }
  return out;
}

async function showFirstFrame() {
  const v = st.vid.video;
  await st.seeker.seek(0);
  pickCv.width = 540; pickCv.height = Math.round(540 * st.vh / st.vw);
  firstCanvas = document.createElement('canvas'); firstCanvas.width = pickCv.width; firstCanvas.height = pickCv.height;
  { const fb = await frameBitmap(v); firstCanvas.getContext('2d').drawImage(fb, 0, 0, pickCv.width, pickCv.height); fb.close(); }
  drawPick(null);
  const r = await workerReady;
  if (!r) return setPick('fail');
  // 화면에 보이는 첫 장면과 일꾼이 받은 그림이 같은지 지문으로 확인하고, 다르면 그림 뜨는 방식을 바꿔 다시 한다
  const fp = gridFp(firstCanvas);
  let d;
  for (;;) {
    const bmp = await frameBitmap(v);
    const sendFp = params.get('fptest') && getFrameMode() < 2 ? fp.map((x) => 255 - x) : fp;   // fptest: 시험용 — 그림이 틀린 것으로 치고 방식을 바꾸는 길을 돌려 본다
    worker.postMessage({ type: 'detect', bitmap: bmp, fp: sendFp }, [bmp]);
    try { d = await expect('detected'); } catch (e) { return setPick('fail'); }
    diag.inputDiff = d.inputDiff; diag.top = d.top;
    if (!(d.inputDiff > 12) || getFrameMode() >= 2) break;
    setFrameMode(getFrameMode() + 1);
  }
  st.detect = d;
  if (!d.boxes.length) return setPick('none');
  const area = (b) => (b[2] - b[0]) * (b[3] - b[1]);
  const best = d.boxes.slice().sort((a, b) => area(b) - area(a))[0];
  st.box = best.slice(0, 4);
  showBox(st.box);
  setPick('found');
}

$('btnRepick').onclick = () => { if (st.vid) { st.box = null; drawPick(null); setPick('tap'); } };
$('pickImg').addEventListener('click', async (e) => {
  if (!tapMode || pickBusy) return;
  const r = pickCv.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width * st.vw, y = (e.clientY - r.top) / r.height * st.vh;
  pickBusy = true; const tok = ++pickToken;
  setPick('busy'); pickBox.style.display = 'none';
  const bmp = await frameBitmap(st.vid.video);
  worker.postMessage({ type: 'probe', bitmap: bmp, x, y }, [bmp]);
  let p;
  try { p = await expect('probed'); } catch (err) { pickBusy = false; return setPick('fail'); }
  pickBusy = false;
  if (tok !== pickToken) return;
  st.probe = p; diag.tries = p.tries;
  if (!p.found) { drawPick(null); st.box = null; return setPick('miss'); }
  st.box = p.box;
  drawPick(p.kp, p.sc); showBox(p.box);
  setPick(p.weak ? 'weak' : 'picked');
});
$('btnStart').onclick = () => { if (st.box) analyze(); };

// ── 분석 중 ──
let runResolve = null, runDone = 0, inflight = 0, inflightWake = null;
function failRun(msg) {
  console.warn('분석 실패:', msg);
  st.aborting = true; st.failed = true;
  if (runResolve) runResolve('error');
}
function onFrame(m) {
  if (m.run !== st.runId) return;
  inflight--; if (inflightWake) { inflightWake(); inflightWake = null; }
  if (m.skipped) return;
  st.kp.set(m.kp, m.i * 52); st.sc.set(m.sc, m.i * 26);
  if (m.lost) { st.lostFlags[m.i] = 1; st.lost++; }
  st.stats.frameMs.push(m.ms);
  runDone++;
  const n = st.n, el = (performance.now() - st.t0) / 1000;
  $('runCount').innerHTML = `${runDone}<small>/ ${n}장 분석했어요</small>`;
  $('runFill').style.width = (runDone / n * 100) + '%';
  $('runBar').setAttribute('aria-valuenow', Math.round(runDone / n * 100));
  if (runDone >= 5) $('runMsg').textContent = `약 ${Math.max(1, Math.round(el / runDone * (n - runDone)))}초 남았어요. 이 화면을 닫지 말아 주세요.`;
  if (runDone >= n && runResolve) runResolve('done');
}

async function analyze() {
  const n = st.n, v = st.vid.video;
  st.kp = new Float32Array(n * 52); st.sc = new Float32Array(n * 26); st.lostFlags = new Uint8Array(n); st.lost = 0;
  st.aborting = false; st.failed = false; st.runId++; runDone = 0; inflight = 0; st.stats = { frameMs: [], wallMs: 0 };
  $('runCount').innerHTML = `0<small>/ ${n}장 분석했어요</small>`; $('runFill').style.width = '0%'; $('runMsg').textContent = '영상을 한 장씩 넘기며 몸의 점을 찾고 있어요. 이 화면을 닫지 말아 주세요.';
  screen('run');
  worker.postMessage({ type: 'begin', box: st.box });
  const finished = new Promise((res) => { runResolve = res; });
  st.t0 = performance.now();
  try {
    for (let i = 0; i < n && !st.aborting; i++) {
      while (inflight >= 2 && !st.aborting) await new Promise((r) => { inflightWake = r; });
      if (st.aborting) break;
      await st.seeker.seek(i);
      const bmp = await frameBitmap(v);
      inflight++;
      worker.postMessage({ type: 'frame', i, run: st.runId, bitmap: bmp }, [bmp]);
    }
  } catch (err) { failRun(err.message); }
  let outcome = 'aborted';
  if (st.failed) outcome = 'error';
  else if (!st.aborting) outcome = await finished;
  else if (runDone >= n) outcome = 'done';
  runResolve = null;
  st.stats.wallMs = performance.now() - st.t0;
  if (outcome === 'done') { prepareView(); screen('view'); show(0); }
  else if (outcome === 'error') { startError('분석하다가 멈췄어요. 같은 영상을 다시 골라 주세요. 계속 안 되면 다른 브라우저(크롬·사파리)로 열어 주세요.'); }
  else reset();
}

// ── 보기 준비: 각도·확대 창 ──
const JOINTS = [
  { key: 'knee', name: '무릎', L: [11, 13, 15], R: [12, 14, 16] },
  { key: 'hip', name: '엉덩관절', L: [5, 11, 13], R: [6, 12, 14] },
  { key: 'elbow', name: '팔꿈치', L: [5, 7, 9], R: [6, 8, 10] },
  { key: 'shoulder', name: '어깨', L: [7, 5, 11], R: [8, 6, 12] },
  { key: 'trunk', name: '몸통 기울기', trunk: true },
];
const BONES = [[5, 7], [7, 9], [6, 8], [8, 10], [5, 6], [5, 11], [6, 12], [11, 12], [11, 13], [13, 15], [12, 14], [14, 16]];
const isLeft = (j) => j % 2 === 1;   // Halpe26: 홀수 = 왼쪽
const P = (f, j) => [st.kp[f * 52 + j * 2], st.kp[f * 52 + j * 2 + 1]];
const SC = (f, j) => st.sc[f * 26 + j];

function ang(a, b, c) {
  const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
  const d = Math.hypot(...v1) * Math.hypot(...v2);
  if (!d) return null;
  return Math.acos(Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / d))) * 180 / Math.PI;
}
function measure(f, tri) { return { v: ang(P(f, tri[0]), P(f, tri[1]), P(f, tri[2])), guess: tri.some((i) => SC(f, i) < THR) }; }
function trunk(f) {
  const a = P(f, 5), b = P(f, 6), c = P(f, 11), d = P(f, 12);
  const sh = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], hp = [(c[0] + d[0]) / 2, (c[1] + d[1]) / 2];
  return { v: Math.atan2(sh[0] - hp[0], hp[1] - sh[1]) * 180 / Math.PI, guess: [5, 6, 11, 12].some((i) => SC(f, i) < THR) };
}

// 선수를 따라가는 정사각 창: 점들을 감싼 상자의 1.7배, 빈 장면은 앞뒤로 메우고 7장 평균으로 부드럽게(step1 smooth_boxes와 같다)
function computeWins() {
  const n = st.n, cx = new Float64Array(n).fill(NaN), cy = new Float64Array(n).fill(NaN), sd = new Float64Array(n).fill(NaN);
  for (let f = 0; f < n; f++) {
    let c = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let j = 0; j < 26; j++) if (SC(f, j) > GOOD) { const [x, y] = P(f, j); c++; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    if (c >= 6) { cx[f] = (x0 + x1) / 2; cy[f] = (y0 + y1) / 2; sd[f] = Math.max(x1 - x0, y1 - y0) * 1.7; }
  }
  const fill = (a, dflt) => {
    const idx = []; for (let f = 0; f < n; f++) if (!isNaN(a[f])) idx.push(f);
    if (!idx.length) return a.fill(dflt);
    for (let f = 0, k = 0; f < n; f++) {
      if (!isNaN(a[f])) continue;
      while (k < idx.length && idx[k] < f) k++;
      if (k === 0) a[f] = a[idx[0]]; else if (k >= idx.length) a[f] = a[idx[idx.length - 1]];
      else { const p = idx[k - 1], q = idx[k]; a[f] = a[p] + (a[q] - a[p]) * (f - p) / (q - p); }
    }
    return a;
  };
  fill(cx, st.vw / 2); fill(cy, st.vh / 2); fill(sd, Math.min(st.vw, st.vh));
  const sm = (a) => { const o = new Float64Array(n); for (let f = 0; f < n; f++) { let s = 0; for (let d = -3; d <= 3; d++) s += a[Math.max(0, Math.min(n - 1, f + d))]; o[f] = s / 7; } return o; };
  st.wins = { cx: sm(cx), cy: sm(cy), s: sm(sd) };
}

function prepareView() {
  const n = st.n;
  computeWins();
  st.series = {};
  JOINTS.forEach((j) => {
    st.series[j.key] = j.trunk ? { M: Array.from({ length: n }, (_, f) => trunk(f)) }
      : { L: Array.from({ length: n }, (_, f) => measure(f, j.L)), R: Array.from({ length: n }, (_, f) => measure(f, j.R)) };
  });
  $('seek').max = n - 1;
  const dt = 1 / st.fps;
  const nw = (t) => `<span style="white-space:nowrap">${t}</span>`;
  $('meta').innerHTML = [`${st.dur.toFixed(1)}초`, `${n}장`, `장면 사이 ${dt.toFixed(3)}초`, `선수를 못 찾은 장면 ${st.lost}장`].map(nw).join(' · ');
  st.frame = 0;
  chartSVG($('chart'), st.sel, 180);
}

const fmt = (m, signed) => (m.v == null ? '–' : (signed && m.v > 0 ? '+' : '') + Math.round(m.v) + '°');

// ── 그리기 ──
function drawSkeleton(f, sx, sy, k) {
  const pt = (j) => { const p = P(f, j); return [(p[0] - sx) * k, (p[1] - sy) * k]; };
  ctx.lineCap = 'round';
  for (const pass of [0, 1]) {
    for (const [a, b] of BONES) {
      const g = SC(f, a) < THR || SC(f, b) < THR;
      const mid = isLeft(a) !== isLeft(b);
      const pa = pt(a), pb = pt(b);
      ctx.globalAlpha = g ? 0.45 : 1;
      ctx.setLineDash(g ? [8, 8] : []);
      ctx.strokeStyle = pass === 0 ? '#140C09' : (mid ? '#A8A8A8' : (isLeft(a) ? '#F07018' : '#FCFCFC'));
      ctx.lineWidth = pass === 0 ? 9 : 5;
      ctx.beginPath(); ctx.moveTo(pa[0], pa[1]); ctx.lineTo(pb[0], pb[1]); ctx.stroke();
    }
  }
  ctx.setLineDash([]);
  for (let j = 5; j <= 16; j++) {
    const p = pt(j), g = SC(f, j) < THR;
    ctx.globalAlpha = g ? 0.5 : 1;
    ctx.fillStyle = '#140C09'; ctx.beginPath(); ctx.arc(p[0], p[1], 9, 0, 7); ctx.fill();
    ctx.fillStyle = isLeft(j) ? '#F07018' : '#FCFCFC'; ctx.beginPath(); ctx.arc(p[0], p[1], 6, 0, 7); ctx.fill();
  }
  ctx.globalAlpha = 1;
}
// 영상 요소를 바로 그리지 않고 지금 장면을 그림으로 떠서 그린다.
// 사파리(웹킷)는 장면을 옮긴 직후 영상 요소를 그리면 앞 장면이 그려질 때가 있어, 뼈대와 뒤 그림이 어긋난다(12-23 시험에서 확인).
async function draw(f) {
  const vid = st.vid;
  const bmp = await frameBitmap(vid.video);
  if (st.vid !== vid || !st.wins) { bmp.close(); return; }   // 그 사이 「다른 영상」을 눌렀다
  const w = st.wins, side = w.s[f], sx = w.cx[f] - side / 2, sy = w.cy[f] - side / 2;
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, S, S);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, sx, sy, side, side, 0, 0, S, S);
  bmp.close();
  drawSkeleton(f, sx, sy, S / side);
}

// ── 그래프 ──
function chartSVG(svg, key, h) {
  const n = st.n, W = 600, H = h, padL = 34, padR = 8, padT = 8, padB = 18;
  const J = JOINTS.find((j) => j.key === key), lo = J.trunk ? -60 : 0, hi = J.trunk ? 60 : 180;
  const X = (f) => padL + (W - padL - padR) * f / (n - 1), Y = (v) => padT + (H - padT - padB) * (1 - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo));
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('preserveAspectRatio', 'none');
  let out = '';
  const ticks = J.trunk ? [-45, 0, 45] : [0, 90, 180];
  ticks.forEach((t) => { out += `<line x1="${padL}" x2="${W - padR}" y1="${Y(t)}" y2="${Y(t)}" stroke="#4A382A" stroke-width="1" vector-effect="non-scaling-stroke"/><text x="${padL - 6}" y="${Y(t) + 4}" fill="#A8A8A8" font-size="11" text-anchor="end">${t}°</text>`; });
  const total = n / st.fps, step = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60].find((s) => total / s <= 8) || 120;
  for (let k = 1; k * step < total; k++) out += `<text x="${X(k * step * st.fps)}" y="${H - 4}" fill="#A8A8A8" font-size="11" text-anchor="middle">${+(k * step).toFixed(2)}초</text>`;
  const sers = J.trunk ? [['M', st.series[key].M, '#FCFCFC', '']] : [['R', st.series[key].R, '#FCFCFC', '7 5'], ['L', st.series[key].L, '#F07018', '']];
  const bw = Math.max(1.4, (W - padL - padR) / n / 2);
  for (let f = 0; f < n; f++) if (sers.some((s) => s[1][f].guess)) out += `<rect x="${X(f) - bw}" y="${H - padB - 5}" width="${bw * 2}" height="5" fill="#6b5a4f"/>`;
  sers.forEach(([, arr, col, dash]) => {
    let run = [], g = null;
    const flush = () => { if (run.length > 1) out += `<polyline points="${run.join(' ')}" fill="none" stroke="${col}" stroke-opacity="${g ? 0.28 : 1}" stroke-width="2" ${dash ? `stroke-dasharray="${dash}"` : ''} stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`; };
    arr.forEach((m, f) => {
      if (m.v == null) return;
      const pt = `${X(f).toFixed(1)},${Y(m.v).toFixed(1)}`;
      if (g !== null && m.guess !== g) { run.push(pt); flush(); run = []; }
      g = m.guess; run.push(pt);
    });
    flush();
  });
  out += `<line class="cur" x1="0" x2="0" y1="${padT}" y2="${H - padB}" stroke="#FCFCFC" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`;
  svg.innerHTML = out;
  svg._X = X; svg._W = W;
  svg._inv = (px) => Math.round(Math.max(0, Math.min(1, (px - padL) / (W - padL - padR))) * (n - 1));
  if (!svg._bound) {
    svg._bound = true;
    const go = (e) => { const r = svg.getBoundingClientRect(); stop(); show(svg._inv((e.clientX - r.left) / r.width * svg._W)); };
    svg.addEventListener('pointerdown', (e) => { svg.setPointerCapture(e.pointerId); go(e); svg._drag = true; });
    svg.addEventListener('pointermove', (e) => { if (svg._drag) go(e); });
    svg.addEventListener('pointerup', () => { svg._drag = false; });
  }
}
function moveCursor(svg) { const c = svg.querySelector('.cur'); if (c && svg._X) { const x = svg._X(st.frame); c.setAttribute('x1', x); c.setAttribute('x2', x); } }

// ── 칸 채우기 ──
const tbody = document.querySelector('#tbl tbody');
const cell = (m, signed) => `<span class="${m.guess ? 'guess' : ''}">${fmt(m, signed)}</span>`;
function renderTable() {
  const f = st.frame, sel = st.sel;
  tbody.innerHTML = JOINTS.map((j) => {
    if (j.trunk) { const m = st.series.trunk.M[f]; return `<tr role="button" tabindex="0" data-k="${j.key}" aria-pressed="${sel === j.key}"><td>${j.name}</td><td colspan="2">${cell(m, true)}</td><td>–</td></tr>`; }
    const l = st.series[j.key].L[f], r = st.series[j.key].R[f];
    const diff = (l.v == null || r.v == null) ? '–' : Math.round(Math.abs(l.v - r.v)) + '°';
    return `<tr role="button" tabindex="0" data-k="${j.key}" aria-pressed="${sel === j.key}"><td>${j.name}</td><td>${cell(l)}</td><td>${cell(r)}</td><td>${diff}</td></tr>`;
  }).join('');
}
tbody.addEventListener('click', (e) => { const tr = e.target.closest('tr'); if (tr) select(tr.dataset.k); });
tbody.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { const tr = e.target.closest('tr'); if (tr) { e.preventDefault(); select(tr.dataset.k); } } });

function renderNow() {
  const J = JOINTS.find((j) => j.key === st.sel), f = st.frame;
  $('singleTitle').textContent = J.trunk ? '몸통 기울기' : J.name + ' 각도';
  if (J.trunk) { $('nowL').parentElement.firstChild.textContent = '오른쪽으로'; $('nowL').textContent = fmt(st.series.trunk.M[f], true); $('nowR').parentElement.style.display = 'none'; }
  else { $('nowL').parentElement.firstChild.textContent = '왼쪽'; $('nowR').parentElement.style.display = ''; $('nowL').textContent = fmt(st.series[st.sel].L[f]); $('nowR').textContent = fmt(st.series[st.sel].R[f]); }
}
function select(k) { st.sel = k; chartSVG($('chart'), k, 180); update(); }

// 화면 영상은 그 장면 시각으로 옮겨 간 뒤에 그린다. 빨리 넘길 때는 마지막 요청만 그린다.
let want = null, busy = false, waiters2 = [];
async function pump() {
  if (busy) return; busy = true;
  while (want !== null) {
    const f = want; want = null;
    try { await st.seeker.seek(f); if (want === null && st.vid) await draw(f); } catch (e) { console.warn(e.message); }
    if (want === null) { const w = waiters2; waiters2 = []; w.forEach((r) => r()); }
  }
  busy = false;
}
function update() {
  const f = st.frame;
  $('seek').value = f;
  $('rFrame').textContent = (f + 1) + ' / ' + st.n + '장';
  $('rTime').textContent = (f / st.fps).toFixed(3) + '초' + (st.lostFlags[f] ? ' · 선수를 못 찾은 장면' : '');
  renderTable(); renderNow(); moveCursor($('chart'));
}
function show(f) { // 바로 화면 숫자를 바꾸고, 영상 그림은 준비되는 대로 그린다. 그려질 때 풀리는 약속을 돌려준다.
  st.frame = Math.max(0, Math.min(st.n - 1, f));
  update();
  want = st.frame;
  const p = new Promise((r) => waiters2.push(r));
  pump();
  return p;
}
function stop() { st.playing = false; $('bPlay').textContent = '재생'; }
async function play() {
  st.playing = true; $('bPlay').textContent = '멈춤';
  const token = ++playToken;
  while (st.playing && token === playToken && st.frame < st.n - 1) {
    const t0 = performance.now();
    await show(st.frame + 1);               // 모든 장면을 하나씩 거친다(건너뛰지 않는다)
    const wait = 1000 / st.fps / st.speed - (performance.now() - t0);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  if (token === playToken) stop();
}
let playToken = 0;

$('bPrev').onclick = () => { stop(); show(st.frame - 1); };
$('bNext').onclick = () => { stop(); show(st.frame + 1); };
$('bPlay').onclick = () => { if (st.playing) { stop(); } else { if (st.frame >= st.n - 1) st.frame = 0; play(); } };
$('seek').oninput = (e) => { stop(); show(+e.target.value); };
document.querySelectorAll('.speed .chip').forEach((b) => b.onclick = () => {
  st.speed = +b.dataset.sp;
  document.querySelectorAll('.speed .chip').forEach((x) => x.setAttribute('aria-pressed', x === b));
});
document.addEventListener('keydown', (e) => {
  if (app.dataset.screen !== 'view' || e.target.tagName === 'INPUT') return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); stop(); show(st.frame - 1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); stop(); show(st.frame + 1); }
});

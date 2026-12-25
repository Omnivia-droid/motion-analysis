// 움직임 분석 — 지도자용. 화면 ① 영상 올리기 → ② 선수 짚기 → 분석 중 → ③ 보기(시안 B).
// 영상은 이 기기 안에서만 쓴다. 이 파일은 같은 주소의 정적 파일 말고는 어디에도 요청하지 않는다.
import './netguard.js';
import { fileKey, loadResult, saveResult, countResults, clearResults } from './save.js';
import { deliver, canvasPng, pickRoute, makeVideo } from './export.js';
import { openVideo, probeTiming, makeSeeker, fitEnd, frameBitmap, framePixels, pixelCanvas, frameForWorker, setFrameMode, getFrameMode, frameSource } from './video.js';
import { cellFp, fpDiff, cropRegions } from './fp.js';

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
    const key = { detect: 'detected', probe: 'probed', croptest: 'croptested' }[m.where];
    if (key && waiters[key]) { waiters[key].rej(new Error(m.message)); delete waiters[key]; }
    if (m.where === 'init') worker._ready(null);
    if (m.where === 'frame') failRun(m.message);
  } else if (waiters[m.type]) { waiters[m.type].res(m); delete waiters[m.type]; }
};
worker.onerror = (e) => { workerErr = e.message; worker._ready(null); };
worker.postMessage({ type: 'init', ep: params.get('ep') || 'auto', simCrop: +params.get('simcrop') || 0 });   // simcrop: 시험용(worker.js 참고)

// ── 입체 일꾼 (미디어파이프 세계 좌표). 몸의 점 일꾼과 따로 돌고, 장면 그림은 두 일꾼이 직접 주고받는다 ──
// 12-24: 지도자 의견으로 입체 보기는 넣지 않기로 했다. 기본은 끔 — 입체 일꾼을 만들지 않아 도구(45MB)도 받지 않는다.
// 다시 볼 때만 주소 끝에 ?3d=1 을 붙인다(?demo=… 로 열면 저절로 켠다).
const USE3D = (params.get('3d') === '1' || !!params.get('demo')) && params.get('no3d') !== '1';
app.dataset.use3d = USE3D ? '1' : '0';
const MODEL3D = params.get('m3') || 'heavy';          // 입체 모델: heavy | full | lite (시험 뒤 정함)
let w3Info = null, w3Err = USE3D ? null : '입체 보기 끔';
const worker3 = USE3D ? new Worker(new URL('./worker3d.js', import.meta.url), { type: 'module' }) : { postMessage() {} };
const w3Ready = new Promise((res) => { worker3._ready = res; });
worker3.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'ready') { w3Info = m; worker3._ready(m); }
  else if (m.type === 'pose3d') onPose3d(m);
  else if (m.type === 'error') {
    w3Err = m.message; console.warn('입체 일꾼 오류:', m.message);
    if (m.where === 'init') worker3._ready(null); else lose3d();
  }
};
worker3.onerror = (e) => { w3Err = e.message; console.warn('입체 일꾼 오류:', e.message); worker3._ready(null); lose3d(); };
if (USE3D) {
  const ch = new MessageChannel(); worker.postMessage({ type: 'port3d', port: ch.port1 }, [ch.port1]); worker3.postMessage({ type: 'port', port: ch.port2 }, [ch.port2]);
  worker3.postMessage({ type: 'init', model: MODEL3D });
} else worker3._ready(null);

// ── 안 될 때 알려 줄 정보(선수 짚기 화면 아래에 접어 둔다). 영상 그림은 들어가지 않고 숫자만 ──
const diag = { inputDiff: null, top: null, tries: null, switched: false };
if (params.get('fm')) setFrameMode(+params.get('fm') || 0);   // 시험용: 장면 그림 뜨는 방식을 정해 놓고 연다
function showDiag() {
  const w = workerInfo || {}, g = w.gpuCheck, L = [];
  L.push('계산: ' + (w.ep === 'webgpu' ? '그래픽(WebGPU)' : w.ep === 'wasm' ? '기본(wasm)' : '준비 안 됨') + (g ? ' · 자가 시험 ' + (g.ok ? '통과' : '실패 → 기본으로 바꿈') + (g.diff != null ? ' (' + (+g.diff).toPrecision(2) + ')' : '') + (g.why ? ' ' + g.why : '') : '') + (diag.switched ? ' · 도중에 기본으로 바꿈' : ''));
  L.push('장면 그림: 방식 ' + getFrameMode() + (getFrameMode() === 0 ? '(' + frameSource() + ')' : getFrameMode() >= 3 ? '(색 숫자)' : '') + (diag.inputDiff != null ? ' · 화면과 차이 ' + diag.inputDiff.toFixed(1) : ''));
  if (diag.crop) L.push('잘라 본 그림 차이: ' + diag.crop.map((c) => '방식' + c[0] + ' ' + c[1].toFixed(1)).join(' → ') + (diag.firstCrop != null ? ' · 첫 장면 ' + (Array.isArray(diag.firstCrop) ? diag.firstCrop[0].toFixed(1) + ' → 숫자에서 바로 자르기 ' + diag.firstCrop[1].toFixed(1) : diag.firstCrop.toFixed(1)) : ''));
  if (diag.top) L.push('자동 찾기 점수: ' + (diag.top.length ? diag.top.join(', ') : '없음') + (diag.fullTop != null ? ' · 나누기 전 ' + diag.fullTop + ' · 구역 ' + diag.tiles : ''));
  if (diag.cands && diag.cands.length) L.push('후보(사람 점수/자세 점수): ' + diag.cands.join(', '));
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
  stats: { frameMs: [], wallMs: 0, ms3: [] },
  use3d: false, w3state: 'ok', w3: null, v3: null, has3: null, win3: null, done3: 0, mode3d: false,
  fileKey: null, restored: false, savedBytes: 0, exporting: false,
};
window.LFC = { st, params, setBox(b) { st.box = b.slice(0, 4); }, info: () => workerInfo };

// ── 화면 바꾸기 ──
function screen(v) {
  app.dataset.screen = v;
  if (v === 'start') refreshMem();
  $('btnOther').style.display = v === 'view' ? '' : 'none';
  if (v !== 'view') { stop(); $('meta').textContent = ''; }
}
// why: 어느 단계에서 왜 막혔는지. 화면 사진 한 장으로 원인을 가릴 수 있게 오류 글 아래에 작게 적는다(영상 그림·파일 이름은 넣지 않는다).
const VER = '12-24 ③';   // index.html의 「화면 판」과 같아야 한다. 다르면 폰에 옛 파일이 섞여 남은 것
const verNote = () => (window.LFC_HTML === VER ? '화면 판 ' + VER : '화면 판 ' + (window.LFC_HTML || '옛 판') + ' / 코드 판 ' + VER);
if ($('ver')) $('ver').textContent = verNote();
// 옛 화면 파일이 폰에 남아 「알려 줄 정보」 칸이 없을 때는 오류 글 뒤에 이어 적는다
function setWhy(t) { const el = $('startWhy'); if (el) el.textContent = t; else if (t) $('startErr').textContent += ' (' + t + ')'; }
function startError(msg, why) { $('startErr').textContent = msg; setWhy(why ? '알려 줄 정보: ' + why + ' · ' + verNote() : ''); screen('start'); }
function deviceBrief() {
  const u = navigator.userAgent;
  const dev = /iPhone/.test(u) ? '아이폰' : /iPad/.test(u) ? '아이패드' : /Android/.test(u) ? '안드로이드' : /Macintosh/.test(u) ? '맥' : /Windows/.test(u) ? '윈도우' : '기타';
  const os = (u.match(/(?:iPhone OS|CPU OS|Android|Mac OS X) ([\d_.]+)/) || [])[1];
  const app = /KAKAOTALK/i.test(u) ? '카카오톡 안' : /NAVER/i.test(u) ? '네이버 앱 안' : /Instagram|FBAN|FBAV/i.test(u) ? '인스타·페이스북 안' : /CriOS/.test(u) ? '크롬' : /SamsungBrowser/.test(u) ? '삼성 인터넷' : /Edg/.test(u) ? '엣지' : /Chrome/.test(u) ? '크롬' : /Safari/.test(u) ? '사파리' : '기타 브라우저';
  return dev + (os ? ' ' + os.replace(/_/g, '.') : '') + ' · ' + app;
}

// ── ① 영상 고르기 ──
$('btnUpload').onclick = () => $('file').click();   // 자판으로 누를 때만 온다(손가락·마우스는 버튼 위에 덮인 고르는 칸을 직접 누른다)
// 같은 영상을 다시 골라도 알림이 오게, 고르는 창을 열기 직전에 비운다.
// 고른 직후에 비우면 아이폰이 사진첩에서 꺼내 둔 임시 파일을 지워 영상을 못 읽을 수 있다(추정) → 고른 뒤에는 그대로 둔다.
$('file').onclick = (e) => { e.target.value = ''; };
$('file').onchange = (e) => {
  const f = e.target.files[0];
  if (!f) return;
  loadFile(f).catch((err) => {
    console.warn('영상 받기 실패:', err);
    try { if (st.vid) { st.vid.dispose(); st.vid = null; } } catch (e2) { /* 그대로 둔다 */ }
    startError(OPEN_ERR, '예상 못 한 오류 · ' + (err && err.message ? err.message : err) + ' · ' + deviceBrief());
  });
};
$('btnOther').onclick = reset;
$('btnStop').onclick = () => { st.aborting = true; worker.postMessage({ type: 'abort' }); };

function reset() {
  stop();
  worker.postMessage({ type: 'abort' });
  if (st.vid) st.vid.dispose();
  Object.assign(st, { fileKey: null, restored: false, vid: null, timing: null, seeker: null, n: 0, box: null, kp: null, sc: null, lostFlags: null, lost: 0, wins: null, series: null, frame: 0, aborting: false, stats: { frameMs: [], wallMs: 0, ms3: [] }, use3d: false, w3: null, v3: null, has3: null, win3: null, done3: 0 });
  set3d(false);
  $('loaded').hidden = true; $('saveMsg').textContent = '';
  $('startErr').textContent = ''; setWhy('');
  screen('start');
}

const OPEN_ERR = '이 영상은 이 브라우저에서 열 수 없어요. 원본 파일(mp4·mov)로 다시 골라 주세요.';

async function loadFile(file) {
  reset();
  let found = null;
  let stage = '영상 열기';
  const t0 = performance.now();
  screen('pick');
  setPick('wait');
  try {
    const vid = await openVideo(file);
    st.vid = vid;
    st.vw = vid.video.videoWidth; st.vh = vid.video.videoHeight; st.dur = vid.video.duration;
    stage = '1초 장면 수 재기';
    st.timing = await probeTiming(vid.video);
    st.fps = st.timing.fps;
    st.seeker = makeSeeker(vid.video, st.timing, vid.reopen);
    stage = '끝 장면 찾기';
    st.n = await fitEnd(st.seeker, st.timing);
    if (st.n < 2) throw new Error('장면이 너무 적음');
    stage = '기억한 결과 찾기';
    // 전에 분석한 같은 영상이면 선수 짚기·분석을 건너뛴다(내용으로 가린다. USE3D일 땐 입체 값이 없어 쓰지 않는다)
    if (!USE3D) {
      st.fileKey = await fileKey(file);
      const rec = await loadResult(st.fileKey, { n: st.n, vw: st.vw, vh: st.vh });
      found = rec;
    }
  } catch (err) {
    console.warn('영상 열기 실패:', err.message);
    const facts = st.vid ? ` · ${st.vw}×${st.vh} · 길이 ${(+st.dur).toFixed(1)}초 · ${st.vid.openInfo ? st.vid.openInfo.how : '여는 코드가 옛 판'}` : '';
    const kind = (file.type || '종류 모름') + ' ' + (file.size / 1048576).toFixed(1) + 'MB';
    const why = `${stage}에서 멈춤 · ${err.message}${facts} · ${((performance.now() - t0) / 1000).toFixed(1)}초 걸림 · ${kind} · ${deviceBrief()}`;
    if (st.vid) { st.vid.dispose(); st.vid = null; }
    return startError(OPEN_ERR, why);
  }
  if (found) return restore(found);
  await showFirstFrame();
}

// 기억해 둔 결과로 보기 화면을 바로 만든다
function restore(rec) {
  st.kp = rec.kp; st.sc = rec.sc; st.lostFlags = rec.lostFlags; st.lost = rec.lost; st.box = rec.box; st.restored = true;
  st.w3 = null; st.v3 = null; st.has3 = null; st.win3 = null;
  prepareView(); $('loaded').hidden = false; screen('view'); updateSaveNote(); show(0);
}
// 「다시 분석하기」: 같은 영상으로 선수 짚기부터 다시 한다
$('btnRedo').onclick = () => {
  if (!st.vid || st.exporting) return;
  stop(); $('loaded').hidden = true; st.restored = false; st.box = null; st.kp = null; st.sc = null; st.wins = null; st.series = null; $('saveMsg').textContent = '';
  screen('pick'); setPick('wait'); showFirstFrame();
};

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
  // 첫 장면을 색 숫자로 읽는다. 화면에 보여 주는 그림도, 선수를 찾을 그림도 이 숫자 하나에서 나온다(보이는 것과 분석하는 것이 같다).
  const im = await framePixels(v);
  firstCanvas.getContext('2d').drawImage(pixelCanvas(), 0, 0, pickCv.width, pickCv.height);
  drawPick(null);
  const r = await workerReady;
  if (!r) return setPick('fail');
  const fp = gridFp(firstCanvas), regs = cropRegions(im.width, im.height);
  const ref = regs.map(([x, y, s]) => cellFp(im.data, im.width, x, y, s));
  const worst = (fps) => Math.max(...fps.map((f, k) => fpDiff(f, ref[k])));
  // 선수 찾기는 첫 장면의 색 숫자를 그대로 넘겨서 한다(일꾼이 간직해 두고, 직접 짚을 때도 그 그림에서 찾는다)
  let d;
  worker.postMessage({ type: 'detect', px: im.data.buffer, w: im.width, h: im.height, fp, regions: regs }, [im.data.buffer]);
  try { d = await expect('detected'); } catch (e) { return setPick('fail'); }
  diag.firstCrop = d.cropDiff;
  diag.top = d.top; diag.fullTop = d.fullTop; diag.tiles = d.tiles; diag.cands = d.boxes.slice(0, 8).map((b) => (+b[4]).toFixed(2) + '/' + (b[5] != null ? (+b[5]).toFixed(2) + '(' + b[6] + ')' : '-'));
  // 분석 때 장면을 넘길 방식 고르기: 일꾼이 받은 그림을 전체로 봐도, 잘라 봐도 화면 그림과 같아야 한다. 다르면 다음 방식으로 바꿔 다시 본다.
  // 12-24 갤럭시에서 선수를 못 찾았다: 전체로 본 지문은 같았는데(차이 1.4) 잘라 쓴 그림이 달랐던 것으로 보인다(폰에서 직접 확인하지는 못함). 그래서 잘라 본 것까지 견준다.
  const failBelow = +params.get('fptest') ? Math.max(2, +params.get('fptest')) : 0;   // fptest: 시험용 — 앞쪽 방식을 틀린 것으로 치고 방식을 바꾸는 길을 돌려 본다
  diag.crop = [];
  for (;;) {
    const mode = getFrameMode(), fr = await frameForWorker(v);
    worker.postMessage({ type: 'croptest', ...fr.msg, mode, fp, regions: regs }, fr.transfer);
    let t;
    try { t = await expect('croptested'); } catch (e) { return setPick('fail'); }
    const cd = mode < failBelow ? 99 : worst(t.fps);
    diag.crop.push([mode, cd]); diag.inputDiff = t.inputDiff;
    if ((cd <= 5 && !(t.inputDiff > 12)) || mode >= 3) break;
    setFrameMode(mode + 1);
  }
  st.detect = d;
  if (!d.boxes.length) return setPick('none');
  const area = (b) => (b[2] - b[0]) * (b[3] - b[1]);
  // 자세가 제대로 잡히는 사람 가운데 가장 큰 사람을 고른다. 「제대로」는 자세 점수 0.4 이상·믿을 만한 점 8개 이상이면서,
  // 자세 점수가 가장 좋은 사람의 4분의 3 이상(몸이 잘린 구경꾼·가방은 여기서 빠진다).
  // 그런 사람이 없으면 사람일 가능성이 가장 높은 상자의 절반 이상인 것 가운데 가장 큰 상자.
  const bestPose = Math.max(0, ...d.boxes.map((b) => b[5] || 0));
  const sure = d.boxes.filter((b) => b[5] >= Math.max(0.4, bestPose * 0.75) && b[6] >= 8);
  const topScore = Math.max(...d.boxes.map((b) => b[4]));
  const best = (sure.length ? sure : d.boxes.filter((b) => b[4] >= topScore * 0.5)).sort((a, b) => area(b) - area(a))[0];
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
  worker.postMessage({ type: 'probe', x, y });   // 일꾼이 간직한 첫 장면(화면에 보이는 그림과 같은 것)에서 찾는다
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
const wake = () => { if (inflightWake) { inflightWake(); inflightWake = null; } };
// 입체 쪽 일이 멈추면 입체만 포기하고 2D 분석은 그대로 끝낸다. 못 만든 장면은 「없음」으로 남는다.
function lose3d() { if (st.use3d) { st.use3d = false; st.w3state = 'lost'; worker.postMessage({ type: 'drop3d' }); wake(); maybeFinish(); } }
function maybeFinish() { if (runResolve && runDone >= st.n && (!st.use3d || st.done3 >= st.n)) runResolve('done'); }
function progress() {
  const n = st.n, d = st.use3d ? Math.min(runDone, st.done3) : runDone, el = (performance.now() - st.t0) / 1000;
  $('runCount').innerHTML = `${d}<small>/ ${n}장 분석했어요</small>`;
  $('runFill').style.width = (d / n * 100) + '%';
  $('runBar').setAttribute('aria-valuenow', Math.round(d / n * 100));
  if (d >= 5) $('runMsg').textContent = `약 ${Math.max(1, Math.round(el / d * (n - d)))}초 남았어요. 이 화면을 닫지 말아 주세요.`;
}
function onPose3d(m) {
  if (m.run !== st.runId || !st.w3) return;
  st.done3++;
  if (m.ok) { st.w3.set(m.world, m.i * 99); st.v3.set(m.vis, m.i * 33); st.has3[m.i] = 1; }
  st.win3.set(m.win, m.i * 3);
  st.stats.ms3.push(m.ms);
  wake(); progress(); maybeFinish();
}
function failRun(msg) {
  console.warn('분석 실패:', msg);
  st.aborting = true; st.failed = true;
  if (runResolve) runResolve('error');
}
function onFrame(m) {
  if (m.run !== st.runId) return;
  inflight--; wake();
  if (m.skipped) return;
  st.kp.set(m.kp, m.i * 52); st.sc.set(m.sc, m.i * 26);
  if (m.lost) { st.lostFlags[m.i] = 1; st.lost++; }
  st.stats.frameMs.push(m.ms);
  runDone++;
  progress(); maybeFinish();
}

async function analyze() {
  const n = st.n, v = st.vid.video;
  st.kp = new Float32Array(n * 52); st.sc = new Float32Array(n * 26); st.lostFlags = new Uint8Array(n); st.lost = 0;
  st.aborting = false; st.failed = false; st.runId++; runDone = 0; inflight = 0; st.stats = { frameMs: [], wallMs: 0, ms3: [] };
  $('runCount').innerHTML = `0<small>/ ${n}장 분석했어요</small>`; $('runFill').style.width = '0%'; $('runMsg').textContent = '영상을 한 장씩 넘기며 몸의 점을 찾고 있어요. 이 화면을 닫지 말아 주세요.';
  screen('run');
  // 입체 분석 도구가 아직 준비 중이면 기다린다. 못 불러왔으면 입체 없이 2D 분석만 한다.
  const w3ok = !!(await w3Ready);
  if (st.aborting) return reset();
  st.use3d = w3ok; st.w3state = w3ok ? 'ok' : 'noinit'; st.done3 = 0;
  st.w3 = new Float32Array(n * 99); st.v3 = new Float32Array(n * 33); st.has3 = new Uint8Array(n); st.win3 = new Float32Array(n * 3);
  worker.postMessage({ type: 'begin', box: st.box, run: st.runId, n, with3d: w3ok });
  const finished = new Promise((res) => { runResolve = res; });
  st.t0 = performance.now();
  try {
    for (let i = 0; i < n && !st.aborting; i++) {
      // 2D 쪽은 한 번에 2장까지, 입체 쪽이 너무 뒤처지면(14장 넘게) 기다린다
      while ((inflight >= 2 || (st.use3d && i - st.done3 > 14)) && !st.aborting) await new Promise((r) => { inflightWake = r; });
      if (st.aborting) break;
      await st.seeker.seek(i);
      const fr = await frameForWorker(v);
      inflight++;
      worker.postMessage({ type: 'frame', i, run: st.runId, mode: getFrameMode(), ...fr.msg }, fr.transfer);
    }
  } catch (err) { failRun(err.message); }
  let outcome = 'aborted';
  if (st.failed) outcome = 'error';
  else if (!st.aborting) outcome = await finished;
  else if (runDone >= n) outcome = 'done';
  runResolve = null;
  st.stats.wallMs = performance.now() - st.t0;
  if (outcome === 'done') {
    prepareView(); $('loaded').hidden = true; screen('view'); updateSaveNote(); show(0);
    if (!USE3D) remember();
  }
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
  if (st.mode3d) showPose3d();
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
  updateSaveNote();
});

// ── 이 기기에 기억한 결과 ──
async function remember() {   // 분석이 끝나면 저절로. 실패해도 화면은 그대로
  if (!st.fileKey) return;
  st.savedBytes = await saveResult(st.fileKey, { n: st.n, vw: st.vw, vh: st.vh, fps: st.fps, dur: st.dur, timing: st.timing, box: st.box, lost: st.lost, kp: st.kp, sc: st.sc, lostFlags: st.lostFlags });
}
async function refreshMem() {
  const c = await countResults();
  $('mem').hidden = c === 0;
  $('memCount').textContent = `이 기기에 기억한 분석 결과 ${c}개`;
}
let forgetTimer = 0;
const FORGET = '기억한 결과 지우기';
$('btnForget').onclick = async () => {
  if ($('btnForget').textContent === FORGET) {   // 첫 번째: 확인 문구로 바꾸고 몇 초 뒤 되돌린다
    $('btnForget').textContent = '정말 지울까요? 한 번 더 눌러 주세요';
    forgetTimer = setTimeout(() => { $('btnForget').textContent = FORGET; }, 4000);
    return;
  }
  clearTimeout(forgetTimer); $('btnForget').textContent = FORGET;
  await clearResults(); refreshMem();
};
refreshMem();

// ── 저장: 이 장면 사진 · 점·선 영상 ──
const speedName = () => document.querySelector('.speed .chip[aria-pressed="true"]').textContent.trim();
function updateSaveNote() { $('saveNote').textContent = `지금 고른 재생 속도(${speedName()})로 저장돼요.`; }
const saveMsg = (t) => { $('saveMsg').textContent = t || ''; };
// 지금 장면이 무대에 다 그려질 때까지 기다린다
const settled = () => new Promise((r) => { if (!busy && want === null) r(); else waiters2.push(r); });
const outcomeText = { shared: '공유했어요.', downloaded: '내려받았어요.', dismissed: '' };

$('btnPhoto').onclick = async () => {
  if (st.exporting || !st.wins) return;
  saveMsg('');
  try {
    await settled();
    const name = `움직임분석-장면-${String(st.frame + 1).padStart(4, '0')}.png`;
    const o = await deliver(await canvasPng(cv), name, 'image/png');
    saveMsg(o === 'dismissed' ? '' : '사진을 ' + outcomeText[o]);
  } catch (err) { console.warn('사진 저장 실패:', err.message); saveMsg('사진을 저장하지 못했어요. 다시 눌러 주세요.'); }
};

const NO_VIDEO = '이 브라우저에서는 영상으로 저장할 수 없어요. 크롬이나 사파리 최신판으로 열어 주세요.';
let expAbort = false, expResult = null;
function expShow(mode, title, msg) {   // mode: run | done | end
  $('exp').hidden = false; $('expTitle').textContent = title; $('expMsg').textContent = msg || '';
  $('btnExpCancel').hidden = mode !== 'run'; $('btnExpSave').hidden = mode !== 'done'; $('btnExpClose').hidden = mode === 'run';
}
function lockView(on) {
  st.exporting = on; app.dataset.busy = on ? '1' : '0';
  for (const id of ['transport', 'colRight', 'btnOther', 'btnPhoto', 'btnVideo', 'btnRedo']) $(id).inert = on;
}
function expProgress(d, n) {
  $('expCount').innerHTML = `${d}<small>/ ${n}장 만들었어요</small>`;
  $('expFill').style.width = (d / n * 100) + '%'; $('expBar').setAttribute('aria-valuenow', Math.round(d / n * 100));
}
$('btnExpCancel').onclick = () => { expAbort = true; };
$('btnExpClose').onclick = () => { $('exp').hidden = true; expResult = null; };
$('btnExpSave').onclick = async () => {   // 사파리는 누른 직후에만 공유를 받아 줘서, 다 만든 뒤 한 번 더 누르게 한다
  if (!expResult) return;
  const r = expResult;
  try {
    const o = await deliver(r.blob, r.name, r.type);
    if (o === 'dismissed') return;
    $('exp').hidden = true; expResult = null; saveMsg('영상을 ' + outcomeText[o]);
  } catch (err) { console.warn('영상 내보내기 실패:', err.message); expShow('done', '다 만들었어요', '저장하지 못했어요. 한 번 더 눌러 주세요.'); }
};

$('btnVideo').onclick = async () => {
  if (st.exporting || !st.wins) return;
  saveMsg(''); expResult = null; expAbort = false;
  const n = st.n, speed = st.speed, back = st.frame, label = speedName().replace(/\s/g, '');
  stop(); playToken++;
  lockView(true);
  const route = await pickRoute(cv.width, cv.height, params.get('export'), st.fps, speed);
  if (!route) { expShow('end', '영상으로 저장할 수 없어요', NO_VIDEO); lockView(false); return; }
  await settled();
  expProgress(0, n);
  expShow('run', '영상을 만들고 있어요', route.kind === 'recorder'
    ? '이 브라우저에서는 화면을 실시간으로 녹화해서 만들어요. 시간이 더 걸리고, 장면이 빠지거나 길이가 조금 달라질 수 있어요. 이 화면을 닫지 말아 주세요.'
    : '이 화면을 닫지 말아 주세요. 다른 조작은 끝날 때까지 잠겨요.');
  try {
    const r = await makeVideo(route, {
      cv, n, fps: st.fps, speed, aborted: () => expAbort, onProgress: (d) => expProgress(d, n),
      renderFrame: async (i) => { await st.seeker.seek(i); await draw(i); },
    });
    if (!r) expShow('end', '영상 만들기를 그만뒀어요', '');
    else {
      expResult = { blob: r.blob, type: r.type, name: `움직임분석-${label}.${r.ext}` };
      expShow('done', '다 만들었어요', `${n}장 · 파일 크기 ${(r.blob.size / 1048576).toFixed(1)}MB. 아래 「저장하기」를 눌러 주세요.`);
    }
  } catch (err) {
    console.warn('영상 만들기 실패:', err && err.message);
    expShow('end', '영상을 만들다가 멈췄어요', '다시 눌러 보세요. 계속 안 되면 크롬이나 사파리 최신판으로 열어 주세요.');
  }
  lockView(false);
  if (st.vid) show(Math.min(back, st.n - 1));   // 보던 장면으로 돌아온다
};
// ── 입체로 돌려 보기 ──
// three.js는 처음 누를 때 불러온다(영상 보기만 쓰는 사람은 받지 않는다). 못 불러오거나 WebGL이 없어도 영상·표·그래프는 그대로 쓴다.
let v3d = null, v3dState = 'none';   // none | loading | ok | fail
function pose3d(f) {
  if (!st.has3 || !st.has3[f]) return null;
  return { world: st.w3.subarray(f * 99, f * 99 + 99), vis: st.v3.subarray(f * 33, f * 33 + 33) };
}
function say3d(text) { const m = $('msg3d'); m.textContent = text || ''; m.classList.toggle('on', !!text); }
function showPose3d() {
  if (v3dState === 'fail') return say3d('이 기기에서는 입체 화면을 그릴 수 없어요. 영상과 각도 표는 그대로 쓸 수 있어요.');
  if (v3dState !== 'ok') return;
  const p = pose3d(st.frame);
  v3d.setFrame(st.frame, p);
  say3d(p ? '' : st.w3state === 'noinit' ? '입체 분석 도구를 불러오지 못했어요. 영상과 각도 표는 그대로 쓸 수 있어요.'
    : st.w3state === 'lost' ? '입체 분석이 중간에 멈춰서 이 장면은 입체로 만들지 못했어요.' : '이 장면은 입체로 만들지 못했어요.');
}
function lookPreset(name) {
  document.querySelectorAll('#dirs .chip').forEach((b) => b.setAttribute('aria-pressed', b.dataset.look === name));
  if (v3d) v3d.look(name);
}
async function set3d(on) {
  if (on === st.mode3d) return;
  st.mode3d = on;
  app.dataset.mode = on ? '3d' : 'video';
  $('stage').classList.toggle('three', on);
  $('tVideo').setAttribute('aria-pressed', !on); $('t3d').setAttribute('aria-pressed', on);
  if (!on) { if (v3d) v3d.setActive(false); say3d(''); return; }
  if (v3dState === 'none') {
    v3dState = 'loading';
    try {
      const m = await import('./view3d.js');
      v3d = m.createView3d($('stage3d'), { onUserMove: () => document.querySelectorAll('#dirs .chip').forEach((b) => b.setAttribute('aria-pressed', 'false')) });
      v3dState = 'ok';
    } catch (err) { console.warn('입체 화면 준비 실패:', err.message); v3dState = 'fail'; }
  }
  if (!st.mode3d) return;                                   // 불러오는 사이 영상으로 돌아갔다
  if (v3d) { lookPreset('camera'); v3d.setActive(true); }
  showPose3d();
}
$('tVideo').onclick = () => set3d(false);
$('t3d').onclick = () => set3d(true);
document.querySelectorAll('#dirs .chip').forEach((b) => b.onclick = () => lookPreset(b.dataset.look));
Object.assign(window.LFC, { view3d: () => v3d, set3d, pose3d, w3: () => ({ info: w3Info, err: w3Err }) });

// ── 시안용: ?demo=golf.mp4 처럼 열면 samples/ 안의 예시 영상을 바로 열고, 선수를 찾으면 분석한 뒤 입체로 보여 준다 ──
if (params.get('demo')) (async () => {
  try {
    const name = params.get('demo').replace(/[^\w.-]/g, '');
    const r = await fetch('samples/' + name);
    if (!r.ok) throw new Error('예시 영상 없음 ' + r.status);
    await loadFile(new File([await r.blob()], name, { type: 'video/mp4' }));
    if (!st.box || app.dataset.screen !== 'pick') return;      // 선수를 못 찾았으면 짚는 화면에서 멈춘다
    await analyze();
    if (app.dataset.screen === 'view' && params.get('view') !== 'video') await set3d(true);
  } catch (err) { console.warn('예시 영상 열기 실패:', err.message); startError('예시 영상을 열지 못했어요.'); }
})();

document.addEventListener('keydown', (e) => {
  if (app.dataset.screen !== 'view' || e.target.tagName === 'INPUT' || st.exporting) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); stop(); show(st.frame - 1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); stop(); show(st.frame + 1); }
});

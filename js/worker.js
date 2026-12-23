// 선수 찾기(YOLOX tiny)와 몸의 점 찾기(RTMPose-m, Halpe26 26점)를 화면과 따로 돌리는 일꾼.
// 입력 만들기와 출력 풀기는 rtmlib(Apache-2.0)의 RTMPose·YOLOX 처리를 그대로 옮겼다.
// 영상 그림은 이 일꾼 안에서만 쓰고 밖으로 보내지 않는다.

import { checkData, sample, maxDiff, TOL } from './gpucheck.js';

const BASE = new URL('../', import.meta.url);
const IN_W = 192, IN_H = 256;                       // RTMPose 입력
const MEAN = [123.675, 116.28, 103.53], STD = [58.395, 57.12, 57.375]; // rtmlib는 BGR 순서 그대로 여기에 맞춘다
const DET = 416;                                    // YOLOX tiny 입력
const GOOD = 0.3;                                   // 이 점수 넘는 점만 따라가기에 쓴다

let ort = null, pose = null, det = null, epName = '', track = null, gpuCheck = null;
const canvas = new OffscreenCanvas(16, 16);
const cctx = canvas.getContext('2d', { willReadFrequently: true });

async function init(want) {
  const t0 = performance.now();
  let useGpu = false;
  if (want !== 'wasm' && self.navigator && navigator.gpu) {
    try { useGpu = !!(await navigator.gpu.requestAdapter()); } catch (e) { useGpu = false; }
  }
  if (want === 'test-fallback' && !useGpu) throw new Error('이 기기에서는 WebGPU를 쓸 수 없음');
  if (want === 'webgpu' && !useGpu) throw new Error('이 기기에서는 WebGPU를 쓸 수 없음');
  ort = await import(new URL(useGpu ? 'vendor/ort.webgpu.min.mjs' : 'vendor/ort.wasm.min.mjs', BASE));
  ort.env.wasm.wasmPaths = new URL('vendor/', BASE).href;
  ort.env.wasm.numThreads = 1;      // 교차 출처 격리가 없으면 스레드를 못 쓴다
  ort.env.wasm.proxy = false;
  ort.env.logLevel = 'error';
  const load = async (name) => new Uint8Array(await (await fetch(new URL('models/' + name, BASE))).arrayBuffer());
  const [pm, dm] = await Promise.all([load('rtmpose-m-halpe26.onnx'), load('yolox-tiny.onnx')]);
  const mk = (bytes, ep) => ort.InferenceSession.create(bytes, { executionProviders: [ep], graphOptimizationLevel: 'all', logSeverityLevel: 3 });
  if (useGpu) {
    // 폰 그래픽 칩에 따라 WebGPU가 틀린 숫자를 내는 일이 있다. 정해진 입력을 넣어 기준 답과 맞는지 보고, 틀리거나 못 돌리면 기본 계산으로 바꾼다.
    try {
      pose = await mk(pm, 'webgpu');
      const r = await pose.run({ input: new ort.Tensor('float32', checkData(), [1, 3, IN_H, IN_W]) });
      const d = maxDiff(sample(r));
      gpuCheck = { diff: d, ok: d <= TOL };
      if (want === 'test-fallback') gpuCheck = { diff: 9, ok: false, forced: true };   // 시험용: 틀린 것으로 치고 바꾸는 길을 돌려 본다
      if (!gpuCheck.ok) throw new Error('기준 답과 다름');
    } catch (e) {
      gpuCheck = { ...(gpuCheck || {}), ok: false, why: String(e && e.message || e).slice(0, 120) };
      try { if (pose) await pose.release(); } catch (e2) { /* 그냥 둔다 */ }
      pose = null; useGpu = false;
    }
  }
  if (!pose) pose = await mk(pm, 'wasm');
  det = await mk(dm, 'wasm');
  epName = useGpu ? 'webgpu' : 'wasm';
  return { ep: epName, ms: performance.now() - t0, gpuCheck };
}

// 분석 도중에 그래픽 계산이 멈추면(폰에서 그래픽 장치를 잃는 일이 있다) 기본 계산으로 바꿔 한 번 더 한다
async function poseToWasm() {
  const bytes = new Uint8Array(await (await fetch(new URL('models/rtmpose-m-halpe26.onnx', BASE))).arrayBuffer());
  try { await pose.release(); } catch (e) { /* 그냥 둔다 */ }
  pose = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3 });
  epName = 'wasm';
  self.postMessage({ type: 'ep', ep: epName });
}

// ImageBitmap과 VideoFrame 둘 다 받는다
const sizeOf = (b) => (b.displayWidth ? [b.displayWidth, b.displayHeight] : [b.width, b.height]);

// ── 자세 모델 ──
function poseInput(bmp, box) {
  const W = sizeOf(bmp)[0], H = sizeOf(bmp)[1];
  const cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2;
  let sw = (box[2] - box[0]) * 1.25, sh = (box[3] - box[1]) * 1.25;   // bbox_xyxy2cs(padding=1.25)
  if (sw > sh * (IN_W / IN_H)) sh = sw / (IN_W / IN_H); else sw = sh * (IN_W / IN_H);
  const k = IN_W / sw;                                                 // 위치·크기만 바꾸는 아핀 변환(회전 없음)
  const rx0 = Math.max(0, Math.floor(cx - sw / 2) - 1), ry0 = Math.max(0, Math.floor(cy - sh / 2) - 1);
  const rx1 = Math.min(W, Math.ceil(cx + sw / 2) + 2), ry1 = Math.min(H, Math.ceil(cy + sh / 2) + 2);
  const rw = Math.max(1, rx1 - rx0), rh = Math.max(1, ry1 - ry0);
  canvas.width = rw; canvas.height = rh;
  cctx.clearRect(0, 0, rw, rh);
  cctx.drawImage(bmp, rx0, ry0, rw, rh, 0, 0, rw, rh);
  const px = cctx.getImageData(0, 0, rw, rh).data;
  const plane = IN_W * IN_H, out = new Float32Array(3 * plane);
  // cv2.warpAffine(INTER_LINEAR, 바깥은 0)과 같은 계산: 위치는 1/32 칸, 합치기는 정수, 결과는 0~255 정수로 반올림
  const ik = 1 / k, tx = IN_W / 2 - k * cx, ty = IN_H / 2 - k * cy;
  const at = (x, y, c) => {                    // c: 0=B 1=G 2=R
    if (x < 0 || y < 0 || x >= W || y >= H) return 0;
    const xx = x - rx0, yy = y - ry0;
    if (xx < 0 || yy < 0 || xx >= rw || yy >= rh) return 0;
    return px[(yy * rw + xx) * 4 + 2 - c];
  };
  const adelta = new Int32Array(IN_W);
  for (let dx = 0; dx < IN_W; dx++) adelta[dx] = Math.round(ik * dx * 1024);
  for (let dy = 0; dy < IN_H; dy++) {
    const X0 = Math.round(-tx * ik * 1024) + 16, Y0 = Math.round((ik * dy - ty * ik) * 1024) + 16;
    for (let dx = 0; dx < IN_W; dx++) {
      const X = (X0 + adelta[dx]) >> 5, Y = Y0 >> 5;
      const x0 = X >> 5, fx = X & 31, y0 = Y >> 5, fy = Y & 31;
      const w00 = (32 - fx) * (32 - fy), w01 = fx * (32 - fy), w10 = (32 - fx) * fy, w11 = fx * fy;
      for (let c = 0; c < 3; c++) {
        const v = (at(x0, y0, c) * w00 + at(x0 + 1, y0, c) * w01 + at(x0, y0 + 1, c) * w10 + at(x0 + 1, y0 + 1, c) * w11 + 512) >> 10;
        out[c * plane + dy * IN_W + dx] = (v - MEAN[c]) / STD[c];
      }
    }
  }
  return { tensor: new ort.Tensor('float32', out, [1, 3, IN_H, IN_W]), cx, cy, sw, sh };
}

async function runPose(bmp, box) {
  const inp = poseInput(bmp, box);
  let res;
  try { res = await pose.run({ input: inp.tensor }); }
  catch (e) { if (epName !== 'webgpu') throw e; await poseToWasm(); res = await pose.run({ input: inp.tensor }); }
  const sx = res.simcc_x.data, sy = res.simcc_y.data;
  const K = res.simcc_x.dims[1], Wx = res.simcc_x.dims[2], Wy = res.simcc_y.dims[2];
  const kp = new Float32Array(K * 2), sc = new Float32Array(K);
  for (let j = 0; j < K; j++) {
    let bx = 0, mx = -Infinity, by = 0, my = -Infinity;
    for (let i = 0; i < Wx; i++) { const v = sx[j * Wx + i]; if (v > mx) { mx = v; bx = i; } }
    for (let i = 0; i < Wy; i++) { const v = sy[j * Wy + i]; if (v > my) { my = v; by = i; } }
    sc[j] = 0.5 * (mx + my);
    kp[j * 2] = (bx / 2) / IN_W * inp.sw + inp.cx - inp.sw / 2;
    kp[j * 2 + 1] = (by / 2) / IN_H * inp.sh + inp.cy - inp.sh / 2;
  }
  return { kp, sc };
}

// 점 → 다음 장면 상자. track_test.py와 같다: 점수 0.3 넘는 점이 6개 이상이면 그 점들 + 여유 25%
function nextBox(kp, sc, W, H, margin) {
  let n = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let j = 0; j < sc.length; j++) {
    if (sc[j] > GOOD) { n++; x0 = Math.min(x0, kp[j * 2]); x1 = Math.max(x1, kp[j * 2]); y0 = Math.min(y0, kp[j * 2 + 1]); y1 = Math.max(y1, kp[j * 2 + 1]); }
  }
  if (n < 6) return null;
  const m = margin * Math.max(x1 - x0, y1 - y0);
  return [Math.max(0, x0 - m), Math.max(0, y0 - m), Math.min(W, x1 + m), Math.min(H, y1 + m)];
}

// ── 사람 찾기 (YOLOX tiny, NMS가 모델 안에 들어 있음) ──
// 화면이 본 첫 장면과 일꾼이 받은 그림이 같은지 보는 지문: 가로 6 × 세로 8 칸의 평균 밝기
function gridFp(bmp) {
  const gw = 48, gh = 64;
  canvas.width = gw; canvas.height = gh;
  cctx.imageSmoothingQuality = 'medium';
  cctx.drawImage(bmp, 0, 0, gw, gh);
  const px = cctx.getImageData(0, 0, gw, gh).data, out = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 6; c++) {
    let s = 0;
    for (let y = r * 8; y < r * 8 + 8; y++) for (let x = c * 8; x < c * 8 + 8; x++) { const i = (y * gw + x) * 4; s += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; }
    out.push(s / 64);
  }
  return out;
}
const fpDiff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;

async function detect(bmp) {
  const [W, H] = sizeOf(bmp), ratio = Math.min(DET / H, DET / W);
  const rw = Math.floor(W * ratio), rh = Math.floor(H * ratio);
  canvas.width = DET; canvas.height = DET;
  cctx.fillStyle = 'rgb(114,114,114)'; cctx.fillRect(0, 0, DET, DET);
  cctx.imageSmoothingQuality = 'low';
  cctx.drawImage(bmp, 0, 0, W, H, 0, 0, rw, rh);
  const px = cctx.getImageData(0, 0, DET, DET).data, plane = DET * DET, out = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) { out[i] = px[i * 4 + 2]; out[plane + i] = px[i * 4 + 1]; out[2 * plane + i] = px[i * 4]; } // BGR, 0~255 그대로
  const res = await det.run({ input: new ort.Tensor('float32', out, [1, 3, DET, DET]) });
  const d = res.dets.data, n = res.dets.dims[1], boxes = [], top = [];
  for (let i = 0; i < n; i++) {
    const s = d[i * 5 + 4];
    top.push(s);
    if (s > 0.3) boxes.push([d[i * 5] / ratio, d[i * 5 + 1] / ratio, d[i * 5 + 2] / ratio, d[i * 5 + 3] / ratio, s]);
  }
  top.sort((a, b) => b - a);
  return { boxes, top: top.slice(0, 5).map((v) => +v.toFixed(2)) };
}

// ── 직접 짚기: 누른 점을 가운데로 크기가 다른 후보 상자를 시험해 점수가 가장 높은 것을 고른다 ──
const body17 = (sc) => { let s = 0; for (let j = 0; j < 17; j++) s += sc[j]; return s / 17; };
async function probe(bmp, tx, ty) {
  const [W, H] = sizeOf(bmp), tries = [];
  for (const f of [0.06, 0.09, 0.12, 0.2, 0.35, 0.6]) {   // 선수 키가 화면 높이의 몇 분의 몇쯤일지 — 멀리서 찍은 작은 선수까지
    const bh = f * H, bw = bh * 0.45;
    const box = [tx - bw / 2, ty - bh / 2, tx + bw / 2, ty + bh / 2];
    const r = await runPose(bmp, box);
    tries.push({ frac: f, mean: body17(r.sc), good: r.sc.reduce((a, v) => a + (v > GOOD ? 1 : 0), 0), r });
  }
  tries.sort((a, b) => b.mean - a.mean);
  let best = tries[0].r, box = nextBox(best.kp, best.sc, W, H, 0.05);
  const log = tries.map((t) => ({ frac: t.frac, mean: +t.mean.toFixed(3), good: t.good }));
  if (!box) return { found: false, tries: log };
  // 찾은 점으로 상자를 다시 맞춰 한 번 더 돌린다(두 번)
  for (let pass = 0; pass < 2; pass++) {
    best = await runPose(bmp, box);
    const nb = nextBox(best.kp, best.sc, W, H, 0.05);
    if (!nb) return { found: false, tries: log };
    box = nb;
  }
  const mean = body17(best.sc), good = best.sc.reduce((a, v) => a + (v > GOOD ? 1 : 0), 0);
  // 점수가 낮아도 상자는 돌려준다. 맞는지는 화면에서 사람이 보고 정한다(weak)
  const sure = mean >= 0.4 && good >= 8;
  return { found: true, weak: !sure, box, kp: best.kp, sc: best.sc, mean, good, tries: log };
}

// ── 따라가기 ──
let queue = Promise.resolve();
self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'abort') { track = null; return; }       // 쌓인 일을 비우지 않고 건너뛰게 한다
  queue = queue.then(() => handle(m)).catch((err) => self.postMessage({ type: 'error', where: m.type, message: String(err && err.message || err) }));
};

async function handle(m) {
  if (m.type === 'init') {
    const r = await init(m.ep);
    self.postMessage({ type: 'ready', ...r });
  } else if (m.type === 'detect') {
    const t0 = performance.now();
    const inputDiff = m.fp ? fpDiff(gridFp(m.bitmap), m.fp) : null;
    const { boxes, top } = await detect(m.bitmap);
    m.bitmap.close();
    self.postMessage({ type: 'detected', boxes, top, inputDiff, ms: performance.now() - t0 });
  } else if (m.type === 'probe') {
    const t0 = performance.now();
    const r = await probe(m.bitmap, m.x, m.y);
    m.bitmap.close();
    self.postMessage({ type: 'probed', ...r, ms: performance.now() - t0 });
  } else if (m.type === 'begin') {
    track = { box: m.box.slice(0, 4), lost: 0 };
  } else if (m.type === 'frame') {
    const bmp = m.bitmap;
    if (!track) { bmp.close(); self.postMessage({ type: 'frame', i: m.i, run: m.run, skipped: true }); return; }
    const t0 = performance.now();
    const used = track.box.slice();
    const r = await runPose(bmp, track.box);
    const [bw, bh] = sizeOf(bmp);
    const nb = nextBox(r.kp, r.sc, bw, bh, 0.25);
    let lost = false;
    if (nb) track.box = nb; else { lost = true; track.lost++; }
    bmp.close();
    self.postMessage({ type: 'frame', i: m.i, run: m.run, kp: r.kp, sc: r.sc, lost, box: used, ms: performance.now() - t0 }, [r.kp.buffer, r.sc.buffer]);
  }
}

// 선수 찾기(YOLOX tiny)와 몸의 점 찾기(RTMPose-m, Halpe26 26점)를 화면과 따로 돌리는 일꾼.
// 입력 만들기와 출력 풀기는 rtmlib(Apache-2.0)의 RTMPose·YOLOX 처리를 그대로 옮겼다.
// 영상 그림은 이 일꾼 안에서만 쓰고 밖으로 보내지 않는다.

import './netguard.js';
import { checkData, sample, maxDiff, TOL } from './gpucheck.js';
import { cellFp, fpDiff } from './fp.js';

const BASE = new URL('../', import.meta.url);
const IN_W = 192, IN_H = 256;                       // RTMPose 입력
const MEAN = [123.675, 116.28, 103.53], STD = [58.395, 57.12, 57.375]; // rtmlib는 BGR 순서 그대로 여기에 맞춘다
const DET = 416;                                    // YOLOX tiny 입력
const GOOD = 0.3;                                   // 이 점수 넘는 점만 따라가기에 쓴다

let ort = null, pose = null, det = null, epName = '', track = null, gpuCheck = null;
let port3d = null;                                  // 입체 일꾼으로 가는 길(worker3d.js). 장면 그림과 선수 위치를 넘긴다.
const canvas = new OffscreenCanvas(16, 16);
const cctx = canvas.getContext('2d', { willReadFrequently: true });

// 받은 장면의 한 구역을 작업용 캔버스 왼쪽 위에 잘라 그린다. 이 일꾼에서 장면을 잘라 쓰는 곳은 모두 여기를 거친다.
// simCrop·badCrop은 시험용: 「영상에서 뜬 그림을 잘라 그리면 엉뚱한 자리가 나오는 기기」를 흉내 내, 방식을 바꾸는 길이 도는지 본다.
// jsCrop: 색 숫자로 받은 장면조차 캔버스로 잘라 그리면 틀리는 기기에서는, 캔버스를 거치지 않고 숫자에서 바로 잘라 온다(아래 resample).
let simCrop = 0, badCrop = false, jsCrop = false;
const crop = (src, sx, sy, sw, sh, dw, dh) => {
  if (jsCrop && src._px) return cctx.putImageData(resample(src, sx, sy, sw, sh, dw, dh), 0, 0);
  cctx.drawImage(src, badCrop || simCrop >= 4 ? sx + sw * 0.5 : sx, sy, sw, sh, 0, 0, dw, dh);
};
// 색 숫자에서 한 구역을 바로 떠서 원하는 크기로 만든다(이웃한 네 점을 거리만큼 섞는다. 크기가 같으면 그대로 복사가 된다)
function resample(src, sx, sy, sw, sh, dw, dh) {
  const p = src._px, W = src.width, H = src.height, out = new ImageData(dw, dh), o = out.data, kx = sw / dw, ky = sh / dh;
  for (let y = 0; y < dh; y++) {
    let v = sy + (y + 0.5) * ky - 0.5; v = v < 0 ? 0 : v > H - 1 ? H - 1 : v;
    const y0 = v | 0, y1 = Math.min(H - 1, y0 + 1), fy = v - y0;
    for (let x = 0; x < dw; x++) {
      let u = sx + (x + 0.5) * kx - 0.5; u = u < 0 ? 0 : u > W - 1 ? W - 1 : u;
      const x0 = u | 0, x1 = Math.min(W - 1, x0 + 1), fx = u - x0;
      const a = (y0 * W + x0) * 4, b = (y0 * W + x1) * 4, c = (y1 * W + x0) * 4, d = (y1 * W + x1) * 4, i = (y * dw + x) * 4;
      for (let k = 0; k < 3; k++) o[i + k] = (p[a + k] * (1 - fx) + p[b + k] * fx) * (1 - fy) + (p[c + k] * (1 - fx) + p[d + k] * fx) * fy;   // 반올림은 배열이 알아서 한다
      o[i + 3] = 255;
    }
  }
  return out;
}

// 색 숫자로 받은 장면은 이 일꾼의 캔버스에 올려놓고 쓴다. 첫 장면은 따로 간직해 두고 직접 짚을 때 다시 쓴다.
let pxCv = null, firstCv = null;
const put = (cv, m) => { cv._px = new Uint8ClampedArray(m.px); cv.getContext('2d', { willReadFrequently: true }).putImageData(new ImageData(cv._px, m.w, m.h), 0, 0); return cv; };
function srcOf(m) {
  if (!m.px) return m.bitmap;
  if (!pxCv || pxCv.width !== m.w || pxCv.height !== m.h) pxCv = new OffscreenCanvas(m.w, m.h);
  return put(pxCv, m);
}
const done = (s) => { if (s && s.close) s.close(); };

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
  crop(bmp, rx0, ry0, rw, rh, rw, rh);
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
// 잘라 보기 지문: 그림의 한 구역을 크기 그대로 잘라 그린 뒤 칸마다 평균 밝기를 낸다. 화면 쪽이 색 숫자에서 바로 낸 값과 같아야 한다.
function regionFp(bmp, sx, sy, side) {
  canvas.width = side; canvas.height = side;
  cctx.clearRect(0, 0, side, side);
  crop(bmp, sx, sy, side, side, side, side);
  return cellFp(cctx.getImageData(0, 0, side, side).data, side, 0, 0, side);
}

// 그림의 한 구역(sx, sy에서 가로 sw, 세로 sh)을 사람 찾기 크기로 줄이거나 키워 넣고, 찾은 상자를 전체 그림 좌표로 돌려준다
async function detectRegion(bmp, sx, sy, sw, sh) {
  const ratio = Math.min(DET / sh, DET / sw);
  const rw = Math.floor(sw * ratio), rh = Math.floor(sh * ratio);
  canvas.width = DET; canvas.height = DET;
  cctx.fillStyle = 'rgb(114,114,114)'; cctx.fillRect(0, 0, DET, DET);
  cctx.imageSmoothingQuality = 'low';
  crop(bmp, sx, sy, sw, sh, rw, rh);
  const px = cctx.getImageData(0, 0, DET, DET).data, plane = DET * DET, out = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) { out[i] = px[i * 4 + 2]; out[plane + i] = px[i * 4 + 1]; out[2 * plane + i] = px[i * 4]; } // BGR, 0~255 그대로
  const res = await det.run({ input: new ort.Tensor('float32', out, [1, 3, DET, DET]) });
  const d = res.dets.data, n = res.dets.dims[1], boxes = [], top = [];
  for (let i = 0; i < n; i++) {
    const s = d[i * 5 + 4];
    top.push(s);
    if (s > 0.3) boxes.push([sx + d[i * 5] / ratio, sy + d[i * 5 + 1] / ratio, sx + d[i * 5 + 2] / ratio, sy + d[i * 5 + 3] / ratio, s]);
  }
  return { boxes, top };
}
const iou = (a, b) => {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const i = w * h; return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i);
};

// 전체 그림에서 한 번 찾고, 멀리서 찍혀 작은 선수를 위해 그림을 겹치는 구역으로 나눠 크게 본 뒤 구역마다 한 번씩 더 찾는다.
// 1차: 짧은 변 크기의 구역 셋(긴 쪽으로). 그래도 아무도 없으면 2차: 그 절반 크기 구역을 반씩 겹쳐 전체를 훑는다(느리지만 첫 장면 한 번뿐).
// 구역 안쪽 가장자리에서 잘린 상자는 버리고(겹치는 옆 구역에 온전히 들어 있다), 같은 사람을 두 번 잡은 것은 점수 높은 쪽만 남긴다.
async function detect(bmp) {
  const [W, H] = sizeOf(bmp);
  const full = await detectRegion(bmp, 0, 0, W, H);
  const all = full.boxes.slice(), top = full.top.slice();
  let tiles = 0;
  const steps = (len, side) => { const n = Math.max(1, Math.ceil((len - side) / (side / 2)) + 1), o = []; for (let i = 0; i < n; i++) o.push(n === 1 ? 0 : Math.round((len - side) * i / (n - 1))); return o; };
  const pass = async (side) => {
    const EDGE = side * 0.02;
    for (const sy of steps(H, side)) for (const sx of steps(W, side)) {
      const r = await detectRegion(bmp, sx, sy, side, side); tiles++;
      top.push(...r.top);
      for (const b of r.boxes) {
        const cut = (b[0] < sx + EDGE && sx > 0) || (b[2] > sx + side - EDGE && sx + side < W) || (b[1] < sy + EDGE && sy > 0) || (b[3] > sy + side - EDGE && sy + side < H);
        if (!cut) all.push(b);
      }
    }
  };
  const S = Math.min(W, H), L = Math.max(W, H);
  if (L / S >= 1.25) await pass(S);
  if (!all.length && S >= 640) await pass(Math.round(S / 2));
  all.sort((a, b) => b[4] - a[4]);
  const boxes = [];
  for (const b of all) if (!boxes.some((k) => iou(k, b) > 0.5)) boxes.push(b);
  top.sort((a, b) => b - a);
  return { boxes, top: top.slice(0, 5).map((v) => +v.toFixed(2)), fullTop: +Math.max(0, ...full.top).toFixed(2), tiles };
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

// 화면이 쓰는 확대 창의 원료: 점수 0.3 넘는 점이 6개 이상이면 그 점들을 감싼 상자의 중심과 긴 변의 1.7배. 아니면 null.
function rawWindow(kp, sc) {
  let c = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let j = 0; j < sc.length; j++) if (sc[j] > GOOD) { c++; x0 = Math.min(x0, kp[j * 2]); x1 = Math.max(x1, kp[j * 2]); y0 = Math.min(y0, kp[j * 2 + 1]); y1 = Math.max(y1, kp[j * 2 + 1]); }
  return c >= 6 ? [(x0 + x1) / 2, (y0 + y1) / 2, Math.max(x1 - x0, y1 - y0) * 1.7] : null;
}

// ── 따라가기 ──
let queue = Promise.resolve();
self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'port3d') { port3d = m.port; return; }
  if (m.type === 'drop3d') { if (track) track.with3d = false; return; }
  if (m.type === 'abort') { if (track && track.with3d) port3d.postMessage({ type: 'abort' }); track = null; return; }       // 쌓인 일을 비우지 않고 건너뛰게 한다
  queue = queue.then(() => handle(m)).catch((err) => self.postMessage({ type: 'error', where: m.type, message: String(err && err.message || err) }));
};

async function handle(m) {
  badCrop = !!m.bitmap && (m.mode || 0) < simCrop;
  if (m.type === 'init') {
    simCrop = +m.simCrop || 0;
    const r = await init(m.ep);
    self.postMessage({ type: 'ready', ...r });
  } else if (m.type === 'detect') {
    const t0 = performance.now();
    const src = m.px ? (firstCv = put(new OffscreenCanvas(m.w, m.h), m)) : m.bitmap;
    const inputDiff = m.fp ? fpDiff(gridFp(src), m.fp) : null;
    // 받은 색 숫자에서 바로 낸 지문(기준)과 캔버스로 잘라 그려 낸 지문을 견준다. 다르면 이 기기에서는 캔버스로 자르지 않는다.
    let cropDiff = null;
    if (m.regions && src._px) {
      const far = () => Math.max(...m.regions.map((r) => fpDiff(regionFp(src, r[0], r[1], r[2]), cellFp(src._px, src.width, r[0], r[1], r[2]))));
      jsCrop = false; cropDiff = far();
      if (cropDiff > 5) { jsCrop = true; cropDiff = [cropDiff, far()]; }
    }
    const { boxes, top, fullTop, tiles } = await detect(src);
    // 찾은 상자마다(점수 높은 순으로 8개까지) 자세를 한 번 재 본다. 가방·기구나 몸이 잘린 구경꾼은 자세 점수가 낮다.
    // 상자 끝에 [자세 평균 점수, 믿을 만한 점 개수]를 붙여 보내고, 누구를 고를지는 화면이 정한다.
    for (const bx of boxes.slice(0, 8)) {
      const r = await runPose(src, bx.slice(0, 4));
      bx.push(+body17(r.sc).toFixed(3), r.sc.reduce((a, v) => a + (v > GOOD ? 1 : 0), 0));
    }
    if (src !== firstCv) done(src);
    self.postMessage({ type: 'detected', boxes, top, fullTop, tiles, inputDiff, cropDiff, jsCrop, ms: performance.now() - t0 });
  } else if (m.type === 'croptest') {
    // 분석 때 쓸 방식으로 뜬 장면을 받아, 전체로 본 지문과 잘라 본 지문을 돌려준다. 맞는지는 화면이 견준다.
    const src = srcOf(m);
    const inputDiff = m.fp ? fpDiff(gridFp(src), m.fp) : null;
    const fps = m.regions.map((r) => regionFp(src, r[0], r[1], r[2]));
    done(src);
    self.postMessage({ type: 'croptested', fps, inputDiff });
  } else if (m.type === 'probe') {
    const t0 = performance.now();
    const src = m.bitmap || firstCv;            // 그림을 따로 안 보내면 간직해 둔 첫 장면에서 찾는다
    if (!src) throw new Error('첫 장면이 없음');
    const r = await probe(src, m.x, m.y);
    if (src !== firstCv) done(src);
    self.postMessage({ type: 'probed', ...r, ms: performance.now() - t0 });
  } else if (m.type === 'begin') {
    track = { box: m.box.slice(0, 4), lost: 0, with3d: !!(m.with3d && port3d) };
    if (track.with3d) port3d.postMessage({ type: 'begin', run: m.run, n: m.n, box: track.box });
  } else if (m.type === 'frame') {
    if (!track) { done(m.bitmap); self.postMessage({ type: 'frame', i: m.i, run: m.run, skipped: true }); return; }
    const bmp = srcOf(m);
    const t0 = performance.now();
    const tr = track;                           // 계산하는 사이 「그만두기」가 와도 이 장면은 끝까지 마무리한다
    const used = tr.box.slice();
    const r = await runPose(bmp, tr.box);
    const [bw, bh] = sizeOf(bmp);
    const nb = nextBox(r.kp, r.sc, bw, bh, 0.25);
    let lost = false;
    if (nb) tr.box = nb; else { lost = true; tr.lost++; }
    if (tr.with3d) { const b3 = bmp.close ? bmp : await createImageBitmap(bmp); port3d.postMessage({ type: 'frame', i: m.i, run: m.run, raw: rawWindow(r.kp, r.sc), bmp: b3 }, [b3]); }   // 그림은 입체 일꾼이 닫는다
    else done(bmp);
    self.postMessage({ type: 'frame', i: m.i, run: m.run, kp: r.kp, sc: r.sc, lost, box: used, ms: performance.now() - t0 }, [r.kp.buffer, r.sc.buffer]);
  }
}

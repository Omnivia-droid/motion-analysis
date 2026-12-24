// 영상 파일 열기 · 초당 장면 수 알아내기 · 장면을 한 장씩 정확히 찾아가기
// 장면 그림은 쌓아 두지 않는다. 필요할 때 그 시각으로 옮겨 가서 그린다.

const COMMON_FPS = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60, 90, 100, 120000 / 1001, 120, 200, 240000 / 1001, 240];

const once = (el, ev) => new Promise((res) => el.addEventListener(ev, res, { once: true }));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function openVideo(file) {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  // 화면 밖에 둔다(사파리는 화면에 붙어 있는 영상 요소여야 장면 알림이 온다)
  v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  v.setAttribute('aria-hidden', 'true');
  let url = URL.createObjectURL(file);
  document.body.appendChild(v);
  const t0 = performance.now();
  let how = '바로 열림';
  const ready = once(v, 'loadeddata');
  const meta = once(v, 'loadedmetadata');
  v.src = url;
  // 아이폰은 재생을 시작하기 전에는 영상 그림을 미리 읽지 않아 「다 읽었다」는 알림(loadeddata)이 안 올 때가 있다.
  // 그래서 길이·크기만 읽힌 뒤(loadedmetadata) 1.5초 안에 그림이 안 오면 소리 없이 잠깐 틀어 첫 그림을 읽게 한다.
  const nudge = (async () => {
    await meta;
    await Promise.race([ready, sleep(1500)]);
    if (v.readyState >= 2) return true;
    how = '잠깐 틀어서 열림';
    try { await v.play(); } catch (e) { how = '잠깐 틀기 막힘(' + e.name + ')'; }
    await Promise.race([ready, sleep(4000)]);
    v.pause();
    if (v.readyState >= 2) return true;
    how += ' · 그림 안 옴';
    return new Promise(() => {});
  })();
  // 먼저 끝난 쪽만 쓴다. 예전에는 20초 제한이 영상이 잘 열린 뒤에도 그대로 돌아, 20초가 지나면 영상 요소를 떼고
  // 주소를 지워 버렸다(웹킷에서 「연 지 20초쯤 지나면 파일을 더 읽지 못한다」던 것의 원인, 12-24 찾음).
  const why = await Promise.race([
    ready.then(() => null),
    nudge.then(() => null),
    once(v, 'error').then(() => '열 수 없는 영상(오류 ' + (v.error ? v.error.code : '?') + ')'),
    sleep(20000).then(() => '영상을 여는 데 너무 오래 걸림(준비 ' + v.readyState + ' · ' + how + ')'),
  ]);
  const fail = (msg) => { v.remove(); URL.revokeObjectURL(url); throw new Error(msg); };
  if (why) fail(why);
  const openInfo = { how, ms: Math.round(performance.now() - t0) };
  if (!v.videoWidth || !v.videoHeight || !isFinite(v.duration) || v.duration <= 0) fail('영상 크기를 알 수 없음');
  // 영상을 새 주소로 다시 연다. 웹킷 시험 엔진에서는 영상을 연 지 20초쯤 지나면 파일을 더 읽지 못해
  // 장면 알림이 끊기고 그림이 예전 장면에 머물렀다(12-23 시험). 같은 파일로 주소를 새로 만들면 되살아난다.
  async function reopen() {
    const old = url;
    url = URL.createObjectURL(file);
    const loaded = once(v, 'loadeddata');
    v.src = url;
    await Promise.race([loaded, sleep(5000)]);
    URL.revokeObjectURL(old);
  }
  return { video: v, file, reopen, openInfo, get url() { return url; }, dispose() { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); URL.revokeObjectURL(url); } };
}

// 한 시각으로 옮겨 가고, 다 옮겼다는 알림(seeked)을 기다린다. 제때 안 오면 false.
function go(v, t, ms = 2500) {
  return new Promise((resolve) => {
    let done = false;
    const end = (ok) => { if (done) return; done = true; v.removeEventListener('seeked', onSeeked); clearTimeout(timer); resolve(ok); };
    const onSeeked = () => end(true);
    const timer = setTimeout(() => end(false), ms);
    v.addEventListener('seeked', onSeeked);
    v.currentTime = t;
  });
}

// 사파리(웹킷)는 재생한 직후 먼 장면으로 가라고 하면 「옮기는 중」에서 멈춰 버릴 때가 있다(12-23 시험에서 확인).
// 영상을 다시 불러오면 풀린다. 파일은 기기 안에 있어 금방 끝난다.
async function revive(v) {
  const loaded = once(v, 'loadeddata');
  v.load();
  await Promise.race([loaded, sleep(5000)]);
}

function snapFps(x) {
  let best = x, err = 0.01;
  for (const c of COMMON_FPS) { const e = Math.abs(x - c) / c; if (e < err) { err = e; best = c; } }
  return best;
}

// 장면이 화면에 올라올 때마다 오는 알림(requestVideoFrameCallback)으로 장면 시각을 읽어 초당 장면 수를 알아낸다.
async function watchFrames(v, rate, want) {
  const seen = [];
  v.currentTime = 0;
  v.playbackRate = rate;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const cb = (now, meta) => {
      seen.push([meta.mediaTime, meta.presentedFrames]);
      if (seen.length >= want || meta.mediaTime > v.duration - 0.05) return finish();
      v.requestVideoFrameCallback(cb);
    };
    v.requestVideoFrameCallback(cb);
    v.play().catch((e) => { seen.playErr = e.name; finish(); });
    setTimeout(finish, 4000);
  });
  v.pause();
  v.playbackRate = 1;
  // 재생을 멈춘 직후 가까운 첫 장면으로 먼저 간다(웹킷 멈춤을 피한다). 그래도 멈추면 다시 불러온다.
  if (!(await go(v, 0, 1500))) await revive(v);
  return seen;
}

function rateOf(seen) {
  if (seen.length < 3) return null;
  // 방법 1: 장면이 하나도 안 빠지고 이어진 쌍의 시각 차이의 가운데값
  const diffs = [];
  for (let i = 1; i < seen.length; i++) if (seen[i][1] - seen[i - 1][1] === 1 && seen[i][0] > seen[i - 1][0]) diffs.push(seen[i][0] - seen[i - 1][0]);
  let est;
  if (diffs.length >= 3) { diffs.sort((a, b) => a - b); est = 1 / diffs[diffs.length >> 1]; }
  else { // 방법 2: 올라온 장면 수 ÷ 지난 시간
    const a = seen[0], b = seen[seen.length - 1];
    est = (b[1] - a[1]) / (b[0] - a[0]);
  }
  return isFinite(est) && est > 0 ? est : null;
}

const phaseOf = (first, fps) => { const ph = first - Math.floor(first * fps + 0.01) / fps; return ph < 0.02 / fps ? 0 : ph; };

// 한 시각으로 옮겨 가서 그때 올라온 장면의 시각을 읽는다. 같은 장면이라 새로 안 올라오면 null, 옮기지 못하면 undefined.
async function seekTime(v, t) {
  let handle = null;
  const p = new Promise((res) => { handle = v.requestVideoFrameCallback((now, meta) => res(meta.mediaTime)); });
  const ok = await go(v, t, 1500);
  const mt = ok ? await Promise.race([p, sleep(250).then(() => null)]) : null;
  if (mt == null && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(handle);
  return ok ? mt : undefined;
}

// 틀어 보며 잰 값은 실제보다 성길 수 있다. 슬로 모션처럼 1초에 장면이 많은 영상은 화면이 다 못 보여 주고 건너뛴다
// (12-24 시험: 크롬은 1초 240장을 120장으로, 웹킷 시험 엔진은 120장·240장을 60장으로 읽어 장면 절반 이상이 빠졌다).
// 그래서 한 장면 안의 앞쪽(1/4 지점)과 뒤쪽(3/4 지점)으로 옮겨 가 본다. 서로 다른 장면이 나오면 장면이 두 배로 촘촘한 것이다.
async function twiceAsFine(v, fps, phase) {
  const k0 = Math.max(1, Math.min(8, Math.floor((v.duration - phase) * fps) - 6));
  let finer = 0;
  for (let k = k0; k < k0 + 4; k++) {
    const a = await seekTime(v, phase + (k + 0.25) / fps);
    if (a == null) return false; // 장면 알림이 안 오거나 옮기지 못함: 가릴 수 없으니 잰 값을 그대로 쓴다
    const b = await seekTime(v, phase + (k + 0.75) / fps);
    if (b === undefined) return false;
    if (b != null && b - a > 0.25 / fps) finer++;
  }
  return finer >= 3;
}

export async function probeTiming(v) {
  if (!('requestVideoFrameCallback' in v)) throw new Error('이 브라우저는 장면 시각을 알려 주지 않음');
  const seen = await watchFrames(v, 0.5, 20);
  if (seen.length < 3) throw new Error('장면 시각을 읽지 못함(장면 알림 ' + seen.length + '개 · 재생 ' + (seen.playErr ? '막힘 ' + seen.playErr : '됨') + ')');
  const est = rateOf(seen);
  if (est == null) throw new Error('초당 장면 수를 계산하지 못함');
  let fps = snapFps(est);
  const first = seen[0][0];
  let doubled = 0;
  try {
    while (doubled < 3 && fps * 2 <= 242 && (v.duration - phaseOf(first, fps)) * fps >= 8 && await twiceAsFine(v, fps, phaseOf(first, fps))) { fps = snapFps(fps * 2); doubled++; }
  } catch (e) { /* 가리다 실패하면 잰 값을 쓴다 */ }
  if (!(await go(v, 0, 1500))) await revive(v);
  const phase = phaseOf(first, fps);
  v.playbackRate = 1;
  const n = Math.round((v.duration - phase) * fps);
  return { fps, phase, n, estimated: est, firstMediaTime: first, samples: seen.length, doubled };
}

export function makeSeeker(v, timing, reopen) {
  const bringBack = reopen || (() => revive(v));
  const { fps, phase } = timing;
  const timeOf = (i) => phase + (i + 0.5) / fps;
  let verify = true; // 장면이 올라올 때 알려 주는 시각으로 맞는 장면인지 확인한다(안 오면 끈다)
  const stats = { checked: 0, wrong: 0, unchecked: 0, worst: 0, revived: 0, mt: [] };

  async function seek(i) {
    const t = timeOf(i);
    for (let attempt = 0; ; attempt++) {
      let mt = null, handle = null, mtPromise = null;
      if (verify) mtPromise = new Promise((res) => { handle = v.requestVideoFrameCallback((now, meta) => res(meta.mediaTime)); });
      let ok = true;
      const moved = Math.abs(v.currentTime - t) > 1e-6 || v.seeking;
      if (moved) ok = await go(v, t);
      if (!ok) { // 옮기다 멈췄다: 한 번은 영상을 다시 불러와서 다시 해 본다
        if (handle != null && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(handle);
        if (attempt >= 1) throw new Error('장면을 찾지 못함');
        stats.revived++;
        await bringBack();
        continue;
      }
      if (verify) {
        mt = await Promise.race([mtPromise, sleep(400).then(() => null)]);
        if (mt == null) {
          if (handle != null && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(handle);
          // 전에는 오던 장면 알림이 끊겼다 → 영상을 다시 열고 한 번 더 해 본다
          if (moved && stats.checked > 0 && attempt === 0) { stats.revived++; await bringBack(); continue; }
          stats.unchecked++; if (stats.unchecked >= 3 && stats.checked === 0) verify = false;
        } else {
          stats.checked++; stats.mt[i] = mt;
          const off = Math.abs(mt - (phase + i / fps)) * fps; // 어긋남(장면 수 단위)
          if (off > 0.5) stats.wrong++;
          if (off > stats.worst) stats.worst = off;
        }
      }
      return mt;
    }
  }
  return { timeOf, seek, stats };
}

// 영상 끝에 장면이 모자라면(소리가 더 길게 들어 있는 경우 등) 끝 장면 수를 줄인다.
export async function fitEnd(seeker, timing) {
  let n = timing.n;
  for (let k = 0; k < 6 && n > 1; k++) {
    const mt = await seeker.seek(n - 1);
    if (mt == null) break;
    if (Math.abs(mt - (timing.phase + (n - 1) / timing.fps)) * timing.fps > 0.5) n--; else break;
  }
  return n;
}

// VideoFrame을 믿어도 되는지 한 번 시험한다.
// 사파리(웹킷)는 VideoFrame의 일부만 잘라 그리면 엉뚱한 그림이 나온다(12-23 시험: 같은 자리 밝기 차이 평균 49).
// 그러면 선수 둘레를 잘라 보는 자세 모델이 선수를 못 찾는다. 영상에서 바로 자른 그림과 같을 때만 VideoFrame을 쓴다.
let videoFrameOk = null;
export function frameSource() { return videoFrameOk ? 'VideoFrame' : 'ImageBitmap'; }
function testVideoFrame(v) {
  if (typeof VideoFrame !== 'function') return false;
  let vf = null;
  try {
    const W = v.videoWidth, H = v.videoHeight;
    const w = Math.max(8, Math.min(96, W >> 2)), h = Math.max(8, Math.min(96, H >> 2));
    const sx = Math.floor(W * 0.37), sy = Math.floor(H * 0.61);   // 가운데도 모서리도 아닌 자리
    const grab = (src) => {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(src, sx, sy, w, h, 0, 0, w, h);
      return x.getImageData(0, 0, w, h).data;
    };
    vf = new VideoFrame(v);
    const a = grab(v), b = grab(vf);
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    return sum / a.length < 1.5;
  } catch (e) { return false; } finally { if (vf) vf.close(); }
}

// 지금 화면에 있는 장면을 일꾼에게 넘길 그림으로 만든다. VideoFrame은 복사 없이 넘어가서 빠르다(못 믿는 브라우저는 ImageBitmap).
// 장면 그림을 뜨는 방식. 0: 기기에 맞는 가장 빠른 길(VideoFrame 또는 ImageBitmap) · 1: ImageBitmap만 · 2: 화면에 그리듯 캔버스에 한 번 그린 뒤 뜬다
// 3: 색 숫자로 읽어서 넘긴다(가장 느리지만 화면에 보이는 그림 그대로다. 일꾼에게만 쓰고, 화면에 그릴 때는 2와 같다)
let frameMode = 0, copyCanvas = null, pxCanvas = null;
export function setFrameMode(n) { frameMode = n; }
export function getFrameMode() { return frameMode; }
export async function frameBitmap(v) {
  if (frameMode === 0) {
    if (videoFrameOk === null) videoFrameOk = testVideoFrame(v);
    if (videoFrameOk) {
      try { return new VideoFrame(v); } catch (e) { /* 아래로 */ }
    }
  }
  if (frameMode <= 1) {
    try { return await createImageBitmap(v); } catch (e) { /* 아래로 */ }
  }
  if (!copyCanvas) copyCanvas = document.createElement('canvas');
  if (copyCanvas.width !== v.videoWidth || copyCanvas.height !== v.videoHeight) { copyCanvas.width = v.videoWidth; copyCanvas.height = v.videoHeight; }
  copyCanvas.getContext('2d').drawImage(v, 0, 0);
  return createImageBitmap(copyCanvas);
}

// 지금 장면을 색 숫자(RGBA)로 읽는다. 선수 고르는 화면에 첫 장면을 보여 줄 때와 같은 방법(그림 전체를 한 번에 그리기)만 쓴다.
// 세로로 돌려 보라는 정보가 든 영상을 「잘라 그릴 때」 엉뚱한 자리가 나오는 기기가 있어(12-24 갤럭시), 잘라 그리기를 타지 않는 길을 따로 둔다.
export async function framePixels(v) {
  const W = v.videoWidth, H = v.videoHeight;
  if (!pxCanvas) pxCanvas = document.createElement('canvas');
  if (pxCanvas.width !== W || pxCanvas.height !== H) { pxCanvas.width = W; pxCanvas.height = H; }
  const x = pxCanvas.getContext('2d', { willReadFrequently: true });
  let src = null;
  try {
    if (videoFrameOk === null) videoFrameOk = testVideoFrame(v);
    src = videoFrameOk ? new VideoFrame(v) : await createImageBitmap(v);
  } catch (e) { src = null; }
  x.drawImage(src || v, 0, 0, W, H);
  if (src) src.close();
  return x.getImageData(0, 0, W, H);
}
export function pixelCanvas() { return pxCanvas; }   // 방금 framePixels가 그린 그림(다음에 부르면 덮어쓴다)

// 일꾼에게 넘길 장면: 방식 0~2는 그림(ImageBitmap·VideoFrame), 방식 3은 색 숫자
export async function frameForWorker(v) {
  if (frameMode >= 3) { const im = await framePixels(v); return { msg: { px: im.data.buffer, w: im.width, h: im.height }, transfer: [im.data.buffer] }; }
  const bitmap = await frameBitmap(v);
  return { msg: { bitmap }, transfer: [bitmap] };
}

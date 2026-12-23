// 무대 그림을 사진·영상 파일로 만들어 내보낸다. 바깥 주소로는 아무것도 보내지 않는다(mp4 묶는 도구도 같은 주소의 파일).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 내보내기: 손가락으로 쓰는 기기(폰·태블릿)에서 공유가 되면 공유 창(사진첩·카톡으로 바로), 아니면 내려받기 ──
// 노트북·데스크톱은 공유 창보다 파일로 내려받는 쪽이 익숙해서 늘 내려받기로 한다.
// 사용자가 공유 창을 그냥 닫은 것(AbortError)은 오류가 아니다. 반환: 'shared' | 'downloaded' | 'dismissed'
export async function deliver(blob, name, type) {
  const file = new File([blob], name, { type });
  if (navigator.maxTouchPoints > 0 && navigator.canShare && navigator.share) {
    let can = false;
    try { can = navigator.canShare({ files: [file] }); } catch (e) { can = false; }
    if (can) {
      try { await navigator.share({ files: [file] }); return 'shared'; }
      catch (e) {
        if (e && e.name === 'AbortError') return 'dismissed';
        console.warn('공유하지 못해 내려받기로 바꿈:', e && e.message);   // 사파리가 누른 직후가 아니라며 거부한 경우 등
      }
    }
  }
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url; a.download = name; a.style.display = 'none';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return 'downloaded';
}

export function canvasPng(cv) {
  return new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('사진을 만들지 못함'))), 'image/png'));
}

// ── 영상 만들기 ──
// 어느 길로 만들 수 있는지: 'webcodecs'(H.264를 한 장씩 정확히) | 'recorder'(실시간 녹화) | null
// speed: 재생 속도 배율. 비트레이트를 실제 영상 시간에 맞춰 줘서, 느리게 만들어도 파일이 불어나지 않게 한다(브라우저마다 시간 기준이 달랐다).
export async function pickRoute(w, h, force, fps, speed) {
  if (force !== 'recorder' && typeof VideoEncoder === 'function' && typeof VideoFrame === 'function') {
    for (const codec of ['avc1.64002a', 'avc1.4d002a', 'avc1.42002a']) {   // High · Main · Baseline, 레벨 4.2
      try {
        const cfg = { codec, width: w, height: h, bitrate: Math.round(5e6 * speed), framerate: fps * speed, avc: { format: 'avc' } };
        const r = await VideoEncoder.isConfigSupported(cfg);
        if (r.supported) return { kind: 'webcodecs', cfg };
      } catch (e) { /* 다음 후보 */ }
    }
  }
  if (typeof MediaRecorder === 'function' && HTMLCanvasElement.prototype.captureStream) {
    const mime = ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      .find((m) => { try { return MediaRecorder.isTypeSupported(m); } catch (e) { return false; } });
    if (mime) return { kind: 'recorder', mime };
  }
  return null;
}

// 첫 장면부터 끝 장면까지 한 장도 빼지 않고 만든다. 장면 i의 시각 = i / fps / speed 초.
// opts: cv(무대 캔버스) n fps speed renderFrame(i)(그 장면을 cv에 그린다) aborted() onProgress(만든 장 수)
// 반환: { blob, type, ext } · 그만두면 null
export async function makeVideo(route, opts) {
  return route.kind === 'webcodecs' ? viaWebCodecs(route.cfg, opts) : viaRecorder(route.mime, opts);
}

async function viaWebCodecs(cfg, { cv, n, fps, speed, renderFrame, aborted, onProgress }) {
  const { Muxer, ArrayBufferTarget } = await import('../vendor/mp4-muxer/mp4-muxer.mjs');   // 처음 누를 때만 불러온다
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({ target, video: { codec: 'avc', width: cv.width, height: cv.height }, fastStart: 'in-memory' });
  let err = null;
  const enc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => { err = e; } });
  enc.configure(cfg);
  const us = 1e6 / (fps * speed);
  try {
    for (let i = 0; i < n; i++) {
      if (aborted()) return null;
      if (err) throw err;
      await renderFrame(i);
      if (aborted()) return null;
      const t = Math.round(i * us);
      const vf = new VideoFrame(cv, { timestamp: t, duration: Math.round((i + 1) * us) - t });
      enc.encode(vf, { keyFrame: i % 15 === 0 });
      vf.close();
      while (enc.encodeQueueSize > 6 && !err) await Promise.race([new Promise((r) => enc.addEventListener('dequeue', r, { once: true })), sleep(50)]);
      onProgress(i + 1);
    }
    await enc.flush();
    if (err) throw err;
    muxer.finalize();
    return { blob: new Blob([target.buffer], { type: 'video/mp4' }), type: 'video/mp4', ext: 'mp4' };
  } finally { try { enc.close(); } catch (e) { /* 이미 닫힘 */ } }
}

// 실시간으로 녹화하는 길. 장면을 보여 주는 시간만큼 기다리며 찍어서 느리고, 그리는 일이 더 걸리면 그 장면이 길어진다.
async function viaRecorder(mime, { cv, n, fps, speed, renderFrame, aborted, onProgress }) {
  const stream = cv.captureStream(0);
  const track = stream.getVideoTracks()[0];
  const manual = !!(track && track.requestFrame);
  const live = manual ? stream : cv.captureStream(Math.min(60, Math.max(5, Math.round(fps * speed))));
  const chunks = [];
  const rec = new MediaRecorder(live, { mimeType: mime, videoBitsPerSecond: 5e6 });
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  const stopped = new Promise((r) => { rec.onstop = r; });
  const dt = 1000 / (fps * speed);
  let start = 0;
  rec.start(250);
  try {
    for (let i = 0; i < n; i++) {
      if (aborted()) return null;
      await renderFrame(i);
      if (aborted()) return null;
      if (!start) start = performance.now();
      if (manual) track.requestFrame();
      onProgress(i + 1);
      const wait = start + (i + 1) * dt - performance.now();   // 이 장면을 보여 줄 시간
      if (wait > 0) await sleep(wait);
    }
  } finally { if (rec.state !== 'inactive') rec.stop(); }
  await stopped;
  const type = mime.split(';')[0];
  return { blob: new Blob(chunks, { type }), type, ext: type === 'video/mp4' ? 'mp4' : 'webm' };
}

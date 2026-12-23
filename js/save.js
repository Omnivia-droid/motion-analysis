// 분석 결과를 이 기기(브라우저)에 기억하는 곳. 영상은 저장하지 않고 분석한 숫자만 남긴다.
// 못 쓰는 환경(사생활 보호 창·용량 초과 등)에서는 조용히 건너뛰고 앱은 그대로 돈다.
const DB = 'lfc-results', STORE = 'r', FORMAT = 1, KEEP = 20;   // FORMAT: 저장 형식 숫자. 바뀌면 옛 기록은 무시한다

let dbp = null;
function openDb() {
  if (!dbp) dbp = new Promise((res, rej) => {
    if (!self.indexedDB) return rej(new Error('기억할 곳 없음'));
    const q = indexedDB.open(DB, 1);
    q.onupgradeneeded = () => { const s = q.result.createObjectStore(STORE, { keyPath: 'key' }); s.createIndex('used', 'used'); };
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
    q.onblocked = () => rej(new Error('기억할 곳이 막힘'));
  });
  return dbp;
}
const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
const done = (tx) => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('저장 중단')); });
async function store(mode) { const db = await openDb(); const tx = db.transaction(STORE, mode); return [tx.objectStore(STORE), tx]; }

// 같은 영상인지 가리는 이름표: 파일 크기 + 앞 1MB·뒤 1MB의 SHA-256. 파일 이름은 보지 않는다.
// https가 아닌 주소(와이파이 주소)에서는 crypto.subtle이 없어 null — 그때는 기억하기를 건너뛴다.
export async function fileKey(file) {
  try {
    if (!(self.crypto && crypto.subtle)) return null;
    const MB = 1024 * 1024;
    const head = await file.slice(0, MB).arrayBuffer();
    const tail = await file.slice(Math.max(0, file.size - MB), file.size).arrayBuffer();
    const all = new Uint8Array(head.byteLength + tail.byteLength);
    all.set(new Uint8Array(head), 0); all.set(new Uint8Array(tail), head.byteLength);
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', all));
    return file.size + '-' + Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch (e) { console.warn('영상 이름표 만들기 실패:', e.message); return null; }
}

// 저장된 결과를 꺼낸다. 형식이 다르거나 장면 수·영상 크기가 다르면 못 쓰는 것으로 보고 null.
export async function loadResult(key, { n, vw, vh }) {
  if (!key) return null;
  try {
    const [s, tx] = await store('readwrite');
    const rec = await wrap(s.get(key));
    if (!rec || rec.fmt !== FORMAT || rec.n !== n || rec.vw !== vw || rec.vh !== vh
        || rec.kp.length !== n * 52 || rec.sc.length !== n * 26 || rec.lostFlags.length !== n) { await done(tx); return null; }
    rec.used = Date.now(); s.put(rec);   // 오래된 것부터 지울 때 최근에 쓴 것을 남기려고
    await done(tx);
    return rec;
  } catch (e) { console.warn('기억한 결과 읽기 실패:', e.message); return null; }
}

// 분석이 끝난 결과를 남긴다. 최근 20개만 두고 오래된 것부터 지운다. 반환: 저장한 바이트 수(실패하면 0).
export async function saveResult(key, d) {
  if (!key) return 0;
  try {
    const rec = { key, fmt: FORMAT, n: d.n, vw: d.vw, vh: d.vh, fps: d.fps, dur: d.dur, timing: d.timing, box: d.box, lost: d.lost,
      kp: d.kp, sc: d.sc, lostFlags: d.lostFlags, saved: Date.now(), used: Date.now() };
    const [s, tx] = await store('readwrite');
    s.put(rec);
    const total = await wrap(s.count());
    if (total > KEEP) {   // 오래된 것부터 넘치는 만큼 지운다
      let extra = total - KEEP;
      await new Promise((res, rej) => {
        const c = s.index('used').openKeyCursor();
        c.onsuccess = () => { const cur = c.result; if (!cur || extra <= 0) return res(); s.delete(cur.primaryKey); extra--; cur.continue(); };
        c.onerror = () => rej(c.error);
      });
    }
    await done(tx);
    return rec.kp.byteLength + rec.sc.byteLength + rec.lostFlags.byteLength;
  } catch (e) { console.warn('분석 결과 기억하기 실패:', e.message); return 0; }
}

export async function countResults() {
  try { const [s, tx] = await store('readonly'); const c = await wrap(s.count()); await done(tx); return c; }
  catch (e) { return 0; }
}

export async function clearResults() {
  try { const [s, tx] = await store('readwrite'); s.clear(); await done(tx); return true; }
  catch (e) { console.warn('기억한 결과 지우기 실패:', e.message); return false; }
}

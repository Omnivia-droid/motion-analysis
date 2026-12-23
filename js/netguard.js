// 이 화면은 같은 주소의 파일 말고는 어디에도 요청하지 않는다 — 그 약속을 코드로 막아 둔다.
// 함께 쓰는 미디어파이프(tasks-vision 1.5.0)가 1분마다 사용 통계를 구글 서버(odml.pa.googleapis.com)로 보내게 돼 있어서 넣었다.
// 화면과 일꾼 둘 다 맨 처음에 이 파일을 불러온다.
const here = self.location.origin;
const ok = (u) => {
  try { const x = new URL(String(u), self.location.href); return x.origin === here || x.protocol === 'blob:' || x.protocol === 'data:'; }
  catch (e) { return false; }
};
const where = (u) => { try { return new URL(String(u), self.location.href).host; } catch (e) { return '?'; } };
if (self.fetch) {
  const f = self.fetch.bind(self);
  self.fetch = (input, init) => {
    const u = typeof input === 'string' ? input : (input && input.url) || input;
    if (!ok(u)) { console.warn('바깥 요청 막음:', where(u)); return Promise.reject(new TypeError('바깥 요청 막음')); }
    return f(input, init);
  };
}
if (self.XMLHttpRequest) {
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, u, ...rest) {
    if (!ok(u)) { console.warn('바깥 요청 막음:', where(u)); throw new TypeError('바깥 요청 막음'); }
    return open.call(this, method, u, ...rest);
  };
}
if (self.navigator && typeof navigator.sendBeacon === 'function') {
  const send = navigator.sendBeacon.bind(navigator);
  navigator.sendBeacon = (u, d) => (ok(u) ? send(u, d) : false);
}
if (self.WebSocket) self.WebSocket = class { constructor() { throw new TypeError('바깥 요청 막음'); } };
export const guarded = true;

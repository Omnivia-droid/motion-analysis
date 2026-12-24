// 두 그림이 같은지 견주는 지문. 화면 쪽과 분석 일꾼이 같은 계산을 쓴다. 그림은 밖으로 나가지 않고 숫자 몇 개만 오간다.

// 그림의 한 네모 구역(x0, y0에서 한 변 side)을 가로세로 n칸으로 나눠 칸마다 평균 밝기를 낸다. px는 RGBA 색 숫자, stride는 그 그림의 가로 길이.
export function cellFp(px, stride, x0, y0, side, n = 6) {
  const c = Math.floor(side / n), out = [];
  for (let r = 0; r < n; r++) for (let q = 0; q < n; q++) {
    let s = 0, k = 0;
    for (let y = 0; y < c; y += 2) {
      let i = ((y0 + r * c + y) * stride + x0 + q * c) * 4;
      for (let x = 0; x < c; x += 2, i += 8, k++) s += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    }
    out.push(s / k);
  }
  return out;
}

export const fpDiff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;

// 잘라 보기 시험에 쓸 구역 넷: 오른쪽 위 모서리, 왼쪽 아래 모서리, 한가운데, 가운데에서 비낀 자리. 한 변은 짧은 변의 절반.
export function cropRegions(W, H) {
  const side = Math.max(12, Math.floor(Math.min(W, H) / 2));
  return [[W - side, 0], [0, H - side], [(W - side) >> 1, (H - side) >> 1], [Math.floor((W - side) * 0.37), Math.floor((H - side) * 0.61)]].map(([x, y]) => [x, y, side]);
}

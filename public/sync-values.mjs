export const maxDelayMs = 20000;

export function delaysForFrames(measurements, fps) {
  if (!Number.isFinite(fps) || fps < 1 || fps > 240) throw new Error('録画のFPSを入力してください');
  if (measurements.length < 2) throw new Error('2つ以上の入力のフレーム番号を入れてください');
  const times = measurements.map(({ frame, currentMs }) => {
    if (!Number.isSafeInteger(frame) || frame < 0) throw new Error('フレーム番号は0以上の整数で入力してください');
    return frame * 1000 / fps - currentMs;
  });
  const last = Math.max(...times);
  const delays = times.map((time) => Math.round(last - time));
  if (delays.some((delay) => delay > maxDelayMs)) {
    throw new Error('必要な補正がOBSの上限を超えています。同じ動きのフレーム番号を確認してください');
  }
  return delays;
}

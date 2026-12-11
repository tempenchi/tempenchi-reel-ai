export function toSeconds(frames, fps) {
  return Number((frames / fps).toFixed(6));
}

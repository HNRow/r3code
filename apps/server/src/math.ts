export function sum(a: number, b: number) {
  return a + b;
}

export function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

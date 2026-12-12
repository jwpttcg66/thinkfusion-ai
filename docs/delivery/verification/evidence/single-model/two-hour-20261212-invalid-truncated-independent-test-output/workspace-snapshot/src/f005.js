// F005 - normalize / score / rank / explain
// 参数：a=7, b=15, mod=14, rem=8, k=4

const A = 7;
const B = 15;
const MOD = 14;
const REM = 8;
const K = 4;

export function normalize(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('F005 normalize requires a non-empty array (empty input)');
  }
  return values.map(value => value * A + B);
}

export function score(values) {
  return normalize(values)
    .filter(value => value % MOD === REM)
    .map(value => value - B);
}

export function rank(values) {
  const scored = score(values);
  const unique = [...new Set(scored)];
  unique.sort((left, right) => right - left);
  return unique.slice(0, K);
}

export function explain(values) {
  return `F005:${JSON.stringify(rank(values))}`;
}

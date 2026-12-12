// F008 - normalize / score / rank / explain
// 参数：a=10, b=7, mod=10, rem=0, k=3

const A = 10;
const B = 7;
const MOD = 10;
const REM = 0;
const K = 3;

export function normalize(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('F008 normalize requires a non-empty array (empty input)');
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
  return `F008:${JSON.stringify(rank(values))}`;
}

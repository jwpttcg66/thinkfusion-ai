// F006 - normalize / score / rank / explain
// 参数：a=8, b=1, mod=24, rem=9, k=3

const A = 8;
const B = 1;
const MOD = 24;
const REM = 9;
const K = 3;

export function normalize(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('F006 normalize requires a non-empty array (empty input)');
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
  return `F006:${JSON.stringify(rank(values))}`;
}

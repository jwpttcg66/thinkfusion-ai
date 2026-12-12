// F003 - normalize / score / rank / explain
// 参数：a=5, b=9, mod=5, rem=0, k=3

const A = 5;
const B = 9;
const MOD = 5;
const REM = 0;
const K = 3;

export function normalize(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('F003 normalize requires a non-empty array (empty input)');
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
  return `F003:${JSON.stringify(rank(values))}`;
}

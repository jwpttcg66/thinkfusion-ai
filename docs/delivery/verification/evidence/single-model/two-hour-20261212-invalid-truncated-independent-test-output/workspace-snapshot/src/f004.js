// F004 - normalize / score / rank / explain
// 参数：a=6, b=12, mod=6, rem=3, k=3

const A = 6;
const B = 12;
const MOD = 6;
const REM = 3;
const K = 3;

export function normalize(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('F004 normalize requires a non-empty array (empty input)');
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
  return `F004:${JSON.stringify(rank(values))}`;
}

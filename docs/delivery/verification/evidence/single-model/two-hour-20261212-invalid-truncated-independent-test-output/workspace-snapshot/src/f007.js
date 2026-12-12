// F007 - normalize / score / rank / explain
// 参数：a=9, b=4, mod=36, rem=22, k=1

const A = 9;
const B = 4;
const MOD = 36;
const REM = 22;
const K = 1;

export function normalize(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('F007 normalize requires a non-empty array (empty input)');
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
  return `F007:${JSON.stringify(rank(values))}`;
}

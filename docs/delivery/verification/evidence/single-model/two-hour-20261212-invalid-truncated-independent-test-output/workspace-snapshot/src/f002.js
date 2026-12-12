// F002 - normalize / score / rank / explain
// 参数：a=4, b=6, mod=8, rem=3, k=3

const A = 4;
const B = 6;
const MOD = 8;
const REM = 3;
const K = 3;

export function normalize(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('F002 normalize requires a non-empty array (empty input)');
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
  return `F002:${JSON.stringify(rank(values))}`;
}

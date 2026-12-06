/**
 * Split an amount across weights in whole paise so the parts always add up to the total.
 * Uses the largest-remainder method; ties go to the earlier index. If every weight is zero the
 * amount is split evenly.
 * @param {number} total integer amount in paise
 * @param {number[]} weights
 * @returns {number[]}
 */
export function splitByWeight(total, weights) {
  const count = weights.length;
  if (count === 0) return [];
  const clean = weights.map((weight) => (Number.isFinite(weight) && weight > 0 ? weight : 0));
  const sum = clean.reduce((acc, weight) => acc + weight, 0);
  const use = sum > 0 ? clean : clean.map(() => 1);
  const useSum = sum > 0 ? sum : count;

  const parts = use.map((weight, index) => {
    const product = total * weight;
    const remainder = product % useSum;
    return { index, floor: (product - remainder) / useSum, remainder };
  });
  let left = total - parts.reduce((acc, part) => acc + part.floor, 0);
  const byRemainder = [...parts].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let step = 0; left > 0; step += 1, left -= 1) {
    byRemainder[step % count].floor += 1;
  }
  return parts.map((part) => part.floor);
}

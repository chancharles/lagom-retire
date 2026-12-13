export function ymToMonths(ym: string): number {
  const [yearStr, monthStr] = ym.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  if (!Number.isFinite(year) || !Number.isFinite(month)) {
    return 0;
  }
  return year * 12 + (month - 1);
}

export interface ClosestTransactionMatch {
  matchedYm: string;
  indices: number[];
}

/**
 * Finds all indices in `transactions` belonging to the `ym` closest to `targetYm`.
 * Ties in month distance are broken by the earliest occurrence in array order.
 */
export function findClosestTransactionIndices<T extends { ym: string }>(
  transactions: readonly T[],
  targetYm: string,
): ClosestTransactionMatch | null {
  if (transactions.length === 0) return null;

  const targetMonths = ymToMonths(targetYm);
  let bestYm = transactions[0].ym;
  let bestDistance = Math.abs(ymToMonths(bestYm) - targetMonths);

  for (let i = 1; i < transactions.length; i += 1) {
    const ym = transactions[i].ym;
    if (ym === bestYm) continue;
    const distance = Math.abs(ymToMonths(ym) - targetMonths);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestYm = ym;
      if (bestDistance === 0) break;
    }
  }

  const indices: number[] = [];
  for (let i = 0; i < transactions.length; i += 1) {
    if (transactions[i].ym === bestYm) {
      indices.push(i);
    }
  }

  return { matchedYm: bestYm, indices };
}

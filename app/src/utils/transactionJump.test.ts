import { describe, expect, it } from 'vitest';
import { findClosestTransactionIndices, ymToMonths } from './transactionJump';

describe('ymToMonths', () => {
  it('converts YYYY-MM strings to monotonic month counts', () => {
    expect(ymToMonths('1966-01')).toBe(1966 * 12);
    expect(ymToMonths('1966-12')).toBe(1966 * 12 + 11);
    expect(ymToMonths('1967-01') - ymToMonths('1966-12')).toBe(1);
  });
});

describe('findClosestTransactionIndices', () => {
  it('returns null for an empty transaction list', () => {
    expect(findClosestTransactionIndices([], '1966-06')).toBeNull();
  });

  it('returns all indices for an exact month match', () => {
    const txs = [
      { ym: '1966-01', id: 1 },
      { ym: '1966-06', id: 2 },
      { ym: '1966-06', id: 3 },
      { ym: '1966-12', id: 4 },
    ];
    expect(findClosestTransactionIndices(txs, '1966-06')).toEqual({
      matchedYm: '1966-06',
      indices: [1, 2],
    });
  });

  it('finds the nearest month when the target month has no transactions', () => {
    const txs = [
      { ym: '1966-02', id: 1 },
      { ym: '1966-08', id: 2 },
      { ym: '1966-08', id: 3 },
    ];
    expect(findClosestTransactionIndices(txs, '1966-07')).toEqual({
      matchedYm: '1966-08',
      indices: [1, 2],
    });
  });

  it('breaks equidistant ties in favor of the earlier occurrence in array order', () => {
    const txs = [
      { ym: '1966-04', id: 1 },
      { ym: '1966-08', id: 2 },
    ];
    expect(findClosestTransactionIndices(txs, '1966-06')).toEqual({
      matchedYm: '1966-04',
      indices: [0],
    });
  });
});

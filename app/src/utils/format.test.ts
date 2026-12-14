import { describe, expect, it } from 'vitest';
import { formatDuration } from './format';

describe('formatDuration', () => {
  it('formats zero, negative, and non-finite values as 0s', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(-5000)).toBe('0s');
    expect(formatDuration(Number.NaN)).toBe('0s');
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('0s');
  });

  it('formats sub-minute durations in seconds', () => {
    expect(formatDuration(999)).toBe('0s');
    expect(formatDuration(18_000)).toBe('18s');
    expect(formatDuration(59_400)).toBe('59s');
  });

  it('formats minute-range durations with zero-padded seconds', () => {
    expect(formatDuration(60_000)).toBe('1m 00s');
    expect(formatDuration(272_000)).toBe('4m 32s');
    expect(formatDuration(3599_000)).toBe('59m 59s');
  });

  it('formats hour-range durations with zero-padded minutes and seconds', () => {
    expect(formatDuration(3600_000)).toBe('1h 00m 00s');
    expect(formatDuration(4325_000)).toBe('1h 12m 05s');
  });
});

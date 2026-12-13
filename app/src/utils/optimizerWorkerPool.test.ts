import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMS, type GridSearchEntry } from '../engine/simulator';
import type { YearStrategyResult } from '../engine/types';
import type {
  OptimizerWorkerRequest,
  OptimizerWorkerResponse,
} from '../workers/optimizer.worker';
import {
  OptimizerWorkerPool,
  type OptimizerWorkerLike,
} from './optimizerWorkerPool';

class MockOptimizerWorker implements OptimizerWorkerLike {
  postedMessages: OptimizerWorkerRequest[] = [];
  terminated = false;
  onmessage: ((event: MessageEvent<OptimizerWorkerResponse>) => void) | null =
    null;
  onerror: ((event: ErrorEvent) => void) | null = null;

  postMessage(message: OptimizerWorkerRequest): void {
    this.postedMessages.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitResult(runId: number, entries: GridSearchEntry[]): void {
    const results: YearStrategyResult[] = entries.map((entry) => ({
      id: `${runId}-${entry.id}`,
      label: entry.label,
      deploymentStrategy: entry.deploymentStrategy,
      marketTimingStrategy: entry.marketTimingStrategy,
      startYm: '1966-01',
      endYm: '1996-01',
      yearsSimulated: 30,
      isPartial: false,
      paramsPatch: entry.patch,
      survived: true,
      depletionYear: null,
      endingTotalNominal: runId * 1_000_000,
      endingTotalReal: runId * 1_000_000,
      minTotalReal: 500_000,
      tightMonths: 0,
      maxRealPortfolioDrawdown: 0.1,
      longestUnderwaterMonths: 12,
    }));
    this.onmessage?.({
      data: { type: 'batch_result', runId, results },
    } as unknown as MessageEvent<OptimizerWorkerResponse>);
  }

  get lastRunBatch() {
    for (let i = this.postedMessages.length - 1; i >= 0; i -= 1) {
      const msg = this.postedMessages[i];
      if (msg.type === 'run_batch') return msg;
    }
    return null;
  }
}

function makeEntries(count: number): GridSearchEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `entry-${idx}`,
    label: `Entry ${idx}`,
    deploymentStrategy: DEFAULT_PARAMS.deploymentStrategy,
    marketTimingStrategy: DEFAULT_PARAMS.marketTimingStrategy,
    patch: { dcaMonths: idx + 1 },
  }));
}

describe('OptimizerWorkerPool', () => {
  it('drops stale responses from Run 1 after Run 2 starts and keeps workers busy on Run 2', () => {
    const workers: MockOptimizerWorker[] = [];
    const pool = new OptimizerWorkerPool({
      poolSize: 2,
      workerFactory: () => {
        const w = new MockOptimizerWorker();
        workers.push(w);
        return w;
      },
    });

    const entries = makeEntries(4);
    const run1Batch = vi.fn();
    const run1Complete = vi.fn();
    const run2Results: YearStrategyResult[] = [];
    const run2Complete = vi.fn();

    const run1Id = pool.run({
      entries,
      params: DEFAULT_PARAMS,
      evaluationScope: 'all_years',
      year: 1966,
      startIndicesForAll: [0, 12],
      batchSize: 2,
      onBatch: run1Batch,
      onComplete: run1Complete,
    });

    const w0Run1 = workers[0].lastRunBatch!;
    const w1Run1 = workers[1].lastRunBatch!;
    expect(w0Run1.runId).toBe(run1Id);
    expect(w1Run1.runId).toBe(run1Id);

    const run2Id = pool.run({
      entries,
      params: DEFAULT_PARAMS,
      evaluationScope: 'all_years',
      year: 1966,
      startIndicesForAll: [0, 12],
      batchSize: 2,
      onBatch: (results) => run2Results.push(...results),
      onComplete: run2Complete,
    });
    expect(run2Id).toBeGreaterThan(run1Id);

    // Deliver stale Run 1 responses: Run 1 callbacks must not fire, and workers must pick up Run 2.
    workers[0].emitResult(w0Run1.runId, w0Run1.entries);
    workers[1].emitResult(w1Run1.runId, w1Run1.entries);
    expect(run1Batch).not.toHaveBeenCalled();
    expect(run1Complete).not.toHaveBeenCalled();
    expect(run2Results).toHaveLength(0);

    const w0Run2 = workers[0].lastRunBatch!;
    const w1Run2 = workers[1].lastRunBatch!;
    expect(w0Run2.runId).toBe(run2Id);
    expect(w1Run2.runId).toBe(run2Id);

    workers[0].emitResult(w0Run2.runId, w0Run2.entries);
    workers[1].emitResult(w1Run2.runId, w1Run2.entries);

    expect(run2Results).toHaveLength(4);
    expect(run2Results.every((r) => r.id.startsWith(`${run2Id}-`))).toBe(true);
    expect(run2Complete).toHaveBeenCalledTimes(1);
  });

  it('ignores in-flight responses after cancel() (Stop button)', () => {
    const workers: MockOptimizerWorker[] = [];
    const pool = new OptimizerWorkerPool({
      poolSize: 1,
      workerFactory: () => {
        const w = new MockOptimizerWorker();
        workers.push(w);
        return w;
      },
    });

    const onBatch = vi.fn();
    const onComplete = vi.fn();
    pool.run({
      entries: makeEntries(2),
      params: DEFAULT_PARAMS,
      evaluationScope: 'single_year',
      year: 1966,
      startIndicesForAll: [],
      batchSize: 2,
      onBatch,
      onComplete,
    });

    const batch = workers[0].lastRunBatch!;
    pool.cancel();

    workers[0].emitResult(batch.runId, batch.entries);
    expect(onBatch).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('evaluates every entry once with out-of-order batch completion', () => {
    const workers: MockOptimizerWorker[] = [];
    const pool = new OptimizerWorkerPool({
      poolSize: 2,
      workerFactory: () => {
        const w = new MockOptimizerWorker();
        workers.push(w);
        return w;
      },
    });

    const seenIds: string[] = [];
    const onComplete = vi.fn();
    pool.run({
      entries: makeEntries(6),
      params: DEFAULT_PARAMS,
      evaluationScope: 'all_years',
      year: 1966,
      startIndicesForAll: [0],
      batchSize: 2,
      onBatch: (results) => {
        for (const r of results) seenIds.push(r.id);
      },
      onComplete,
    });

    const w0Batch1 = workers[0].lastRunBatch!;
    const w1Batch1 = workers[1].lastRunBatch!;

    // Worker 1 finishes first and picks up the 3rd batch before Worker 0 finishes batch 1.
    workers[1].emitResult(w1Batch1.runId, w1Batch1.entries);
    const w1Batch2 = workers[1].lastRunBatch!;
    expect(w1Batch2.entries.map((e) => e.id)).toEqual(['entry-4', 'entry-5']);
    workers[1].emitResult(w1Batch2.runId, w1Batch2.entries);

    expect(onComplete).not.toHaveBeenCalled();
    workers[0].emitResult(w0Batch1.runId, w0Batch1.entries);

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(seenIds.sort()).toEqual([
      '1-entry-0',
      '1-entry-1',
      '1-entry-2',
      '1-entry-3',
      '1-entry-4',
      '1-entry-5',
    ]);
  });

  it('terminates all workers and suppresses messages after dispose()', () => {
    const workers: MockOptimizerWorker[] = [];
    const pool = new OptimizerWorkerPool({
      poolSize: 2,
      workerFactory: () => {
        const w = new MockOptimizerWorker();
        workers.push(w);
        return w;
      },
    });

    const onBatch = vi.fn();
    pool.run({
      entries: makeEntries(2),
      params: DEFAULT_PARAMS,
      evaluationScope: 'single_year',
      year: 1966,
      startIndicesForAll: [],
      batchSize: 2,
      onBatch,
      onComplete: vi.fn(),
    });
    const batch = workers[0].lastRunBatch!;

    pool.dispose();
    expect(workers.every((w) => w.terminated)).toBe(true);

    workers[0].emitResult(batch.runId, batch.entries);
    expect(onBatch).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMS, type GauntletCohortSlot } from '../engine/simulator';
import type { CohortResult } from '../engine/types';
import type {
  GauntletWorkerRequest,
  GauntletWorkerResponse,
} from '../workers/gauntlet.worker';
import { GauntletWorkerPool, type WorkerLike } from './gauntletWorkerPool';

class MockWorker implements WorkerLike {
  postedMessages: GauntletWorkerRequest[] = [];
  terminated = false;
  onmessage: ((event: MessageEvent<GauntletWorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;

  postMessage(message: GauntletWorkerRequest): void {
    this.postedMessages.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitResult(runId: number, slots: GauntletCohortSlot[]): void {
    const results = slots.map((slot) => ({
      startYm: slot.startYm,
      result: {
        startYm: slot.startYm,
        startYear: slot.startYear,
        endYm: '2026-01',
        yearsSimulated: 30,
        isPartial: slot.isPartial,
        survived: true,
        depletionYear: null,
        startingTotalCad: 1_000_000,
        startingInvestableCad: 1_000_000,
        endingTotalNominal: runId * 1_000_000 + slot.startYear,
        endingTotalReal: runId * 1_000_000 + slot.startYear,
        minTotalNominal: 500_000,
        minTotalReal: 500_000,
        tightMonths: 0,
        maxRealPortfolioDrawdown: 0.1,
        maxSp500DrawdownY1to5: 0.15,
        maxSp500DrawdownY1to10: 0.2,
        longestUnderwaterMonths: 12,
        totalWithdrawnReal: 100_000,
        snapshots: [],
      } satisfies CohortResult,
    }));
    this.onmessage?.({
      data: { type: 'batch_result', runId, results },
    } as unknown as MessageEvent<GauntletWorkerResponse>);
  }

  get lastRunBatch() {
    for (let i = this.postedMessages.length - 1; i >= 0; i -= 1) {
      const msg = this.postedMessages[i];
      if (msg.type === 'run_batch') return msg;
    }
    return null;
  }
}

function makeSlots(count: number): GauntletCohortSlot[] {
  return Array.from({ length: count }, (_, idx) => ({
    seriesIndex: idx * 12,
    startYm: `${1928 + idx}-01`,
    startYear: 1928 + idx,
    isPartial: false,
    availableMonths: 360,
  }));
}

describe('GauntletWorkerPool', () => {
  it('drops stale responses from Run 1 after Run 2 starts and still keeps workers busy on Run 2', () => {
    const workers: MockWorker[] = [];
    const pool = new GauntletWorkerPool({
      poolSize: 2,
      batchSize: 2,
      workerFactory: () => {
        const w = new MockWorker();
        workers.push(w);
        return w;
      },
    });

    const slots = makeSlots(4);
    const run1Batch = vi.fn();
    const run1Complete = vi.fn();
    const run2Results = new Map<string, CohortResult>();
    const run2Complete = vi.fn();

    const run1Id = pool.run({
      slots,
      params: DEFAULT_PARAMS,
      onBatch: run1Batch,
      onComplete: run1Complete,
    });

    const w0Run1 = workers[0].lastRunBatch!;
    const w1Run1 = workers[1].lastRunBatch!;
    expect(w0Run1.runId).toBe(run1Id);
    expect(w1Run1.runId).toBe(run1Id);

    // Start Run 2 while both workers are still busy with Run 1.
    const run2Id = pool.run({
      slots,
      params: DEFAULT_PARAMS,
      onBatch: (results) => {
        for (const r of results) run2Results.set(r.startYm, r.result);
      },
      onComplete: run2Complete,
    });
    expect(run2Id).toBeGreaterThan(run1Id);

    // Deliver stale Run 1 responses: Run 1 callbacks must NOT fire, and workers must pick up Run 2 batches.
    workers[0].emitResult(w0Run1.runId, w0Run1.slots);
    workers[1].emitResult(w1Run1.runId, w1Run1.slots);
    expect(run1Batch).not.toHaveBeenCalled();
    expect(run1Complete).not.toHaveBeenCalled();
    expect(run2Results.size).toBe(0);

    // Now resolve Run 2 batches assigned to both workers.
    const w0Run2 = workers[0].lastRunBatch!;
    const w1Run2 = workers[1].lastRunBatch!;
    expect(w0Run2.runId).toBe(run2Id);
    expect(w1Run2.runId).toBe(run2Id);

    workers[0].emitResult(w0Run2.runId, w0Run2.slots);
    workers[1].emitResult(w1Run2.runId, w1Run2.slots);

    expect(run2Results.size).toBe(4);
    for (const result of run2Results.values()) {
      expect(Math.floor(result.endingTotalNominal / 1_000_000)).toBe(run2Id);
    }
    expect(run2Complete).toHaveBeenCalledTimes(1);
  });

  it('ignores in-flight responses after cancel()', () => {
    const workers: MockWorker[] = [];
    const pool = new GauntletWorkerPool({
      poolSize: 1,
      batchSize: 2,
      workerFactory: () => {
        const w = new MockWorker();
        workers.push(w);
        return w;
      },
    });

    const onBatch = vi.fn();
    const onComplete = vi.fn();
    pool.run({
      slots: makeSlots(2),
      params: DEFAULT_PARAMS,
      onBatch,
      onComplete,
    });

    const batch = workers[0].lastRunBatch!;
    pool.cancel();

    workers[0].emitResult(batch.runId, batch.slots);
    expect(onBatch).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('handles out-of-order completion and dynamic load balancing without duplicate or dropped slots', () => {
    const workers: MockWorker[] = [];
    const pool = new GauntletWorkerPool({
      poolSize: 2,
      batchSize: 2,
      workerFactory: () => {
        const w = new MockWorker();
        workers.push(w);
        return w;
      },
    });

    const seenYms: string[] = [];
    const onComplete = vi.fn();
    pool.run({
      slots: makeSlots(6),
      params: DEFAULT_PARAMS,
      onBatch: (results) => {
        for (const r of results) seenYms.push(r.startYm);
      },
      onComplete,
    });

    // Worker 1 finishes first, picks up the 3rd batch, and finishes it before Worker 0 finishes batch 1.
    const w0Batch1 = workers[0].lastRunBatch!;
    const w1Batch1 = workers[1].lastRunBatch!;
    workers[1].emitResult(w1Batch1.runId, w1Batch1.slots);

    const w1Batch2 = workers[1].lastRunBatch!;
    expect(w1Batch2.slots.map((s) => s.startYm)).toEqual(['1932-01', '1933-01']);
    workers[1].emitResult(w1Batch2.runId, w1Batch2.slots);

    expect(onComplete).not.toHaveBeenCalled();

    workers[0].emitResult(w0Batch1.runId, w0Batch1.slots);

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(seenYms.sort()).toEqual([
      '1928-01',
      '1929-01',
      '1930-01',
      '1931-01',
      '1932-01',
      '1933-01',
    ]);
  });

  it('handles rapid successive runs (Run 1 -> Run 2 -> Run 3) so only Run 3 completes', () => {
    const workers: MockWorker[] = [];
    const pool = new GauntletWorkerPool({
      poolSize: 1,
      batchSize: 2,
      workerFactory: () => {
        const w = new MockWorker();
        workers.push(w);
        return w;
      },
    });

    const slots = makeSlots(2);
    const run1Cb = vi.fn();
    const run2Cb = vi.fn();
    const run3Batch = vi.fn();
    const run3Complete = vi.fn();

    pool.run({ slots, params: DEFAULT_PARAMS, onBatch: run1Cb, onComplete: run1Cb });
    const b1 = workers[0].lastRunBatch!;
    pool.run({ slots, params: DEFAULT_PARAMS, onBatch: run2Cb, onComplete: run2Cb });
    const run3Id = pool.run({
      slots,
      params: DEFAULT_PARAMS,
      onBatch: run3Batch,
      onComplete: run3Complete,
    });

    // Stale Run 1 response frees the worker for Run 3.
    workers[0].emitResult(b1.runId, b1.slots);
    expect(run1Cb).not.toHaveBeenCalled();
    expect(run2Cb).not.toHaveBeenCalled();

    const b3 = workers[0].lastRunBatch!;
    expect(b3.runId).toBe(run3Id);
    workers[0].emitResult(b3.runId, b3.slots);

    expect(run3Batch).toHaveBeenCalledTimes(1);
    expect(run3Complete).toHaveBeenCalledTimes(1);
  });

  it('terminates all workers and suppresses messages after dispose()', () => {
    const workers: MockWorker[] = [];
    const pool = new GauntletWorkerPool({
      poolSize: 2,
      batchSize: 2,
      workerFactory: () => {
        const w = new MockWorker();
        workers.push(w);
        return w;
      },
    });

    const onBatch = vi.fn();
    pool.run({
      slots: makeSlots(2),
      params: DEFAULT_PARAMS,
      onBatch,
      onComplete: vi.fn(),
    });
    const batch = workers[0].lastRunBatch!;

    pool.dispose();
    expect(workers.every((w) => w.terminated)).toBe(true);

    workers[0].emitResult(batch.runId, batch.slots);
    expect(onBatch).not.toHaveBeenCalled();
  });
});

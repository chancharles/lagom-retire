import type { GridSearchEntry } from '../engine/simulator';
import type {
  DailyPoint,
  MonthlyPoint,
  OptimizerEvaluationScope,
  SimulationParams,
  YearStrategyResult,
} from '../engine/types';
import type {
  OptimizerWorkerRequest,
  OptimizerWorkerResponse,
} from '../workers/optimizer.worker';

export interface OptimizerWorkerLike {
  postMessage: (message: OptimizerWorkerRequest) => void;
  terminate: () => void;
  onmessage: ((event: MessageEvent<OptimizerWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export interface OptimizerWorkerPoolOptions {
  poolSize?: number;
  workerFactory?: () => OptimizerWorkerLike;
}

export interface OptimizerWorkerRunOptions {
  entries: GridSearchEntry[];
  params: SimulationParams;
  evaluationScope: OptimizerEvaluationScope;
  year: number;
  startIndicesForAll: number[];
  batchSize?: number;
  onBatch: (results: YearStrategyResult[]) => void;
  onComplete: () => void;
  onError?: (message: string) => void;
}

interface ActiveRunState {
  runId: number;
  queue: GridSearchEntry[];
  nextIndex: number;
  remainingCount: number;
  batchSize: number;
  params: SimulationParams;
  evaluationScope: OptimizerEvaluationScope;
  year: number;
  startIndicesForAll: number[];
  onBatch: (results: YearStrategyResult[]) => void;
  onComplete: () => void;
  onError?: (message: string) => void;
}

interface WorkerSlot {
  worker: OptimizerWorkerLike;
  busy: boolean;
}

function defaultWorkerFactory(): OptimizerWorkerLike {
  return new Worker(
    new URL('../workers/optimizer.worker.ts', import.meta.url),
    { type: 'module' },
  ) as unknown as OptimizerWorkerLike;
}

/**
 * Manages a pool of Web Workers for parallel Strategy Optimizer grid search.
 * Uses a monotonically increasing `activeRunId` to drop stale in-flight
 * responses whenever a run is stopped or superseded by a new run.
 */
export class OptimizerWorkerPool {
  private readonly workers: WorkerSlot[];
  private activeRunId = 0;
  private activeRun: ActiveRunState | null = null;
  private disposed = false;

  constructor(options: OptimizerWorkerPoolOptions = {}) {
    const hardwareConcurrency =
      typeof navigator !== 'undefined' &&
      typeof navigator.hardwareConcurrency === 'number'
        ? navigator.hardwareConcurrency
        : 2;
    const poolSize = Math.max(
      1,
      options.poolSize ?? Math.min(4, hardwareConcurrency),
    );
    const factory = options.workerFactory ?? defaultWorkerFactory;

    this.workers = Array.from({ length: poolSize }, () => {
      const worker = factory();
      const slot: WorkerSlot = { worker, busy: false };

      worker.onmessage = (event) => {
        this.handleWorkerMessage(slot, event.data);
      };
      worker.onerror = (event) => {
        this.handleWorkerError(
          slot,
          event.message || 'Optimizer worker execution error',
        );
      };

      return slot;
    });
  }

  initDatasets(datasets: {
    series: MonthlyPoint[];
    dailySeries?: DailyPoint[];
    nasdaqSeries?: MonthlyPoint[];
    nasdaqDailySeries?: DailyPoint[];
  }): void {
    if (this.disposed) return;
    const message: OptimizerWorkerRequest = {
      type: 'init',
      series: datasets.series,
      dailySeries: datasets.dailySeries,
      nasdaqSeries: datasets.nasdaqSeries,
      nasdaqDailySeries: datasets.nasdaqDailySeries,
    };
    for (const slot of this.workers) {
      slot.worker.postMessage(message);
    }
  }

  run(options: OptimizerWorkerRunOptions): number {
    if (this.disposed) {
      return this.activeRunId;
    }

    this.activeRunId += 1;
    const runId = this.activeRunId;

    if (options.entries.length === 0) {
      this.activeRun = null;
      options.onComplete();
      return runId;
    }

    const defaultBatchSize = options.evaluationScope === 'all_years' ? 2 : 8;
    const batchSize = Math.max(1, options.batchSize ?? defaultBatchSize);

    this.activeRun = {
      runId,
      queue: [...options.entries],
      nextIndex: 0,
      remainingCount: options.entries.length,
      batchSize,
      params: options.params,
      evaluationScope: options.evaluationScope,
      year: options.year,
      startIndicesForAll: options.startIndicesForAll,
      onBatch: options.onBatch,
      onComplete: options.onComplete,
      onError: options.onError,
    };

    for (const slot of this.workers) {
      if (!slot.busy) {
        this.dispatchNextBatch(slot);
      }
    }

    return runId;
  }

  cancel(): void {
    this.activeRunId += 1;
    this.activeRun = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
    for (const slot of this.workers) {
      slot.worker.onmessage = null;
      slot.worker.onerror = null;
      slot.worker.terminate();
    }
  }

  private dispatchNextBatch(slot: WorkerSlot): void {
    if (this.disposed || !this.activeRun) return;
    const run = this.activeRun;
    if (run.nextIndex >= run.queue.length) return;

    const batch = run.queue.slice(run.nextIndex, run.nextIndex + run.batchSize);
    run.nextIndex += batch.length;
    slot.busy = true;

    slot.worker.postMessage({
      type: 'run_batch',
      runId: run.runId,
      entries: batch,
      params: run.params,
      evaluationScope: run.evaluationScope,
      year: run.year,
      startIndicesForAll: run.startIndicesForAll,
    });
  }

  private handleWorkerMessage(
    slot: WorkerSlot,
    msg: OptimizerWorkerResponse,
  ): void {
    slot.busy = false;
    if (this.disposed) return;

    // Drop stale responses from superseded/cancelled runs, while keeping this worker active for any current run.
    if (!this.activeRun || msg.runId !== this.activeRunId) {
      this.dispatchNextBatch(slot);
      return;
    }

    const run = this.activeRun;

    if (msg.type === 'error') {
      const onError = run.onError;
      this.cancel();
      onError?.(msg.message);
      return;
    }

    if (msg.results.length > 0) {
      run.remainingCount = Math.max(0, run.remainingCount - msg.results.length);
      run.onBatch(msg.results);
    }

    if (this.activeRun !== run || this.activeRunId !== run.runId) {
      this.dispatchNextBatch(slot);
      return;
    }

    if (run.remainingCount === 0) {
      this.activeRun = null;
      run.onComplete();
      return;
    }

    this.dispatchNextBatch(slot);
  }

  private handleWorkerError(slot: WorkerSlot, message: string): void {
    slot.busy = false;
    if (this.disposed || !this.activeRun) return;
    const onError = this.activeRun.onError;
    this.cancel();
    onError?.(message);
  }
}

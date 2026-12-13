import type { GauntletCohortSlot } from '../engine/simulator';
import type {
  CohortResult,
  DailyPoint,
  MonthlyPoint,
  ScheduledExpenseCommand,
  SimulationParams,
} from '../engine/types';
import type {
  GauntletWorkerRequest,
  GauntletWorkerResponse,
} from '../workers/gauntlet.worker';

export interface WorkerLike {
  postMessage: (message: GauntletWorkerRequest) => void;
  terminate: () => void;
  onmessage: ((event: MessageEvent<GauntletWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export interface GauntletWorkerPoolOptions {
  poolSize?: number;
  batchSize?: number;
  workerFactory?: () => WorkerLike;
}

export interface GauntletWorkerRunOptions {
  slots: GauntletCohortSlot[];
  params: SimulationParams;
  scheduledExpenses?: ScheduledExpenseCommand[];
  onBatch: (results: Array<{ startYm: string; result: CohortResult }>) => void;
  onComplete: () => void;
  onError?: (message: string) => void;
}

interface ActiveRunState {
  runId: number;
  queue: GauntletCohortSlot[];
  nextIndex: number;
  remainingCount: number;
  params: SimulationParams;
  scheduledExpenses?: ScheduledExpenseCommand[];
  onBatch: (results: Array<{ startYm: string; result: CohortResult }>) => void;
  onComplete: () => void;
  onError?: (message: string) => void;
}

interface WorkerSlot {
  worker: WorkerLike;
  busy: boolean;
}

function defaultWorkerFactory(): WorkerLike {
  return new Worker(
    new URL('../workers/gauntlet.worker.ts', import.meta.url),
    { type: 'module' },
  ) as unknown as WorkerLike;
}

/**
 * Manages a pool of Web Workers for parallel Historical Gauntlet simulation.
 * Uses a monotonically increasing `activeRunId` to drop stale in-flight
 * responses whenever a new run starts or the current run is cancelled.
 */
export class GauntletWorkerPool {
  private readonly workers: WorkerSlot[];
  private readonly batchSize: number;
  private activeRunId = 0;
  private activeRun: ActiveRunState | null = null;
  private disposed = false;

  constructor(options: GauntletWorkerPoolOptions = {}) {
    const hardwareConcurrency =
      typeof navigator !== 'undefined' &&
      typeof navigator.hardwareConcurrency === 'number'
        ? navigator.hardwareConcurrency
        : 2;
    const poolSize = Math.max(
      1,
      options.poolSize ?? Math.min(4, hardwareConcurrency),
    );
    this.batchSize = Math.max(1, options.batchSize ?? 2);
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
          event.message || 'Worker execution error',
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
    const message: GauntletWorkerRequest = {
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

  run(options: GauntletWorkerRunOptions): number {
    if (this.disposed) {
      return this.activeRunId;
    }

    this.activeRunId += 1;
    const runId = this.activeRunId;

    if (options.slots.length === 0) {
      this.activeRun = null;
      options.onComplete();
      return runId;
    }

    this.activeRun = {
      runId,
      queue: [...options.slots],
      nextIndex: 0,
      remainingCount: options.slots.length,
      params: options.params,
      scheduledExpenses: options.scheduledExpenses,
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

    const batch = run.queue.slice(run.nextIndex, run.nextIndex + this.batchSize);
    run.nextIndex += batch.length;
    slot.busy = true;

    slot.worker.postMessage({
      type: 'run_batch',
      runId: run.runId,
      slots: batch,
      params: run.params,
      scheduledExpenses: run.scheduledExpenses,
    });
  }

  private handleWorkerMessage(
    slot: WorkerSlot,
    msg: GauntletWorkerResponse,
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

    // Re-check activeRun in case onBatch triggered a new run or cancel().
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

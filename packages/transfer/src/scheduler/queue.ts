export interface ChunkTask {
  chunkIndex: number;
  attempts: number;
}

/**
 * Single-process shared pending-chunk queue with bounded retry tracking.
 * Because JavaScript runs event-loop turns atomically, synchronous next/complete/fail
 * calls eliminate race conditions between concurrent worker loops.
 */
export class ChunkQueue {
  private readonly pending: ChunkTask[] = [];
  private readonly inFlight = new Set<number>();
  private readonly completed = new Set<number>();
  private readonly maxRetries: number;
  private readonly totalChunks: number;
  private retryCount = 0;
  private failedChunkAttempts = 0;
  private fatalError: Error | null = null;

  constructor(totalChunks: number, alreadyCompleted: Iterable<number>, maxRetries: number) {
    this.totalChunks = totalChunks;
    this.maxRetries = maxRetries;

    for (const idx of alreadyCompleted) {
      if (idx >= 0 && idx < totalChunks) {
        this.completed.add(idx);
      }
    }

    for (let i = 0; i < totalChunks; i++) {
      if (!this.completed.has(i)) {
        this.pending.push({ chunkIndex: i, attempts: 0 });
      }
    }
  }

  public next(): ChunkTask | null {
    if (this.fatalError) return null;
    const task = this.pending.shift();
    if (!task) return null;
    task.attempts += 1;
    this.inFlight.add(task.chunkIndex);
    return task;
  }

  public markCompleted(chunkIndex: number): void {
    this.inFlight.delete(chunkIndex);
    this.completed.add(chunkIndex);
  }

  /**
   * Records a failed attempt for a chunk. Re-enqueues the chunk if retries remain;
   * otherwise records a fatal error so all workers stop cleanly.
   * Returns true if the chunk was re-queued for retry.
   */
  public markFailed(chunkIndex: number, attempts: number, err: Error): boolean {
    this.inFlight.delete(chunkIndex);
    this.failedChunkAttempts += 1;

    if (attempts <= this.maxRetries) {
      this.retryCount += 1;
      this.pending.push({ chunkIndex, attempts });
      return true;
    }

    if (!this.fatalError) {
      this.fatalError = new Error(
        `Chunk ${chunkIndex} failed after ${attempts} attempts: ${err.message}`,
      );
    }
    return false;
  }

  public isDone(): boolean {
    return this.completed.size === this.totalChunks;
  }

  public hasWork(): boolean {
    return !this.fatalError && this.pending.length > 0;
  }

  public getFatalError(): Error | null {
    return this.fatalError;
  }

  public getStats(): {
    totalChunks: number;
    completedChunks: number;
    pendingChunks: number;
    inFlightChunks: number;
    failedChunkAttempts: number;
    retryCount: number;
  } {
    return {
      totalChunks: this.totalChunks,
      completedChunks: this.completed.size,
      pendingChunks: this.pending.length,
      inFlightChunks: this.inFlight.size,
      failedChunkAttempts: this.failedChunkAttempts,
      retryCount: this.retryCount,
    };
  }
}

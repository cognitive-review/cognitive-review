import type {
  QuizCheckRunDeliveryBatchDispatcher,
  QuizCheckRunDeliveryOptions,
} from './quiz-check-run-delivery-dispatcher.ports';
import { QuizCheckRunDeliveryPollerService } from './quiz-check-run-delivery-poller.service';

const options: QuizCheckRunDeliveryOptions = {
  claimantId: 'quiz-check-delivery-poller-test',
  leaseDurationSeconds: 120,
  maxBatchSize: 10,
  pollIntervalMs: 1_000,
};

function deferred<T>() {
  let resolvePromise: ((value: T) => void) | null = null;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve(value: T): void {
      if (resolvePromise === null) {
        throw new Error('Deferred promise was not initialized');
      }
      resolvePromise(value);
    },
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('QuizCheckRunDeliveryPollerService', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('polls immediately without overlapping an active batch', async () => {
    const firstBatch = deferred<number>();
    const dispatchBatch = jest
      .fn<Promise<number>, []>()
      .mockReturnValueOnce(firstBatch.promise)
      .mockResolvedValue(0);
    const poller = new QuizCheckRunDeliveryPollerService(
      { dispatchBatch } satisfies QuizCheckRunDeliveryBatchDispatcher,
      options,
    );

    poller.onApplicationBootstrap();
    jest.advanceTimersByTime(options.pollIntervalMs * 3);
    await flushPromises();
    expect(dispatchBatch).toHaveBeenCalledTimes(1);

    firstBatch.resolve(1);
    await flushPromises();
    jest.advanceTimersByTime(options.pollIntervalMs);
    await flushPromises();
    expect(dispatchBatch).toHaveBeenCalledTimes(2);

    await poller.beforeApplicationShutdown();
  });

  it('clears future polls and awaits active work during shutdown', async () => {
    const batch = deferred<number>();
    const dispatchBatch = jest.fn<Promise<number>, []>(
      async () => await batch.promise,
    );
    const poller = new QuizCheckRunDeliveryPollerService(
      { dispatchBatch } satisfies QuizCheckRunDeliveryBatchDispatcher,
      options,
    );
    poller.onApplicationBootstrap();

    let completed = false;
    const shutdown = poller.beforeApplicationShutdown().then(() => {
      completed = true;
    });
    await flushPromises();
    expect(completed).toBe(false);

    batch.resolve(0);
    await shutdown;
    expect(completed).toBe(true);

    jest.advanceTimersByTime(options.pollIntervalMs * 3);
    await flushPromises();
    expect(dispatchBatch).toHaveBeenCalledTimes(1);
  });
});

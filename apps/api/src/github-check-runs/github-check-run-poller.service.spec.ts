import { GithubCheckRunPollerService } from './github-check-run-poller.service';
import type {
  GithubCheckRunBatchDispatcher,
  GithubCheckRunDispatcherOptions,
} from './github-check-run-dispatcher.ports';

const options: GithubCheckRunDispatcherOptions = {
  claimantId: 'poller-test',
  detailsUrl: 'https://app.cognitivereview.dev/',
  leaseDurationSeconds: 60,
  maxBatchSize: 3,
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

describe('GithubCheckRunPollerService', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('polls immediately and never overlaps a running batch', async () => {
    const firstBatch = deferred<number>();
    const dispatchBatch = jest
      .fn<Promise<number>, []>()
      .mockReturnValueOnce(firstBatch.promise)
      .mockResolvedValue(0);
    const poller = new GithubCheckRunPollerService(
      { dispatchBatch } satisfies GithubCheckRunBatchDispatcher,
      options,
    );

    poller.onApplicationBootstrap();
    expect(dispatchBatch).toHaveBeenCalledTimes(1);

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

  it('clears future polls and awaits in-flight work during shutdown', async () => {
    const batch = deferred<number>();
    const dispatchBatch = jest.fn<Promise<number>, []>(
      async () => await batch.promise,
    );
    const poller = new GithubCheckRunPollerService(
      { dispatchBatch } satisfies GithubCheckRunBatchDispatcher,
      options,
    );
    poller.onApplicationBootstrap();

    let shutdownCompleted = false;
    const shutdown = poller.beforeApplicationShutdown().then(() => {
      shutdownCompleted = true;
    });
    await flushPromises();
    expect(shutdownCompleted).toBe(false);

    batch.resolve(0);
    await shutdown;
    expect(shutdownCompleted).toBe(true);

    jest.advanceTimersByTime(options.pollIntervalMs * 3);
    await flushPromises();
    expect(dispatchBatch).toHaveBeenCalledTimes(1);
  });
});

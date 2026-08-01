import {
  Inject,
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';

import {
  GITHUB_CHECK_RUN_BATCH_DISPATCHER,
  GITHUB_CHECK_RUN_DISPATCHER_OPTIONS,
  type GithubCheckRunBatchDispatcher,
  type GithubCheckRunDispatcherOptions,
} from './github-check-run-dispatcher.ports';

@Injectable()
export class GithubCheckRunPollerService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(GithubCheckRunPollerService.name);
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private started = false;
  private stopping = false;

  constructor(
    @Inject(GITHUB_CHECK_RUN_BATCH_DISPATCHER)
    private readonly dispatcher: GithubCheckRunBatchDispatcher,
    @Inject(GITHUB_CHECK_RUN_DISPATCHER_OPTIONS)
    private readonly options: GithubCheckRunDispatcherOptions,
  ) {}

  onApplicationBootstrap(): void {
    if (this.started) {
      return;
    }

    this.started = true;
    this.launchPoll();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    await this.inFlight;
  }

  private launchPoll(): void {
    if (this.stopping || this.inFlight !== null) {
      return;
    }

    const poll = this.dispatcher
      .dispatchBatch()
      .then((claimedCount) => {
        if (claimedCount > 0) {
          this.logger.log('GitHub Check Run dispatcher batch completed', {
            event: 'github.check_run.dispatch.batch_completed',
            claimedCount,
          });
        }
      })
      .catch(() => {
        this.logger.error('GitHub Check Run dispatcher batch failed', {
          event: 'github.check_run.dispatch.batch_failed',
        });
      })
      .finally(() => {
        if (this.inFlight === poll) {
          this.inFlight = null;
        }
        this.scheduleNextPoll();
      });

    this.inFlight = poll;
  }

  private scheduleNextPoll(): void {
    if (this.stopping || this.timer !== null) {
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      this.launchPoll();
    }, this.options.pollIntervalMs);
    this.timer.unref();
  }
}

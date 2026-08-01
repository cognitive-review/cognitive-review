import {
  Inject,
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';

import {
  QUIZ_GENERATION_BATCH_DISPATCHER,
  QUIZ_GENERATION_DISPATCHER_OPTIONS,
  type QuizGenerationBatchDispatcher,
  type QuizGenerationDispatcherOptions,
} from './quiz-generation-dispatcher.ports';

@Injectable()
export class QuizGenerationPollerService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(QuizGenerationPollerService.name);
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private started = false;
  private stopping = false;

  constructor(
    @Inject(QUIZ_GENERATION_BATCH_DISPATCHER)
    private readonly dispatcher: QuizGenerationBatchDispatcher,
    @Inject(QUIZ_GENERATION_DISPATCHER_OPTIONS)
    private readonly options: QuizGenerationDispatcherOptions,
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
          this.logger.log('Quiz generation dispatcher batch completed', {
            event: 'quiz.generation.dispatch.batch_completed',
            claimedCount,
          });
        }
      })
      .catch(() => {
        this.logger.error('Quiz generation dispatcher batch failed', {
          event: 'quiz.generation.dispatch.batch_failed',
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

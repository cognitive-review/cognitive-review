import {
  Inject,
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';

import {
  QUIZ_CHECK_RUN_DELIVERY_BATCH_DISPATCHER,
  QUIZ_CHECK_RUN_DELIVERY_OPTIONS,
  type QuizCheckRunDeliveryBatchDispatcher,
  type QuizCheckRunDeliveryOptions,
} from './quiz-check-run-delivery-dispatcher.ports';

@Injectable()
export class QuizCheckRunDeliveryPollerService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(QuizCheckRunDeliveryPollerService.name);
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private started = false;
  private stopping = false;

  constructor(
    @Inject(QUIZ_CHECK_RUN_DELIVERY_BATCH_DISPATCHER)
    private readonly dispatcher: QuizCheckRunDeliveryBatchDispatcher,
    @Inject(QUIZ_CHECK_RUN_DELIVERY_OPTIONS)
    private readonly options: QuizCheckRunDeliveryOptions,
  ) {}

  onApplicationBootstrap(): void {
    if (this.started) return;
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
    if (this.stopping || this.inFlight !== null) return;

    const poll = this.dispatcher
      .dispatchBatch()
      .then((claimedCount) => {
        if (claimedCount > 0) {
          this.logger.log('Quiz Check Run delivery batch completed', {
            event: 'quiz.check_run.delivery.batch_completed',
            claimedCount,
          });
        }
      })
      .catch(() => {
        this.logger.error('Quiz Check Run delivery batch failed', {
          event: 'quiz.check_run.delivery.batch_failed',
        });
      })
      .finally(() => {
        if (this.inFlight === poll) this.inFlight = null;
        this.scheduleNextPoll();
      });
    this.inFlight = poll;
  }

  private scheduleNextPoll(): void {
    if (this.stopping || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.launchPoll();
    }, this.options.pollIntervalMs);
    this.timer.unref();
  }
}

import type { CognitiveReviewCheckRunIntent } from '@cognitive-review/github';

import type { GithubCheckRun } from './schema/index.js';

export interface ReserveGithubCheckRunIntentInput {
  readonly intent: CognitiveReviewCheckRunIntent;
}

export type ReserveGithubCheckRunIntentOutcome =
  | {
      readonly kind: 'reserved';
      readonly intent: GithubCheckRun;
    }
  | {
      readonly kind: 'already_reserved';
      readonly intent: GithubCheckRun;
    };

export interface ClaimGithubCheckRunIntentInput {
  readonly externalId: string;
  readonly claimantId: string;
  readonly leaseDurationSeconds: number;
}

export interface GithubCheckRunIntentClaim {
  readonly externalId: string;
  readonly claimantId: string;
  readonly generation: number;
  readonly leaseExpiresAt: Date;
}

export type ClaimGithubCheckRunIntentOutcome =
  | {
      readonly kind: 'claimed';
      readonly intent: GithubCheckRun;
      readonly claim: GithubCheckRunIntentClaim;
    }
  | {
      readonly kind: 'lease_held';
      readonly intent: GithubCheckRun;
      readonly leaseExpiresAt: Date;
    }
  | {
      readonly kind: 'already_fulfilled';
      readonly intent: GithubCheckRun;
    };

export interface FulfillGithubCheckRunIntentInput {
  readonly claim: GithubCheckRunIntentClaim;
  readonly githubCheckRunId: number;
  readonly detailsUrl: string;
}

export type FulfillGithubCheckRunIntentOutcome =
  | {
      readonly kind: 'fulfilled';
      readonly intent: GithubCheckRun;
    }
  | {
      readonly kind: 'already_fulfilled';
      readonly intent: GithubCheckRun;
    }
  | {
      readonly kind: 'claim_lost';
      readonly intent: GithubCheckRun;
    };

export interface GithubCheckRunIntentClock {
  now(): Date;
}

export interface GithubCheckRunIntentPersistence {
  reserve(
    input: ReserveGithubCheckRunIntentInput,
  ): Promise<ReserveGithubCheckRunIntentOutcome>;

  claim(
    input: ClaimGithubCheckRunIntentInput,
  ): Promise<ClaimGithubCheckRunIntentOutcome>;

  fulfill(
    input: FulfillGithubCheckRunIntentInput,
  ): Promise<FulfillGithubCheckRunIntentOutcome>;
}

export type GithubCheckRunIntentPersistenceErrorCode =
  | 'INVALID_INPUT'
  | 'REPOSITORY_NOT_FOUND'
  | 'PULL_REQUEST_NOT_FOUND'
  | 'INTENT_IDENTITY_MISMATCH'
  | 'STALE_PULL_REQUEST_HEAD'
  | 'INSTALLATION_NOT_ACTIVE'
  | 'REPOSITORY_ACCESS_REVOKED'
  | 'INTENT_NOT_FOUND'
  | 'PERSISTENCE_CONFLICT';

export interface GithubCheckRunIntentValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class GithubCheckRunIntentPersistenceError extends Error {
  readonly code: GithubCheckRunIntentPersistenceErrorCode;
  readonly issues: readonly GithubCheckRunIntentValidationIssue[];

  constructor(
    code: GithubCheckRunIntentPersistenceErrorCode,
    message: string,
    issues: readonly GithubCheckRunIntentValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'GithubCheckRunIntentPersistenceError';
    this.code = code;
    this.issues = Object.freeze(
      issues.map((issue) => Object.freeze({ ...issue })),
    );
  }
}

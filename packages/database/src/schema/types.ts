export interface QuestionOption {
  id: string;
  text: string;
}

export interface SourceEvidence {
  path: string;
  startLine: number;
  endLine: number;
  explanation: string;
}

export interface GenerateQuizJobPayload {
  repositoryId: string;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
}

export type BackgroundJobPayload = GenerateQuizJobPayload;

export type GithubCheckRunDeliveryPayload =
  | {
      kind: 'action_required';
      quizId: string;
      detailsUrl: string;
      questionCount: number;
      passingScore: number;
    }
  | {
      kind: 'failure';
      failure: 'configuration' | 'quiz_generation';
      detailsUrl: string;
    };

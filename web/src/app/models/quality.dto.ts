export type QualityState = 'ready' | 'blocked' | 'attention' | 'pending' | 'accepted';

export interface Summary {
  id: string;
  title: string;
  repository: string;
  status: string;
  updatedAt: string;
  state: QualityState;
  premergePending?: boolean;
}

export interface PremergeReview {
  commit: string;
  validationId: string;
  iid: number;
  targetBranch: string;
  approved: boolean;
  released: boolean;
  canApprove: boolean;
  canRework: boolean;
  criteria: {
    id: string;
    text: string;
    check: string;
    status: 'passed' | 'failed' | 'manual';
    evidence: string;
    gate?: string;
  }[];
  preview?: { available: boolean; expiresAt: string; path: string };
}

export interface PremergeVersion {
  expectedRevisionNumber: number;
  expectedUpdatedAt: string;
  expectedCommit: string;
  expectedValidationId: string;
  expectedMergeRequestIid: number;
}

export type PreviewViewport = 'desktop' | 'mobile';
export type PreviewKey = 'Enter' | 'Tab' | 'Backspace' | 'Escape';
export type PreviewAction =
  | { action: 'open'; viewport: PreviewViewport }
  | { action: 'click'; x: number; y: number }
  | { action: 'type'; text: string }
  | { action: 'key'; key: PreviewKey }
  | { action: 'scroll'; deltaY: number; x?: number; y?: number }
  | { action: 'refresh' | 'close' };

export interface PreviewFrame {
  sessionId: string;
  image: string;
  width: number;
  height: number;
}

export interface Report extends Summary {
  premerge?: PremergeReview;
  revision: number;
  summary: string;
  criteria: string[];
  risk: 'low' | 'medium' | 'high' | 'unknown';
  reasons: string[];
  canAccept: boolean;
  canRework: boolean;
  durationMs?: number;
  attempts: {
    time: string;
    status: 'passed' | 'failed';
    current: boolean;
    gates: {
      id: string;
      label: string;
      status: 'passed' | 'failed' | 'skipped';
      durationMs?: number;
      diagnostic?: string;
      coveragePercent?: number;
      coverageThreshold?: number;
    }[];
  }[];
  reviews: {
    time: string;
    commit: string;
    current: boolean;
    verdict: 'approve' | 'request_changes';
    summary: string;
    blockers: string[];
    warnings: string[];
    checks: {
      id: string;
      label: string;
      status: 'passed' | 'warning' | 'failed' | 'not_applicable' | 'unverified';
      reason: string;
    }[];
  }[];
  usage: { model: string; input: number; cached: number; output: number; unknown: number }[];
  fixes: number;
  mr?: { url: string; iid: number };
}

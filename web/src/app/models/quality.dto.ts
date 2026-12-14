export type QualityState = 'ready' | 'blocked' | 'attention' | 'pending' | 'accepted';

export interface Summary {
  id: string;
  title: string;
  repository: string;
  status: string;
  updatedAt: string;
  state: QualityState;
}

export interface Report extends Summary {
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

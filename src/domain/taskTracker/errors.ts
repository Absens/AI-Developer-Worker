export class TaskNotFoundError extends Error {
  constructor(readonly taskId: string) {
    super(`Task ${taskId} was not found.`);
  }
}

export class TaskWriteConflictError extends Error {
  constructor(
    readonly taskId: string,
    readonly field: "status" | "revision" | "updatedAt" | "lease" | "premerge",
    readonly expected: string | number,
    readonly actual: string | number,
  ) {
    super(`Task ${taskId} ${field} changed: expected ${expected}, found ${actual}.`);
  }
}

export class DuplicateExternalRefError extends Error {
  constructor(
    readonly provider: string,
    readonly externalKey: string,
  ) {
    super(`External ref ${provider}:${externalKey} is already attached to a task.`);
  }
}

export class DuplicateTaskProposalError extends Error {
  constructor(
    readonly taskId: string,
    readonly duplicateSignature: string,
  ) {
    super(
      `Task proposal duplicates existing non-terminal task ${taskId} with signature ${duplicateSignature}.`,
    );
  }
}

export class ProposalPolicyError extends Error {
  constructor(
    readonly decision: string,
    message: string,
  ) {
    super(message);
  }
}

export class TaskProposalStateError extends Error {
  constructor(
    readonly taskId: string,
    message: string,
  ) {
    super(`Task proposal ${taskId} cannot be changed: ${message}`);
  }
}

export class TaskReadinessError extends Error {
  constructor(readonly missingFields: string[]) {
    super(`Task is missing required execution fields: ${missingFields.join(", ")}.`);
  }
}

export class LeaseNotFoundError extends Error {
  constructor(readonly leaseId: string) {
    super(`Lease ${leaseId} was not found.`);
  }
}

export class LeaseOwnershipError extends Error {
  constructor(readonly leaseId: string) {
    super(`Lease ${leaseId} does not belong to the supplied worker and token.`);
  }
}

export class LeaseExpiredError extends Error {
  constructor(readonly leaseId: string) {
    super(`Lease ${leaseId} has expired.`);
  }
}

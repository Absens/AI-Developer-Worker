import type {
  CodexExecution, CodexRunObserver, CodexRunOptions, CodexRunner, PromptProfile,
  TaskAnalysisDecision, TrackerIssue, ValidationResult,
} from "../../models/types.js";
import { buildFixPrompt, type PromptImageContext } from "../promptBuilder.js";
import type { Observations } from "./observations.js";
import type { Context } from "./registry.js";

export interface Fix {
  context: Context;
  validation: ValidationResult;
  issue: TrackerIssue;
  profile?: PromptProfile;
  analysis?: TaskAnalysisDecision;
  images?: PromptImageContext;
  thread?: string;
  codex: Pick<CodexRunner, "runFix" | "runResume">;
  options?: CodexRunOptions;
  harness?: Observations;
}

/** Called inside the same lease checkpoint and task budget as the original model call. */
export function validationFix(input: Fix) {
  let key: string | undefined;
  const { issue, validation, profile, analysis, images, thread, codex, options, harness } = input;
  return {
    async run(observer?: CodexRunObserver): Promise<CodexExecution> {
      const prepared = await harness?.prepare(input.context, validation);
      key = prepared?.key;
      const prompt = buildFixPrompt(issue, prepared?.text ?? validation.diagnostic, profile, analysis, images);
      const start = Date.now();
      let result: CodexExecution | undefined;
      try {
        result = await (thread ? codex.runResume(thread, prompt, observer, options) : codex.runFix(prompt, observer, options));
        return result;
      } finally {
        if (key) harness?.execution(key, result, Date.now() - start);
      }
    },
    finish(passed: boolean, last: boolean, acceptance?: string): void {
      if (key) harness?.validation(key, passed, last, acceptance);
    },
  };
}

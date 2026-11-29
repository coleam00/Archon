import {
  type AnswerSubmission,
  type AnswerSubmissionInput,
  type AttentionQueueItem,
  type AttentionSnapshotResponse,
  parseSnapshotJson,
  validateAnswerSubmission,
} from './queue-state';

export interface ProcessRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface AnswerCommandResult {
  ok: boolean;
  ref: string;
  choice: string;
  choices?: string[];
  message: string;
  raw?: unknown;
}

export interface ArchonModApi {
  process: {
    run(argv: string[], init?: { cwd?: string; timeoutMs?: number }): Promise<ProcessRunResult>;
  };
}

export function buildSnapshotArgv(binary = 'archon'): string[] {
  return [binary, 'workflow', 'attention', '--all', '--json'];
}

export function buildWatchArgv(afterCursor?: string, binary = 'archon'): string[] {
  const argv = [binary, 'workflow', 'attention', '--all', '--watch', '--protocol', '--json'];
  if (afterCursor && afterCursor.trim().length > 0) {
    argv.push('--after', afterCursor.trim());
  }
  return argv;
}

function normalizeSubmission(
  submissionOrChoice: string | AnswerSubmission,
  text?: string
): AnswerSubmission {
  if (typeof submissionOrChoice !== 'string') {
    return submissionOrChoice;
  }
  const trimmedText = (text ?? '').trim();
  return {
    kind: 'choice',
    choice: submissionOrChoice.trim(),
    ...(trimmedText.length > 0 ? { text: trimmedText } : {}),
  };
}

function answerTargetArgv(item: AttentionQueueItem, binary: string): string[] {
  if (item.run === undefined) {
    return [binary, 'workflow', 'answer', '--ref', item.ref];
  }
  const occ = item.run.occurrence ? ['--occurrence', item.run.occurrence] : [];
  return [binary, 'workflow', 'answer', item.run.id, ...occ];
}

function appendOptionalText(argv: string[], text?: string): string[] {
  const trimmed = (text ?? '').trim();
  if (trimmed.length > 0) {
    argv.push('--text', trimmed);
  }
  argv.push('--json');
  return argv;
}

function buildRespondArgv(
  item: AttentionQueueItem,
  choice: string,
  text: string | undefined,
  binary: string
): string[] {
  if (item.run === undefined) {
    return appendOptionalText(
      [binary, 'workflow', 'answer', '--ref', item.ref, '--choose', choice],
      text
    );
  }
  const occ = item.run.occurrence ? ['--occurrence', item.run.occurrence] : [];
  return appendOptionalText([binary, 'workflow', 'respond', item.run.id, choice, ...occ], text);
}

export function buildAnswerArgv(
  item: AttentionQueueItem,
  submissionOrChoice: string | AnswerSubmission,
  text?: string,
  binary = 'archon'
): string[] {
  const submission = normalizeSubmission(submissionOrChoice, text);
  if (submission.kind === 'message') {
    return [...answerTargetArgv(item, binary), '--text', submission.text, '--json'];
  }
  if (submission.kind === 'choices') {
    const chooseFlags = submission.choices.flatMap(chosen => ['--choose', chosen]);
    return appendOptionalText([...answerTargetArgv(item, binary), ...chooseFlags], submission.text);
  }
  return buildRespondArgv(item, submission.choice.trim(), submission.text, binary);
}

function summaryLabelForSubmission(submission: AnswerSubmission): {
  choice: string;
  choices?: string[];
} {
  switch (submission.kind) {
    case 'message':
      return { choice: 'message' };
    case 'choices':
      return { choice: submission.choices.join(', '), choices: [...submission.choices] };
    case 'choice':
      return { choice: submission.choice };
  }
}

function buildAnswerOutcome(
  ok: boolean,
  ref: string,
  choice: string,
  choices: string[] | undefined,
  message: string,
  raw?: Record<string, unknown>
): AnswerCommandResult {
  return {
    ok,
    ref,
    choice,
    ...(choices === undefined ? {} : { choices }),
    message,
    ...(raw === undefined ? {} : { raw }),
  };
}

function extractParsedError(parsed: Record<string, unknown>, exitCode: number): string {
  if (typeof parsed.message === 'string') return parsed.message;
  if (typeof parsed.error === 'string') return parsed.error;
  return `Command failed with exit code ${exitCode}`;
}

export function parseAnswerResult(
  ref: string,
  choice: string,
  result: ProcessRunResult,
  choices?: string[]
): AnswerCommandResult {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  if (stdout.length > 0) {
    try {
      const parsed = JSON.parse(stdout) as Record<string, unknown>;
      const msg =
        parsed.ok === true
          ? `Recorded '${choice}' for ${ref}.`
          : extractParsedError(parsed, result.exitCode);
      return buildAnswerOutcome(parsed.ok === true, ref, choice, choices, msg, parsed);
    } catch {
      // Fall through to plain text fallback
    }
  }
  if (result.exitCode === 0) {
    return buildAnswerOutcome(true, ref, choice, choices, `Recorded '${choice}' for ${ref}.`);
  }
  const fallbackError = stderr || stdout || `archon exited with code ${result.exitCode}`;
  return buildAnswerOutcome(false, ref, choice, choices, fallbackError);
}

export async function fetchAttentionSnapshot(
  $: ArchonModApi,
  binary = 'archon'
): Promise<AttentionSnapshotResponse> {
  try {
    const res = await $.process.run(buildSnapshotArgv(binary), { timeoutMs: 15_000 });
    if (res.exitCode !== 0 && res.stdout.trim().length === 0) {
      return {
        ok: false,
        error: res.stderr.trim() || `archon exited with code ${res.exitCode}`,
      };
    }
    return parseSnapshotJson(res.stdout);
  } catch (error) {
    return {
      ok: false,
      error: `Failed to run archon CLI: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function submitAttentionAnswer(
  $: ArchonModApi,
  item: AttentionQueueItem,
  choiceOrInput: string | AnswerSubmissionInput,
  text?: string,
  binary = 'archon'
): Promise<AnswerCommandResult> {
  const input: AnswerSubmissionInput =
    typeof choiceOrInput === 'string'
      ? item.kind === 'attention' && item.form === 'message'
        ? { text }
        : { choice: choiceOrInput, text }
      : choiceOrInput;
  const validation = validateAnswerSubmission(item, input);
  if (!validation.ok) {
    return {
      ok: false,
      ref: item.ref,
      choice: input.choice ?? input.choices?.join(', ') ?? '',
      ...(input.choices === undefined ? {} : { choices: [...input.choices] }),
      message: validation.error,
    };
  }
  const label = summaryLabelForSubmission(validation.submission);
  try {
    const argv = buildAnswerArgv(item, validation.submission, undefined, binary);
    const res = await $.process.run(argv, { timeoutMs: 25_000 });
    return parseAnswerResult(item.ref, label.choice, res, label.choices);
  } catch (error) {
    return {
      ok: false,
      ref: item.ref,
      choice: label.choice,
      ...(label.choices === undefined ? {} : { choices: label.choices }),
      message: `Failed to run archon CLI: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

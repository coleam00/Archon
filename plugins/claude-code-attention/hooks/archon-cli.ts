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

export function buildAnswerArgv(
  item: AttentionQueueItem,
  submissionOrChoice: string | AnswerSubmission,
  text?: string,
  binary = 'archon'
): string[] {
  const submission = normalizeSubmission(submissionOrChoice, text);

  if (submission.kind === 'message') {
    const argv =
      item.run !== undefined
        ? [
            binary,
            'workflow',
            'answer',
            item.run.id,
            ...(item.run.occurrence ? ['--occurrence', item.run.occurrence] : []),
          ]
        : [binary, 'workflow', 'answer', '--ref', item.ref];
    argv.push('--text', submission.text, '--json');
    return argv;
  }

  if (submission.kind === 'choices') {
    const argv =
      item.run !== undefined
        ? [
            binary,
            'workflow',
            'answer',
            item.run.id,
            ...(item.run.occurrence ? ['--occurrence', item.run.occurrence] : []),
          ]
        : [binary, 'workflow', 'answer', '--ref', item.ref];
    for (const chosen of submission.choices) {
      argv.push('--choose', chosen);
    }
    if (submission.text) {
      argv.push('--text', submission.text);
    }
    argv.push('--json');
    return argv;
  }

  const trimmedChoice = submission.choice.trim();
  const trimmedText = (submission.text ?? '').trim();

  if (item.run !== undefined) {
    const argv = [binary, 'workflow', 'respond', item.run.id, trimmedChoice];
    if (item.run.occurrence) {
      argv.push('--occurrence', item.run.occurrence);
    }
    if (trimmedText.length > 0) {
      argv.push('--text', trimmedText);
    }
    argv.push('--json');
    return argv;
  }

  const argv = [binary, 'workflow', 'answer', '--ref', item.ref, '--choose', trimmedChoice];
  if (trimmedText.length > 0) {
    argv.push('--text', trimmedText);
  }
  argv.push('--json');
  return argv;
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
      if (parsed.ok === true) {
        return {
          ok: true,
          ref,
          choice,
          ...(choices === undefined ? {} : { choices }),
          message: `Recorded '${choice}' for ${ref}.`,
          raw: parsed,
        };
      }
      const errText =
        typeof parsed.message === 'string'
          ? parsed.message
          : typeof parsed.error === 'string'
            ? parsed.error
            : `Command failed with exit code ${result.exitCode}`;
      return {
        ok: false,
        ref,
        choice,
        ...(choices === undefined ? {} : { choices }),
        message: errText,
        raw: parsed,
      };
    } catch {
      // Fall through to plain text fallback
    }
  }

  if (result.exitCode === 0) {
    return {
      ok: true,
      ref,
      choice,
      ...(choices === undefined ? {} : { choices }),
      message: `Recorded '${choice}' for ${ref}.`,
    };
  }
  return {
    ok: false,
    ref,
    choice,
    ...(choices === undefined ? {} : { choices }),
    message: stderr || stdout || `archon exited with code ${result.exitCode}`,
  };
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

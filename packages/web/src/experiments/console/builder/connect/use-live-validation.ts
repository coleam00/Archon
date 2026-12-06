/**
 * Live validation for the open workflow: after the author pauses editing, the
 * server validates the draft against the project and its issues replace the
 * previous ones. The server is the only validator; the builder keeps no copy of
 * the engine's rules.
 */
import { useEffect, useState } from 'react';
import { toWorkflowDefinition } from '../model';
import type { BuilderWorkflow, Issue } from '../types';
import { validateWorkflow } from '../../skills/workflows';
import { errorToIssues, validationToIssues } from './save-logic';

/** Pause after the last edit before asking the server. */
const VALIDATION_DEBOUNCE_MS = 500;

export function useLiveValidation(
  workflow: BuilderWorkflow | null,
  cwd: string | undefined,
  name: string | undefined
): Issue[] {
  const [issues, setIssues] = useState<Issue[]>([]);

  useEffect(() => {
    if (workflow === null || cwd === undefined || name === undefined) {
      setIssues([]);
      return undefined;
    }
    // An edit supersedes the request in flight: abort it so a slow, older
    // response can never overwrite the issues of a newer draft.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      // The same draft Save sends: the in-YAML name follows the route name.
      const draft = { ...toWorkflowDefinition(workflow), name };
      validateWorkflow(draft, { cwd, signal: controller.signal }).then(
        res => {
          setIssues(validationToIssues(res));
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          setIssues(
            errorToIssues(error, 'validation.unavailable', 'Validation failed (unknown error).')
          );
        }
      );
    }, VALIDATION_DEBOUNCE_MS);
    return (): void => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [workflow, cwd, name]);

  return issues;
}

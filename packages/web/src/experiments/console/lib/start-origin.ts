import type { components } from '@/lib/api.generated';
import { shortRunId as run } from './format';

type RunStartOrigin = NonNullable<components['schemas']['RunStartOrigin']>;

/**
 * Why a binding started a run, for a row whose run has no message: the binding, then its
 * cause, in the CLI runs list's words (`startOriginText`). A trigger named like its binding
 * (pack-generated files) is not repeated.
 */
export function startOriginLabel(origin: RunStartOrigin): string {
  const binding = `binding ${origin.bindingId}`;
  const { cause } = origin;
  if (cause === null) return binding;
  switch (cause.kind) {
    case 'run_ended':
      return `${binding} · after run ${run(cause.runId)} ended`;
    case 'run_failed':
      return `${binding} · after run ${run(cause.runId)} failed`;
    case 'asks_settled':
      return `${binding} · after the asks of run ${run(cause.runId)} settled`;
    case 'run_fired':
      return `${binding} · fired by run ${run(cause.runId)}${cause.node === null ? '' : ` (${cause.node})`}`;
    case 'receipt':
      return cause.sourceInstanceId === origin.bindingId
        ? binding
        : `${binding} · trigger ${cause.sourceInstanceId}`;
  }
}

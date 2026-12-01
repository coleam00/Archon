import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { K } from '../store/keys';
import { useEntity } from '../store/cache';
import { listWorkflows } from '../skills/workflows';
import type { RouteSuggestion } from '../skills/projects';

interface BriefProps {
  suggestion: Extract<RouteSuggestion, { kind: 'agent' }>;
  projectPath: string | undefined;
  projectId: string;
}

function AgentBrief({ suggestion, projectPath, projectId }: BriefProps): ReactElement {
  const { label, workflowNames } = suggestion;
  const { data, error, refetch } = useEntity(
    projectPath === undefined ? 'noop:no-agent-brief-project' : K.workflows(projectPath),
    () => (projectPath === undefined ? Promise.resolve(null) : listWorkflows(projectPath)),
    { revalidateOnSubscribe: true }
  );
  const lastStep = workflowNames.at(-1);
  const returns = data?.workflows.find(w => w.name === lastStep)?.returns;

  return (
    <div className="mt-2 space-y-2 pl-4">
      <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[max-content_1fr]">
        <dt className="text-text-primary">Job</dt>
        <dd>{label}</dd>
        <dt className="text-text-primary">Current workflow inputs</dt>
        <dd>
          {error ? (
            <>
              Couldn’t load workflow definitions.{' '}
              <button type="button" className="underline" onClick={refetch}>
                Retry
              </button>
            </>
          ) : data ? (
            <ul>
              {[...new Set(workflowNames)].map(name => {
                const workflow = data.workflows.find(w => w.name === name);
                const inputs = workflow?.inputs.map(input => input.name).join(', ');
                return (
                  <li key={name}>
                    <code>{name}</code>
                    {' · '}
                    {inputs === undefined
                      ? 'definition unavailable'
                      : inputs || 'no declared inputs'}
                  </li>
                );
              })}
            </ul>
          ) : projectPath === undefined ? (
            'Project path unavailable.'
          ) : (
            'Loading workflow definitions…'
          )}
        </dd>
        <dt className="text-text-primary">Steps</dt>
        <dd>
          <ol className="list-decimal pl-5">
            {workflowNames.map((name, index) => (
              <li key={`${index}-${name}`}>
                <code>{name}</code>
              </li>
            ))}
          </ol>
        </dd>
        <dt className="text-text-primary">Permissions to review</dt>
        <dd>
          Check each step’s tools, credentials and write access. Preserve the approval recorded in
          the last workflow.
        </dd>
        <dt className="text-text-primary">Proposed output</dt>
        <dd>
          {returns ? (
            <>
              Return the output of <code>{returns}</code>, the declared result node of{' '}
              <code>{lastStep}</code>.
            </>
          ) : (
            <>
              Define the result the agent should return from <code>{lastStep}</code>.
            </>
          )}
        </dd>
      </dl>
      <Link
        className="underline"
        to={`/console/builder?project=${encodeURIComponent(projectId)}`}
        target="_blank"
        rel="noreferrer"
      >
        Open workflow builder in a new tab
      </Link>
    </div>
  );
}

export function AgentBriefPreview(props: BriefProps): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer">Preview agent brief</summary>
      {open && <AgentBrief {...props} />}
    </details>
  );
}

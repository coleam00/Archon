/**
 * The GitHub access of one chat turn: what a run by the same person on the same project gets
 * (`resolveRunGithubIdentity`), for as long as the turn lasts.
 */
import {
  GITHUB_TOKEN_KEYS,
  GIT_CREDENTIAL_ENV_KEY,
  RUN_GITHUB_IDENTITY_HANDOFF_ENV,
} from '@archon/paths/github-token-env';
import {
  resolveRunGithubIdentity,
  type WorkflowGithubDeps,
} from '@archon/workflows/run-credential-env';
import { scrubbedGithubEnv } from '@archon/workflows/utils/github-token-policy';
import { holdTurnGitCredential } from './turn-git-credentials';

/** What a turn's env carries for GitHub, and which of its keys hold secrets. */
export interface TurnGithubAccess {
  env: Record<string, string>;
  protectedKeys: readonly string[];
}

/** Resolve the turn's access over the env it is configured with. */
export type ResolveTurnGithubAccess = (
  configuredEnv: Record<string, string>
) => Promise<TurnGithubAccess>;

/** Whose work the turn is, and for which project. */
export interface TurnGithubSubject {
  codebaseId: string | null;
  /** The user a run by the message's sender runs as; undefined when nobody identified them. */
  userId: () => Promise<string | undefined>;
}

/**
 * Answer one chat turn with the GitHub access `subject` has. Its git credential is refused once
 * `turn` has ended, however it ends.
 *
 * Without a GitHub App the turn keeps the host's environment, as a run does there. With one, a
 * turn without a project, or from a sender nobody identified, gets no GitHub login at all:
 * giving it nothing would leave it the host's own.
 */
export async function withTurnGithubAccess<T>(
  deps: WorkflowGithubDeps,
  subject: TurnGithubSubject,
  turn: (githubAccess: ResolveTurnGithubAccess) => Promise<T>
): Promise<T> {
  if (!deps.githubApp?.()) return await turn(async () => ({ env: {}, protectedKeys: [] }));
  const { codebaseId } = subject;
  if (codebaseId === null) return await turn(async () => noGithubAccess());
  const { credential, release } = holdTurnGitCredential(codebaseId);
  try {
    return await turn(async configuredEnv => {
      const [codebase, userId] = await Promise.all([
        deps.store.getCodebase(codebaseId),
        subject.userId(),
      ]);
      if (codebase === null || userId === undefined) return noGithubAccess();
      const identity = await resolveRunGithubIdentity(deps, codebase, userId, configuredEnv, {
        unselectedGitHubGit: 'inherit',
      });
      return handedOn(
        identity.env,
        identity.user === 'none' ? credential : '',
        identity.protectedKeys
      );
    });
  } finally {
    release();
  }
}

const noGithubAccess = (): TurnGithubAccess =>
  handedOn(scrubbedGithubEnv(process.env), '', GITHUB_TOKEN_KEYS);

/**
 * The marker tells an `archon` started from the turn's shell that the tokens are an identity,
 * so it neither replaces them from Archon's env files nor reads one as a PAT beside the App.
 */
function handedOn(
  env: Record<string, string>,
  credential: string,
  protectedKeys: readonly string[]
): TurnGithubAccess {
  return {
    env: {
      ...env,
      [GIT_CREDENTIAL_ENV_KEY]: credential,
      [RUN_GITHUB_IDENTITY_HANDOFF_ENV]: '1',
    },
    protectedKeys: [...protectedKeys, GIT_CREDENTIAL_ENV_KEY],
  };
}

/**
 * The GitHub App token of one forge call in a run or a chat turn, asked of Archon's loopback
 * git credential source (`git-credential-source.ts` in `@archon/core`), which git in the same
 * work asks too. The source alone decides who gets a token for which repository.
 */
import { request } from 'node:http';
import { registerSecret } from '@archon/paths/credential-redaction';
import {
  GIT_CREDENTIAL_PATH,
  gitCredentialAnswerSchema,
  type GitCredentialRequest,
} from '@archon/paths/git-credential-request';
import {
  GIT_CREDENTIAL_ENV_KEY,
  GIT_CREDENTIAL_PORT_ENV,
  GITHUB_APP_REPO_ENV,
  GITHUB_APP_URL_ENV,
} from '@archon/paths/github-token-env';

const TIMEOUT_MS = 15_000;

/** The repository project that work acts for as the GitHub App, and the web root of its GitHub host. */
export interface AppProject {
  project: string;
  url: URL;
}

/**
 * The App project `env` was given, or undefined where the work does not act as the App. A folder
 * project's work is given none, although its git does act as the App.
 */
export function appProjectOf(env: NodeJS.ProcessEnv): AppProject | undefined {
  const project = env[GITHUB_APP_REPO_ENV];
  const url = env[GITHUB_APP_URL_ENV];
  // Archon writes it from a parsed GitHub host, so it is always a URL.
  return project && url ? { project, url: new URL(url) } : undefined;
}

/**
 * A current token for `repository`, or why there is none. `env` must be one the repository
 * under work cannot write to: it names the port the credential is sent to.
 */
export async function appToken(
  { project, url }: AppProject,
  env: NodeJS.ProcessEnv,
  repository: string
): Promise<{ token: string } | { message: string }> {
  const port = Number(env[GIT_CREDENTIAL_PORT_ENV]);
  const credential = env[GIT_CREDENTIAL_ENV_KEY];
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !credential)
    return none(
      repository,
      `${GIT_CREDENTIAL_PORT_ENV} or ${GIT_CREDENTIAL_ENV_KEY} is missing or not valid`
    );
  let status: number | undefined;
  let body: string;
  try {
    ({ status, body } = await post(port, {
      protocol: url.protocol.slice(0, -1),
      host: url.host,
      path: repository,
      project,
      credential,
    }));
  } catch (error) {
    const { code, name } = error as NodeJS.ErrnoException;
    return none(repository, `Archon's credential source did not answer (${code ?? name})`);
  }
  const answer = gitCredentialAnswerSchema.safeParse(parseJson(body)).data;
  if (answer && 'token' in answer) {
    registerSecret(answer.token);
    return { token: answer.token };
  }
  if (answer?.refused === 'outside_reach') {
    const key = answer.project ?? project;
    return {
      message: `${repository} is outside the token reach of ${key}; list it under githubApp.tokenRepositories for ${key} in ~/.archon/config.yaml`,
    };
  }
  // The body is never shown: only its shape is known here, not what it holds.
  return none(
    repository,
    status === 403
      ? "Archon refused this work's credential, which is valid only while its run or chat reply lasts"
      : "Archon's credential source gave none, and the log of the Archon process that serves it has the cause"
  );
}

const none = (repository: string, reason: string): { message: string } => ({
  message: `no GitHub App token for ${repository}: ${reason}`,
});

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * `node:http`, not `fetch`: with `HTTP_PROXY` set, Bun's `fetch` sends even a loopback request,
 * and the credential in it, to the proxy.
 */
function post(
  port: number,
  body: GitCredentialRequest
): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const call = request(
      {
        host: '127.0.0.1',
        port,
        path: GIT_CREDENTIAL_PATH,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      response => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('error', reject);
        response.on('end', () => {
          resolve({ status: response.statusCode, body: text });
        });
      }
    );
    call.on('error', reject);
    call.end(JSON.stringify(body));
  });
}

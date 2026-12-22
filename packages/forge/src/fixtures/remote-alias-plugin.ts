import {
  forgeRequestSchema,
  pluginMetadataSchema,
  type ForgeRequest,
  type ForgeResponse,
} from '../operations';
import { referenceClaim, repoRefSchema, type RepoRef } from '../identity';
import { normalizeHost } from '../plugin-config';

const metadata = pluginMetadataSchema.parse(JSON.parse(process.argv[2] ?? ''));
/** The credential each claim's reads must present: this forge authorizes per host claim. */
const credentials = JSON.parse(process.argv[4] ?? '{}') as Record<string, string>;

/** The repository a read this fixture answers names; its claim decides the credential. */
function readRepo(request: Extract<ForgeRequest, { op: 'repo.labels.list' | 'pr.view' }>): RepoRef {
  if (request.op === 'repo.labels.list') return request.repo;
  return request.selector.kind === 'head' ? request.selector.repo : request.selector.ref.repo;
}

if (process.argv.at(-1) === 'metadata') {
  console.log(JSON.stringify(metadata));
} else {
  const request = forgeRequestSchema.parse(await Bun.stdin.json());
  let response: ForgeResponse;
  if (request.op === 'resolve') {
    response = {
      operationId: request.operationId,
      ok: true,
      result: {
        op: 'resolve',
        value: {
          kind: 'resolved',
          forge: metadata.forge,
          repo: repoRefSchema.parse(JSON.parse(process.argv[3] ?? '')),
          plugin: metadata,
        },
      },
    };
  } else if (request.op !== 'repo.labels.list' && request.op !== 'pr.view') {
    response = {
      operationId: request.operationId,
      ok: false,
      error: { kind: 'unsupported_op', message: 'operation not supported' },
    };
  } else {
    const repo = readRepo(request);
    if (
      process.env.ARCHON_FORGE_TOKEN !==
      credentials[normalizeHost(referenceClaim(repo) ?? repo.host)]
    ) {
      response = {
        operationId: request.operationId,
        ok: false,
        error: { kind: 'authorization', message: 'credential refused' },
      };
    } else if (request.op === 'repo.labels.list') {
      response = {
        operationId: request.operationId,
        ok: true,
        result: { op: 'repo.labels.list', value: { repo: request.repo, labels: [] } },
      };
    } else {
      response = {
        operationId: request.operationId,
        ok: true,
        result: { op: 'pr.view', value: null },
      };
    }
  }
  console.log(JSON.stringify(response));
  process.exitCode = response.ok ? 0 : 1;
}

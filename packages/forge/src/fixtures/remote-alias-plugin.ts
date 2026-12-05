import { forgeRequestSchema, pluginMetadataSchema, type ForgeResponse } from '../operations';
import { repoRefSchema } from '../identity';

const metadata = pluginMetadataSchema.parse(JSON.parse(process.argv[2] ?? ''));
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
  } else if (process.env.ARCHON_FORGE_TOKEN !== 'canonical-secret') {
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
  } else if (request.op === 'pr.view') {
    response = {
      operationId: request.operationId,
      ok: true,
      result: { op: 'pr.view', value: null },
    };
  } else {
    response = {
      operationId: request.operationId,
      ok: false,
      error: { kind: 'unsupported_op', message: 'operation not supported' },
    };
  }
  console.log(JSON.stringify(response));
  process.exitCode = response.ok ? 0 : 1;
}

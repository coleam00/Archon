/** GitHub reads of a pull request's changed files and of one file's text at a commit. */

import { z } from 'zod';
import { prFileSchema, type ForgeRequest, type ForgeResponse } from '@archon/forge/operations';
import type { PrRef } from '@archon/forge';
import { GitHubError, githubRequest, type Fetch } from '@archon/core/github-auth/github-client';
import { githubPages, location } from './api';

const pullSchema = z.object({
  changed_files: z.number().int().nonnegative(),
  head: z.object({ sha: z.string().min(1) }),
});
const pullFileSchema = z.object({
  filename: z.string().min(1),
  previous_filename: z.string().min(1).optional(),
  status: prFileSchema.shape.status,
  patch: z.string().optional(),
});
type PrFile = z.infer<typeof prFileSchema>;
/** A directory answers with its listing, a symlink or submodule with its own `type`. */
const nonFileSchema = z.union([
  z.array(z.unknown()),
  z.object({ type: z.string().refine(type => type !== 'file') }),
]);
const contentsSchema = z.object({
  type: z.literal('file'),
  encoding: z.string(),
  content: z.string(),
});

/**
 * Every file a pull request changes, with the head the list belongs to. A list
 * GitHub truncated, or one read while the head moved, throws rather than answers.
 */
export async function readPullFiles(
  fetchImpl: Fetch,
  token: string,
  ref: PrRef
): Promise<{ head: string; files: PrFile[] }> {
  const { root, path } = location(ref.repo);
  const base = `${root}/repos/${path}/pulls/${String(ref.number)}`;
  const pull = pullSchema.parse(await githubRequest(fetchImpl, token, base));
  const expected = pull.changed_files;
  const rows = await githubPages(fetchImpl, token, `${base}/files`, value =>
    z.array(pullFileSchema).parse(value)
  );
  // GitHub stops listing a pull request's files at 3,000, so a shorter list is a
  // truncated one, not the pull request's change.
  if (rows.length !== expected) {
    throw new GitHubError({
      kind: 'forge_error',
      message: `GitHub listed ${String(rows.length)} of the ${String(expected)} files pull request ${String(ref.number)} changes`,
    });
  }
  // The files endpoint lists the head as it is when each page is read, not a
  // revision, so the list belongs to `head.sha` only if the head did not move.
  const after = pullSchema.parse(await githubRequest(fetchImpl, token, base));
  if (after.head.sha !== pull.head.sha) {
    throw new GitHubError({
      kind: 'forge_error',
      message: `Pull request ${String(ref.number)}'s head moved from ${pull.head.sha} to ${after.head.sha} while its files were read`,
    });
  }
  return {
    head: pull.head.sha,
    files: rows.map(row => ({
      path: row.filename,
      previous_path: row.previous_filename ?? null,
      status: row.status,
      patch: row.patch ?? null,
    })),
  };
}

export async function handleGithubPrFiles(
  request: Extract<ForgeRequest, { op: 'pr.files' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { head, files } = await readPullFiles(fetchImpl, token, request.ref);
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: request.op, value: { ref: request.ref, head_revision: head, files } },
  };
}

export async function handleGithubRepoFile(
  request: Extract<ForgeRequest, { op: 'repo.file' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { root, path } = location(request.repo);
  const file = request.path.split('/').map(encodeURIComponent).join('/');
  const raw = await githubRequest(
    fetchImpl,
    token,
    `${root}/repos/${path}/contents/${file}?ref=${encodeURIComponent(request.revision)}`
  );
  const at = `${request.path} at ${request.revision}`;
  if (nonFileSchema.safeParse(raw).success)
    throw new GitHubError({ kind: 'not_found', message: `${at} is not a file` }, true);
  // Anything else that does not parse is a malformed answer, reported as one.
  const contents = contentsSchema.parse(raw);
  // Above 1 MB the contents API answers with no content rather than a truncated one.
  if (contents.encoding !== 'base64')
    throw new GitHubError({
      kind: 'forge_error',
      message: `${at} is larger than GitHub returns through its contents API`,
    });
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.from(contents.content, 'base64')
    );
  } catch {
    throw new GitHubError({ kind: 'forge_error', message: `${at} is not UTF-8 text` });
  }
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: request.op,
      value: { repo: request.repo, path: request.path, revision: request.revision, text },
    },
  };
}

/**
 * A field declared in the published launch schemas alone is enforced by the route in both
 * media types, with no route change. The schemas module is replaced before the route loads,
 * so the route runs its real validation against published schemas with one more field than
 * the route knows.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { z } from '@hono/zod-openapi';
import * as launchSchemas from './schemas/workflow-run-launch.schemas';

const reviewOptions = z.object({ depth: z.number() }).optional();
const workflowRunLaunchJsonSchema = launchSchemas.workflowRunLaunchJsonSchema.safeExtend({
  reviewOptions,
});
const workflowRunLaunchMultipartSchema = launchSchemas.workflowRunLaunchMultipartSchema.safeExtend({
  reviewOptions: launchSchemas.jsonFormField(reviewOptions),
});
mock.module('./schemas/workflow-run-launch.schemas', () => ({
  ...launchSchemas,
  workflowRunLaunchJsonSchema,
  workflowRunLaunchMultipartSchema,
}));
const { makeApp, MOCK_CONV, mockFindConversationByPlatformId, mockHandleMessage, startsRun } =
  await import('../test/api-workflow-runs-harness');

describe('POST /api/workflows/:name/run with a schema-only field', () => {
  beforeEach(() => {
    mockFindConversationByPlatformId.mockReset();
    mockFindConversationByPlatformId.mockResolvedValue(MOCK_CONV);
    mockHandleMessage.mockReset();
    mockHandleMessage.mockImplementation(startsRun);
  });

  test.each(['json', 'multipart'] as const)('enforces it in a %s body', async mediaType => {
    const { app } = makeApp();
    const launch = async (value: unknown): Promise<number> => {
      const fields = { conversationId: 'web-test-abc', message: 'Go' };
      const form = new FormData();
      for (const [key, field] of Object.entries(fields)) form.set(key, field);
      form.set('reviewOptions', JSON.stringify(value));
      const response = await app.request(
        '/api/workflows/deploy/run',
        mediaType === 'json'
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...fields, reviewOptions: value }),
            }
          : { method: 'POST', body: form }
      );
      return response.status;
    };
    expect(await launch({ depth: 2 })).toBe(200);
    expect(await launch({ depth: 'deep' })).toBe(400);
    expect(mockHandleMessage).toHaveBeenCalledTimes(1);
  });
});

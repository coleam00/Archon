import {
  mockFindConversationByPlatformId,
  mockHandleMessage,
  mockWorkflowStartRefusal,
  realWorkflowStartRefusal,
  mockGetWorkflowRun,
  mockGetCodebase,
  mockFindWorkflowRunsByIdPrefix,
  MOCK_COMPLETED_RUN,
  mockAddMessage,
  mockGenerateAndSetTitle,
  mockArchonHome,
  setMockArchonHome,
  NOW,
  MOCK_CONV,
  makeApp,
} from '../test/api-workflow-runs-harness';
import { removeTempTree } from '@archon/paths/test-utils';
import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import * as fsPromises from 'fs/promises';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import * as auth from '../auth';
import { workflowRunConfigKeys } from '@archon/core/config';
import type { BranchName } from '@archon/git';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import {
  workflowRunLaunchConfigSchema,
  workflowRunLaunchJsonSchema,
  workflowRunLaunchMultipartSchema,
} from './schemas/workflow-run-launch.schemas';

describe('POST /api/conversations/:id/message multipart files', () => {
  beforeEach(() => {
    mockFindConversationByPlatformId.mockReset();
    mockFindConversationByPlatformId.mockResolvedValue(MOCK_CONV);
    mockHandleMessage.mockReset();
    mockAddMessage.mockReset();
  });

  test.each(['text only', 'file then text', 'text then file', 'empty text'] as const)(
    'refuses %s before any attachment or message write or dispatch',
    async kind => {
      const originalHome = mockArchonHome;
      const home = await mkdtemp(join(tmpdir(), 'archon-invalid-message-files-'));
      setMockArchonHome(home);
      const write = spyOn(fsPromises, 'writeFile');
      try {
        const form = new FormData();
        form.set('message', 'Read attachments');
        const file = new File(['details'], 'request.txt', { type: 'text/plain' });
        if (kind === 'file then text') form.append('files', file);
        form.append('files', kind === 'empty text' ? '' : 'request.txt');
        if (kind === 'text then file') form.append('files', file);
        const { app, mockWebAdapter } = makeApp();
        const response = await app.request('/api/conversations/web-test-abc/message', {
          method: 'POST',
          body: form,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'files must contain only file parts' });
        expect(write).not.toHaveBeenCalled();
        expect(await fsPromises.readdir(home)).toEqual([]);
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(mockWebAdapter.setConversationDbId).not.toHaveBeenCalled();
        expect(mockHandleMessage).not.toHaveBeenCalled();
      } finally {
        write.mockRestore();
        setMockArchonHome(originalHome);
        await removeTempTree(home);
      }
    }
  );

  test('refuses six file parts before any attachment or message write or dispatch', async () => {
    const originalHome = mockArchonHome;
    const home = await mkdtemp(join(tmpdir(), 'archon-over-limit-message-files-'));
    setMockArchonHome(home);
    const write = spyOn(fsPromises, 'writeFile');
    try {
      const form = new FormData();
      form.set('message', 'Read attachments');
      for (let index = 0; index < 6; index++) {
        form.append(
          'files',
          new File([`details ${index}`], `request-${index}.txt`, { type: 'text/plain' })
        );
      }
      const { app, mockWebAdapter } = makeApp();
      const response = await app.request('/api/conversations/web-test-abc/message', {
        method: 'POST',
        body: form,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Maximum 5 files per message' });
      expect(write).not.toHaveBeenCalled();
      expect(await fsPromises.readdir(home)).toEqual([]);
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(mockWebAdapter.setConversationDbId).not.toHaveBeenCalled();
      expect(mockHandleMessage).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      setMockArchonHome(originalHome);
      await removeTempTree(home);
    }
  });

  test.each([0, 1, 2, 5])('accepts %i file parts and delivers every attachment', async count => {
    const originalHome = mockArchonHome;
    const home = await mkdtemp(join(tmpdir(), 'archon-valid-message-files-'));
    setMockArchonHome(home);
    const received: { name: string; content: string }[] = [];
    mockHandleMessage.mockImplementation(async (_adapter, _id, _message, context) => {
      for (const file of context.attachedFiles ?? []) {
        received.push({ name: file.name, content: await fsPromises.readFile(file.path, 'utf8') });
      }
    });
    try {
      const form = new FormData();
      form.set('message', 'Read attachments');
      const expected = Array.from({ length: count }, (_, index) => ({
        name: `request-${index}.txt`,
        content: `details ${index}`,
      }));
      for (const file of expected) {
        form.append('files', new File([file.content], file.name, { type: 'text/plain' }));
      }
      const { app } = makeApp();
      const response = await app.request('/api/conversations/web-test-abc/message', {
        method: 'POST',
        body: form,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ accepted: true, status: 'started' });
      expect(mockAddMessage).toHaveBeenCalledTimes(1);
      expect(mockHandleMessage).toHaveBeenCalledTimes(1);
      expect(received).toEqual(expected);
    } finally {
      setMockArchonHome(originalHome);
      await removeTempTree(home);
    }
  });
});

// ---------------------------------------------------------------------------
// Tests: POST /api/workflows/:name/run
// ---------------------------------------------------------------------------

describe('POST /api/workflows/:name/run', () => {
  beforeEach(() => {
    mockGetWorkflowRun.mockReset();
    mockGetWorkflowRun.mockResolvedValue(null);
    mockFindWorkflowRunsByIdPrefix.mockReset();
    mockFindWorkflowRunsByIdPrefix.mockResolvedValue([]);
    mockFindConversationByPlatformId.mockReset();
    mockHandleMessage.mockReset();
    mockWorkflowStartRefusal.mockReset();
    mockWorkflowStartRefusal.mockResolvedValue(undefined);
    mockAddMessage.mockReset();
    mockGenerateAndSetTitle.mockReset();
  });

  test.each(['text', 'mixed', 'too many', 'too large'] as const)(
    'refuses %s multipart files without writing uploads or dispatching',
    async kind => {
      const originalHome = mockArchonHome;
      const home = await mkdtemp(join(tmpdir(), 'archon-invalid-launch-files-'));
      setMockArchonHome(home);
      const write = spyOn(fsPromises, 'writeFile');
      mockFindConversationByPlatformId.mockResolvedValue(null);
      try {
        const form = new FormData();
        form.set('conversationId', 'web-test-abc');
        form.set('message', 'Deploy');
        if (kind === 'text' || kind === 'mixed') form.append('files', 'request.txt');
        if (kind === 'mixed' || kind === 'too many') {
          const count = kind === 'too many' ? 6 : 1;
          for (let index = 0; index < count; index++) {
            form.append(
              'files',
              new File(['details'], `request-${index}.txt`, { type: 'text/plain' })
            );
          }
        }
        if (kind === 'too large') {
          form.append(
            'files',
            new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'large.txt', { type: 'text/plain' })
          );
        }
        const { app } = makeApp();
        const response = await app.request('/api/workflows/deploy/run', {
          method: 'POST',
          body: form,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error:
            kind === 'too many'
              ? 'Maximum 5 files per message'
              : kind === 'too large'
                ? 'File "large.txt" exceeds the 10 MB size limit'
                : 'files must contain only file parts',
        });
        expect(mockHandleMessage).not.toHaveBeenCalled();
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(await fsPromises.readdir(home)).toEqual([]);
      } finally {
        write.mockRestore();
        setMockArchonHome(originalHome);
        await removeTempTree(home);
      }
    }
  );

  test('publishes both launch bodies with transport-specific fields', async () => {
    const { app } = makeApp();
    const response = await app.request('/api/openapi.json');
    expect(response.status).toBe(200);
    const doc = (await response.json()) as ReturnType<typeof app.getOpenAPIDocument>;
    type Schema = NonNullable<NonNullable<typeof doc.components>['schemas']>[string];
    function resolve(schema: Schema | undefined): Exclude<Schema, { $ref: string }> {
      if (!schema) throw new Error('Missing schema');
      if ('$ref' in schema)
        return resolve(doc.components?.schemas?.[schema.$ref.split('/').at(-1) ?? '']);
      return schema;
    }
    const body = doc.paths['/api/workflows/{name}/run']?.post?.requestBody;
    expect(body).toBeDefined();
    if (!body || '$ref' in body) throw new Error('Missing launch request body');
    expect(body.required).toBe(true);
    expect(Object.keys(body.content)).toEqual(['application/json', 'multipart/form-data']);
    const json = resolve(body.content['application/json']?.schema);
    const form = resolve(body.content['multipart/form-data']?.schema);
    for (const schema of [json, form]) {
      expect(schema.required).toEqual(['conversationId', 'message']);
      // An empty message is a valid start, so the published schema sets no minimum.
      expect(resolve(schema.properties?.message).minLength).toBeUndefined();
    }
    expect(resolve(json.properties?.conversationId).pattern).toBeUndefined();
    expect(resolve(form.properties?.conversationId).pattern).toBe('^[\\w-]+$');
    for (const field of ['inputs', 'tiers', 'aliases', 'config']) {
      expect(resolve(json.properties?.[field]).type).toBe('object');
      expect(resolve(form.properties?.[field]).type).toBe('string');
      expect(resolve(form.properties?.[field]).description).toContain('JSON');
    }
    expect(resolve(json.properties?.inputs).additionalProperties).toEqual({ type: 'string' });
    expect(Object.keys(resolve(json.properties?.tiers).properties ?? {})).toEqual([
      'small',
      'medium',
      'large',
    ]);
    const config = resolve(json.properties?.config);
    expect(config.additionalProperties).toBe(false);
    expect(Object.keys(config.properties ?? {}).sort()).toEqual([...workflowRunConfigKeys].sort());
    for (const field of ['layer', 'source', 'docsPath', 'envVars'])
      expect(config.properties).not.toHaveProperty(field);
    expect(resolve(resolve(config.properties?.docs).properties?.path).type).toBe('string');
    expect(resolve(config.properties?.env).additionalProperties).toEqual({ type: 'string' });
    expect(config.not).toEqual({ required: ['assistant', 'defaultAssistant'] });
    expect(json.not).toEqual({ required: ['adopt_run_id', 'supersedes_run_id'] });
    expect(form.not).toEqual({ required: ['adopt_run_id', 'supersedes_run_id'] });
    for (const field of ['adopt_run_id', 'supersedes_run_id']) {
      expect(resolve(json.properties?.[field]).minLength).toBe(1);
      expect(resolve(form.properties?.[field]).minLength).toBe(1);
    }
    const files = resolve(form.properties?.files);
    expect(files.type).toBe('array');
    expect(files.maxItems).toBe(5);
    expect(resolve(files.items)).toMatchObject({ type: 'string', format: 'binary' });
    expect(files.description).toContain('10485760 bytes');
  });

  // The message is data: it must reach the run byte for byte, and no word in it may
  // set `--force` (#4159).
  test.each([
    'Explain what git push --force does',
    'Fix the "login bug"\n\nsteps:\n  1. a',
    "'tis the season",
  ])('hands the orchestrator the message verbatim: %j', async message => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => null);
    mockHandleMessage.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    const response = await app.request('/api/workflows/test-suite/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'web-test-abc', message }),
    });
    expect(response.status).toBe(200);

    expect(mockHandleMessage).toHaveBeenCalledWith(
      expect.anything(),
      'web-test-abc',
      message,
      expect.objectContaining({
        workflowName: 'test-suite',
        isolationHints: { workflowType: 'thread', workflowId: 'web-test-abc' },
      })
    );
  });

  test('accepts a percent-encoded namespaced name and forwards the decoded name', async () => {
    // Regression guard: percent-encoded '/' must be decoded and validate, not raw-route to 400.
    const { isValidWorkflowName, isValidCommandName } = await import(
      '@archon/workflows/command-validation'
    );
    const segmentOk = (seg: string) =>
      !!seg && !seg.startsWith('.') && !seg.includes('\\') && !seg.includes('..');
    // Real namespaced logic: `triage/review` is valid (one subfolder deep).
    (isValidWorkflowName as ReturnType<typeof mock>).mockImplementationOnce((name: string) => {
      if (!name) return false;
      const segments = name.split('/');
      if (segments.length > 2) return false;
      return segments.every(segmentOk);
    });
    // Strict command logic that rejects `/`, so this test goes red if the run
    // route validates with isValidCommandName instead of isValidWorkflowName.
    (isValidCommandName as ReturnType<typeof mock>).mockImplementationOnce(
      (name: string) => segmentOk(name) && !name.includes('/')
    );

    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockAddMessage.mockImplementationOnce(async () => ({
      id: 'msg-1',
      conversation_id: MOCK_CONV.id,
      role: 'user' as const,
      content: 'Run triage',
      metadata: '{}',
      created_at: NOW,
    }));
    mockHandleMessage.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    const response = await app.request('/api/workflows/triage%2Freview/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Run triage' }),
    });
    expect(response.status).toBe(200);

    expect(mockHandleMessage).toHaveBeenCalledWith(
      expect.anything(),
      'web-test-abc',
      'Run triage',
      expect.objectContaining({ workflowName: 'triage/review' })
    );
  });

  test('persists user message to DB when conversation found', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockAddMessage.mockImplementationOnce(async () => ({
      id: 'msg-1',
      conversation_id: MOCK_CONV.id,
      role: 'user' as const,
      content: 'Deploy',
      metadata: '{}',
      created_at: NOW,
    }));
    mockHandleMessage.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    await app.request('/api/workflows/deploy/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Deploy' }),
    });

    expect(mockAddMessage).toHaveBeenCalledWith(
      MOCK_CONV.id,
      'user',
      'Deploy',
      undefined,
      undefined
    );
  });

  test.each([
    ['message', 'message'],
    ['message', 'workflow'],
    ['workflow', 'message'],
    ['workflow', 'workflow'],
  ])(
    'cleanup of %s preserves a concurrent %s upload before its first write',
    async (firstIngress, secondIngress) => {
      const originalHome = mockArchonHome;
      const home = await mkdtemp(join(tmpdir(), 'archon-prewrite-uploads-'));
      setMockArchonHome(home);
      const uploadDir = join(home, 'artifacts', 'uploads', 'web-test-abc');
      const lockManager = new ConversationLockManager();
      const releaseFirst = Promise.withResolvers<void>();
      const secondBeforeWrite = Promise.withResolvers<void>();
      const allowWrite = Promise.withResolvers<void>();
      const waitForIdle = async () => {
        const deadline = Date.now() + 5000;
        while (lockManager.getStats().active > 0 && Date.now() < deadline) {
          await new Promise(resolve => setImmediate(resolve));
        }
        expect(lockManager.getStats().active).toBe(0);
      };
      const originalWriteFile = fsPromises.writeFile;
      let calls = 0;
      const write = spyOn(fsPromises, 'writeFile').mockImplementation(async (...args) => {
        if (dirname(String(args[0])) === uploadDir && ++calls === 2) {
          secondBeforeWrite.resolve();
          await allowWrite.promise;
        }
        return originalWriteFile(...args);
      });
      mockFindConversationByPlatformId.mockResolvedValue(MOCK_CONV);
      mockHandleMessage.mockImplementation(async (_adapter, _id, message) => {
        if (message === 'first') await releaseFirst.promise;
      });
      try {
        const { app } = makeApp(lockManager);
        const send = (ingress: string, message: string) => {
          const form = new FormData();
          form.set('conversationId', 'web-test-abc');
          form.set('message', message);
          form.set('files', new File([message], 'request.txt', { type: 'text/plain' }));
          return app.request(
            ingress === 'message'
              ? '/api/conversations/web-test-abc/message'
              : '/api/workflows/deploy/run',
            { method: 'POST', body: form }
          );
        };
        expect((await send(firstIngress, 'first')).status).toBe(200);
        const second = send(secondIngress, 'second');
        await secondBeforeWrite.promise;
        releaseFirst.resolve();
        await waitForIdle();
        allowWrite.resolve();
        const response = await second;
        expect(response.status).toBe(200);
      } finally {
        releaseFirst.resolve();
        allowWrite.resolve();
        await waitForIdle();
        write.mockRestore();
        setMockArchonHome(originalHome);
        await removeTempTree(home);
      }
    }
  );

  test('message dispatch receives every multipart attachment with its contents', async () => {
    const originalHome = mockArchonHome;
    const home = await mkdtemp(join(tmpdir(), 'archon-message-files-'));
    setMockArchonHome(home);
    const received: { name: string; content: string }[] = [];
    mockFindConversationByPlatformId.mockResolvedValue(null);
    mockHandleMessage.mockImplementationOnce(async (_adapter, _id, _message, context) => {
      for (const file of context.attachedFiles ?? []) {
        received.push({ name: file.name, content: await fsPromises.readFile(file.path, 'utf8') });
      }
    });
    try {
      const form = new FormData();
      form.set('message', 'Read both attachments');
      form.append('files', new File(['first contents'], 'first.txt', { type: 'text/plain' }));
      form.append('files', new File(['second contents'], 'second.txt', { type: 'text/plain' }));
      const { app } = makeApp();
      const response = await app.request('/api/conversations/web-test-abc/message', {
        method: 'POST',
        body: form,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ accepted: true, status: 'started' });
      expect(mockHandleMessage).toHaveBeenCalledTimes(1);
      expect(received).toEqual([
        { name: 'first.txt', content: 'first contents' },
        { name: 'second.txt', content: 'second contents' },
      ]);
      expect(await fsPromises.readdir(join(home, 'artifacts', 'uploads', 'web-test-abc'))).toEqual(
        []
      );
    } finally {
      setMockArchonHome(originalHome);
      await removeTempTree(home);
    }
  });

  test('refuses launch when the chat request cannot be persisted', async () => {
    mockFindConversationByPlatformId.mockResolvedValueOnce(MOCK_CONV);
    mockAddMessage.mockRejectedValueOnce(new Error('history database unavailable'));
    const { app, mockWebAdapter } = makeApp();
    const response = await app.request('/api/workflows/deploy/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Deploy' }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to save workflow request to history' });
    expect(mockHandleMessage).not.toHaveBeenCalled();
    expect(mockGenerateAndSetTitle).not.toHaveBeenCalled();
    expect(mockWebAdapter.setConversationDbId).not.toHaveBeenCalled();
  });

  test.each(['message', 'workflow'])(
    '%s rolls back only this request uploads when history persistence fails',
    async ingress => {
      const originalHome = mockArchonHome;
      const home = await mkdtemp(join(tmpdir(), 'archon-history-failure-'));
      setMockArchonHome(home);
      try {
        const uploadDir = join(home, 'artifacts', 'uploads', 'web-test-abc');
        await mkdir(uploadDir, { recursive: true });
        await writeFile(join(uploadDir, 'existing.txt'), 'another request');
        mockFindConversationByPlatformId.mockResolvedValueOnce(MOCK_CONV);
        mockAddMessage.mockRejectedValueOnce(new Error('history database unavailable'));
        const form = new FormData();
        form.set('conversationId', 'web-test-abc');
        form.set('message', 'Deploy with attachment');
        form.set('files', new File(['details'], 'request.txt', { type: 'text/plain' }));
        const { app } = makeApp();
        const response = await app.request(
          ingress === 'message'
            ? '/api/conversations/web-test-abc/message'
            : '/api/workflows/deploy/run',
          {
            method: 'POST',
            body: form,
          }
        );
        expect(response.status).toBe(500);
        expect(mockAddMessage).toHaveBeenCalledWith(
          MOCK_CONV.id,
          'user',
          'Deploy with attachment',
          { files: [{ name: 'request.txt', mimeType: 'text/plain', size: 7 }] },
          undefined
        );
        expect(mockHandleMessage).not.toHaveBeenCalled();
        expect(await fsPromises.readdir(uploadDir)).toEqual(['existing.txt']);
      } finally {
        setMockArchonHome(originalHome);
        await removeTempTree(home);
      }
    }
  );

  for (const firstIngress of ['message', 'workflow'] as const) {
    for (const queuedIngress of ['message', 'workflow'] as const) {
      test(`preserves queued ${queuedIngress} uploads after ${firstIngress} cleanup`, async () => {
        const originalHome = mockArchonHome;
        const home = await mkdtemp(join(tmpdir(), 'archon-queued-uploads-'));
        setMockArchonHome(home);
        const lockManager = new ConversationLockManager();
        const waitForIdle = async () => {
          const deadline = Date.now() + 5000;
          while (lockManager.getStats().active > 0 && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 1));
          }
          expect(lockManager.getStats().active).toBe(0);
        };
        const releaseFirst = Promise.withResolvers<void>();
        const releaseQueued = Promise.withResolvers<void>();
        const queuedRead = Promise.withResolvers<string>();
        const paths: string[] = [];
        mockFindConversationByPlatformId.mockResolvedValue(MOCK_CONV);
        mockHandleMessage.mockImplementation(async (_adapter, _id, message, context) => {
          const file = context.attachedFiles?.[0];
          if (!file) throw new Error('Expected an attachment');
          paths.push(file.path);
          if (message === 'first') {
            await releaseFirst.promise;
          } else {
            try {
              queuedRead.resolve(await fsPromises.readFile(file.path, 'utf8'));
            } catch (error) {
              queuedRead.reject(error);
            }
            await releaseQueued.promise;
          }
        });
        try {
          const { app } = makeApp(lockManager);
          const send = (ingress: 'message' | 'workflow', message: string) => {
            const form = new FormData();
            form.set('conversationId', 'web-test-abc');
            form.set('message', message);
            form.set('files', new File([message], 'request.txt', { type: 'text/plain' }));
            return app.request(
              ingress === 'message'
                ? '/api/conversations/web-test-abc/message'
                : '/api/workflows/deploy/run',
              { method: 'POST', body: form }
            );
          };
          const first = await send(firstIngress, 'first');
          expect(await first.json()).toMatchObject({ accepted: true, status: 'started' });
          const queued = await send(queuedIngress, 'queued');
          expect(await queued.json()).toMatchObject({
            accepted: true,
            status: 'queued-conversation',
          });
          const uploadDir = join(home, 'artifacts', 'uploads', 'web-test-abc');
          expect(await fsPromises.readdir(uploadDir)).toHaveLength(2);
          releaseFirst.resolve();
          expect(await queuedRead.promise).toBe('queued');
          expect(paths).toHaveLength(2);
          expect(await Bun.file(paths[0] ?? '').exists()).toBe(false);
          expect(await fsPromises.readdir(uploadDir)).toHaveLength(1);
          releaseQueued.resolve();
          await waitForIdle();
          expect(await fsPromises.readdir(uploadDir)).toEqual([]);
        } finally {
          releaseFirst.resolve();
          releaseQueued.resolve();
          await waitForIdle();
          setMockArchonHome(originalHome);
          await removeTempTree(home);
        }
      });
    }
  }

  test('fires title generation for conversations without title', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => ({
      ...MOCK_CONV,
      title: null,
    }));
    mockAddMessage.mockImplementationOnce(async () => ({
      id: 'msg-1',
      conversation_id: MOCK_CONV.id,
      role: 'user' as const,
      content: 'Deploy',
      metadata: '{}',
      created_at: NOW,
    }));
    mockHandleMessage.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    await app.request('/api/workflows/deploy/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Deploy' }),
    });

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockGenerateAndSetTitle).toHaveBeenCalledWith(
      MOCK_CONV.id,
      'Deploy',
      { provider: 'claude', options: {} },
      expect.any(String),
      undefined,
      'deploy'
    );
  });

  test('returns 400 when conversationId is missing', async () => {
    const { app } = makeApp();
    const response = await app.request('/api/workflows/deploy/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Deploy to staging' }),
    });
    expect(response.status).toBe(400);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('conversationId');
  });

  test('returns 400 when message is missing', async () => {
    const { app } = makeApp();
    const response = await app.request('/api/workflows/deploy/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'web-test-abc' }),
    });
    expect(response.status).toBe(400);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('message');
  });

  test.each(['json', 'multipart'] as const)(
    'starts a %s run from inputs and an empty message, recording no empty chat message',
    async transport => {
      mockFindConversationByPlatformId.mockImplementationOnce(async () => ({
        ...MOCK_CONV,
        title: null,
      }));
      mockHandleMessage.mockImplementationOnce(async () => {});
      const fields = { conversationId: 'web-test-abc', message: '' };
      const inputs = { issue: '5608' };
      const form = new FormData();
      for (const [key, value] of Object.entries(fields)) form.append(key, value);
      form.append('inputs', JSON.stringify(inputs));

      const { app, mockWebAdapter } = makeApp();
      const response = await app.request(
        '/api/workflows/fix-issue/run',
        transport === 'json'
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...fields, inputs }),
            }
          : { method: 'POST', body: form }
      );
      expect(response.status).toBe(200);

      expect(mockHandleMessage).toHaveBeenCalledWith(
        expect.anything(),
        'web-test-abc',
        '',
        expect.objectContaining({ workflowInputs: inputs })
      );
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(mockGenerateAndSetTitle).not.toHaveBeenCalled();
      expect(mockWebAdapter.setConversationDbId).toHaveBeenCalledWith('web-test-abc', MOCK_CONV.id);
    }
  );

  test.each(['json', 'multipart'] as const)(
    'answers a %s start the engine refuses with its reason, writing and dispatching nothing',
    async transport => {
      const originalHome = mockArchonHome;
      const home = await mkdtemp(join(tmpdir(), 'archon-refused-launch-'));
      setMockArchonHome(home);
      try {
        const reason = "This workflow requires input 'issue', and none was supplied.";
        mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
        mockWorkflowStartRefusal.mockResolvedValueOnce(reason);
        const fields = { conversationId: 'web-test-abc', message: 'Fix it' };
        const inputs = { base: 'dev' };
        const form = new FormData();
        for (const [key, value] of Object.entries(fields)) form.append(key, value);
        form.append('inputs', JSON.stringify(inputs));
        form.append('files', new File(['details'], 'request.txt', { type: 'text/plain' }));

        const { app, mockWebAdapter } = makeApp();
        const response = await app.request(
          '/api/workflows/fix-issue/run',
          transport === 'json'
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...fields, inputs }),
              }
            : { method: 'POST', body: form }
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: reason });
        // The engine judges the conversation's own project, name and inputs.
        expect(mockWorkflowStartRefusal).toHaveBeenCalledWith(
          expect.objectContaining({
            conversation: MOCK_CONV,
            workflowName: 'fix-issue',
            inputs,
            actor: { kind: 'operator' },
          })
        );
        expect(mockHandleMessage).not.toHaveBeenCalled();
        expect(mockAddMessage).not.toHaveBeenCalled();
        expect(mockGenerateAndSetTitle).not.toHaveBeenCalled();
        expect(mockWebAdapter.setConversationDbId).not.toHaveBeenCalled();
        expect(await fsPromises.readdir(home)).toEqual([]);
      } finally {
        setMockArchonHome(originalHome);
        await removeTempTree(home);
      }
    }
  );

  // The engine refuses a declared adoption beside the conversation's open runs (#6678); it can
  // only do that when the route hands it the resolved declaration before writing anything.
  test.each([
    { mode: 'adopt' as const, field: 'adopt_run_id' },
    { mode: 'supersede' as const, field: 'supersedes_run_id' },
  ])(
    'answers a declared $mode the engine refuses, writing and dispatching nothing',
    async ({ mode, field }) => {
      const reason = `Cannot ${mode} run 'run-1-full': this conversation already continues run 'x'.`;
      mockFindConversationByPlatformId.mockImplementationOnce(async () => ({
        ...MOCK_CONV,
        codebase_id: 'cb-uuid-1',
      }));
      mockFindWorkflowRunsByIdPrefix.mockImplementationOnce(async ref => [
        { ...MOCK_COMPLETED_RUN, id: ref + '-full' },
      ]);
      // The engine refuses only what it is told: a route that drops the declaration is admitted.
      mockWorkflowStartRefusal.mockImplementationOnce(async start =>
        start.declaredContinuation?.stamp.mode === mode &&
        start.declaredContinuation.run.id === 'run-1-full'
          ? reason
          : undefined
      );
      mockHandleMessage.mockImplementationOnce(async () => {});

      const { app, mockWebAdapter } = makeApp();
      const response = await app.request('/api/workflows/fix-issue/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Go', [field]: 'run-1' }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: reason });
      expect(mockHandleMessage).not.toHaveBeenCalled();
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(mockWebAdapter.setConversationDbId).not.toHaveBeenCalled();
    }
  );

  // The route has no start rule of its own: the engine admits this start, so it is dispatched.
  test('dispatches a run with neither a message nor inputs', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockHandleMessage.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    const response = await app.request('/api/workflows/nightly/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'web-test-abc', message: '' }),
    });
    expect(response.status).toBe(200);
    expect(mockHandleMessage).toHaveBeenCalledWith(
      expect.anything(),
      'web-test-abc',
      '',
      expect.objectContaining({ workflowName: 'nightly' })
    );
  });

  test('returns 400 when isValidWorkflowName rejects the name', async () => {
    const { isValidWorkflowName } = await import('@archon/workflows/command-validation');
    (isValidWorkflowName as ReturnType<typeof mock>).mockReturnValueOnce(false);

    const { app } = makeApp();
    const response = await app.request('/api/workflows/.hidden/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Test' }),
    });
    expect(response.status).toBe(400);

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('Invalid workflow name');
  });

  test.each([
    'null',
    '[]',
    '[{"conversationId":"web-test-abc","message":"Go"}]',
    '"Go"',
    '42',
    'true',
    'false',
  ])('returns 400 for non-object JSON body %s before writes or dispatch', async body => {
    const write = spyOn(fsPromises, 'writeFile');
    try {
      const { app } = makeApp();
      const response = await app.request('/api/workflows/deploy/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      expect(response.status).toBe(400);
      expect(response.headers.get('Content-Type')).toContain('application/json');
      expect(await response.json()).toEqual({ error: 'Request body must be a JSON object' });
      expect(mockFindConversationByPlatformId).not.toHaveBeenCalled();
      expect(mockHandleMessage).not.toHaveBeenCalled();
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  test('returns 400 for malformed JSON body', async () => {
    const { app } = makeApp();
    const response = await app.request('/api/workflows/deploy/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not valid json {{{',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid JSON in request body' });
  });

  // -------------------------------------------------------------------------
  // Declared inputs (#2554)
  // -------------------------------------------------------------------------

  test('forwards a JSON `inputs` map on the context, never in the message text', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockAddMessage.mockImplementationOnce(async () => ({
      id: 'msg-1',
      conversation_id: MOCK_CONV.id,
      role: 'user' as const,
      content: 'Review it',
      metadata: '{}',
      created_at: NOW,
    }));
    mockHandleMessage.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    const response = await app.request('/api/workflows/review-block/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId: 'web-test-abc',
        message: 'Review it',
        inputs: { diff: 'D1', style: 'terse' },
      }),
    });
    expect(response.status).toBe(200);

    expect(mockHandleMessage).toHaveBeenCalledWith(
      expect.anything(),
      'web-test-abc',
      // The message is untouched — a supplied value must never be confusable
      // with $ARGUMENTS, and this route must not invent a chat grammar.
      'Review it',
      expect.objectContaining({ workflowInputs: { diff: 'D1', style: 'terse' } })
    );
  });

  test('omits workflowInputs entirely when no inputs are supplied', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockAddMessage.mockImplementationOnce(async () => ({
      id: 'msg-1',
      conversation_id: MOCK_CONV.id,
      role: 'user' as const,
      content: 'Go',
      metadata: '{}',
      created_at: NOW,
    }));
    mockHandleMessage.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    await app.request('/api/workflows/deploy/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Go' }),
    });

    const ctx = mockHandleMessage.mock.calls[0]?.[3];
    expect(ctx).not.toHaveProperty('workflowInputs');
  });

  test('returns 400 when `inputs` is not an object of strings', async () => {
    const { app } = makeApp();
    for (const inputs of [['a'], 'nope', { diff: 5 }, { diff: null }]) {
      const response = await app.request('/api/workflows/deploy/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Go', inputs }),
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe(
        typeof inputs === 'object' && !Array.isArray(inputs)
          ? "inputs value for 'diff' must be a string"
          : 'inputs must be an object mapping input names to strings'
      );
    }
    expect(mockHandleMessage).not.toHaveBeenCalled();
  });

  test('treats an explicit empty `inputs` object as nothing supplied', async () => {
    // `{}` is valid, not an error — it means "take every declared default", so the
    // context must carry no workflowInputs rather than an empty map.
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockAddMessage.mockImplementationOnce(async () => ({
      id: 'msg-1',
      conversation_id: MOCK_CONV.id,
      role: 'user' as const,
      content: 'Go',
      metadata: '{}',
      created_at: NOW,
    }));
    mockHandleMessage.mockImplementationOnce(async () => {});

    const { app } = makeApp();
    const response = await app.request('/api/workflows/deploy/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Go', inputs: {} }),
    });
    expect(response.status).toBe(200);

    const ctx = mockHandleMessage.mock.calls[0]?.[3];
    expect(ctx).not.toHaveProperty('workflowInputs');
  });

  test('accepts a multipart `inputs` field carrying the map JSON-encoded', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockAddMessage.mockImplementationOnce(async () => ({
      id: 'msg-1',
      conversation_id: MOCK_CONV.id,
      role: 'user' as const,
      content: 'Review it',
      metadata: '{}',
      created_at: NOW,
    }));
    mockHandleMessage.mockImplementationOnce(async () => {});

    const form = new FormData();
    form.append('conversationId', 'web-test-abc');
    form.append('message', 'Review it');
    form.append('inputs', JSON.stringify({ diff: 'D1' }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/review-block/run', {
      method: 'POST',
      body: form,
    });
    expect(response.status).toBe(200);

    expect(mockHandleMessage).toHaveBeenCalledWith(
      expect.anything(),
      'web-test-abc',
      'Review it',
      expect.objectContaining({ workflowInputs: { diff: 'D1' } })
    );
  });

  test('returns 400 for a malformed multipart `inputs` field rather than dropping it', async () => {
    const form = new FormData();
    form.append('conversationId', 'web-test-abc');
    form.append('message', 'Review it');
    form.append('inputs', 'not json {{{');

    const { app } = makeApp();
    const response = await app.request('/api/workflows/review-block/run', {
      method: 'POST',
      body: form,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'inputs must be a JSON-encoded object of string values',
    });
    expect(mockHandleMessage).not.toHaveBeenCalled();
  });

  test('forwards sparse JSON tier and alias bindings as structured context', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockHandleMessage.mockImplementationOnce(async () => {});
    const { app } = makeApp();
    const response = await app.request('/api/workflows/bench/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId: 'web-test-abc',
        message: 'Go',
        tiers: { large: 'openai/gpt-5.6' },
        aliases: { '@planner': 'codex/gpt-5.6-sol' },
      }),
    });

    expect(response.status).toBe(200);
    expect(mockHandleMessage).toHaveBeenCalledWith(
      expect.anything(),
      'web-test-abc',
      'Go',
      expect.objectContaining({
        workflowModelOverrides: {
          tiers: { large: 'openai/gpt-5.6' },
          aliases: { '@planner': 'codex/gpt-5.6-sol' },
        },
      })
    );
  });

  test('accepts multipart tier and alias maps as JSON object fields', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockHandleMessage.mockImplementationOnce(async () => {});
    const form = new FormData();
    form.append('conversationId', 'web-test-abc');
    form.append('message', 'Go');
    form.append('tiers', JSON.stringify({ large: 'openai/gpt-5.6' }));
    form.append('aliases', JSON.stringify({ '@planner': 'codex/gpt-5.6-sol' }));

    const { app } = makeApp();
    const response = await app.request('/api/workflows/bench/run', {
      method: 'POST',
      body: form,
    });

    expect(response.status).toBe(200);
    const context = mockHandleMessage.mock.calls[0]?.[3];
    expect(context?.workflowModelOverrides).toEqual({
      tiers: { large: 'openai/gpt-5.6' },
      aliases: { '@planner': 'codex/gpt-5.6-sol' },
    });
  });

  test('rejects malformed model binding maps before dispatch', async () => {
    const { app } = makeApp();
    for (const payload of [
      { tiers: { tiny: 'x' } },
      { tiers: { large: 5 } },
      { aliases: { planner: 'x' } },
      { aliases: ['@planner=x'] },
    ]) {
      const response = await app.request('/api/workflows/bench/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Go', ...payload }),
      });
      expect(response.status).toBe(400);
    }
    expect(mockHandleMessage).not.toHaveBeenCalled();
  });

  for (const assistantField of ['assistant', 'defaultAssistant'] as const) {
    test.each(['json', 'multipart'])(
      `forwards schema-valid %s config using ${assistantField}`,
      async transport => {
        mockFindConversationByPlatformId.mockResolvedValue(null);
        mockHandleMessage.mockResolvedValue(undefined);
        const config = {
          [assistantField]: 'pi',
          assistants: { pi: {} },
          tiers: { small: { provider: 'pi', model: 'minimax/MiniMax-M3' } },
          aliases: { '@planner': { provider: 'pi', model: 'minimax/MiniMax-M3' } },
          docs: { path: 'handbook' },
          env: { BENCH_TOKEN: 'test-token' },
          workflows: { autoResumeOnQuotaReset: false },
        };
        expect(Object.keys(config).sort()).toEqual(
          workflowRunConfigKeys
            .filter(
              key => key !== (assistantField === 'assistant' ? 'defaultAssistant' : 'assistant')
            )
            .sort()
        );
        const payload = {
          conversationId: 'web-test-abc',
          message: 'Go',
          inputs: { diff: 'D1' },
          tiers: { large: 'pi/minimax/MiniMax-M3' },
          aliases: { '@reviewer': 'pi/minimax/MiniMax-M3' },
          config,
        };
        workflowRunLaunchJsonSchema.parse(payload);
        const { app } = makeApp();
        let response: Response;
        if (transport === 'json') {
          response = await app.request('/api/workflows/bench/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
        } else {
          const fields = {
            ...payload,
            inputs: JSON.stringify(payload.inputs),
            tiers: JSON.stringify(payload.tiers),
            aliases: JSON.stringify(payload.aliases),
            config: JSON.stringify(config),
          };
          workflowRunLaunchMultipartSchema.parse(fields);
          const form = new FormData();
          for (const [name, value] of Object.entries(fields)) form.set(name, value);
          response = await app.request('/api/workflows/bench/run', { method: 'POST', body: form });
        }
        expect(response.status).toBe(200);
        expect(mockHandleMessage.mock.calls[0]?.[3]).toMatchObject({
          workflowInputs: payload.inputs,
          workflowModelOverrides: { tiers: payload.tiers, aliases: payload.aliases },
        });
        expect(mockHandleMessage.mock.calls[0]?.[3]?.workflowRunConfig).toEqual({
          source: { kind: 'http', label: 'inline' },
          layer: {
            assistant: 'pi',
            assistants: config.assistants,
            tiers: config.tiers,
            aliases: config.aliases,
            docsPath: 'handbook',
            envVars: config.env,
            workflows: config.workflows,
          },
        });
      }
    );
  }

  test.each([
    [{ docsPath: 'handbook' }, "Unknown run config key 'docsPath'"],
    [{ envVars: { TOKEN: 'test' } }, "Unknown run config key 'envVars'"],
    [{ layer: {} }, "Unknown run config key 'layer'"],
    [{ docs: { unexpected: true } }, "Unknown run config key 'docs.unexpected'"],
    [{ env: { TOKEN: 7 } }, "Invalid run config at 'envVars.TOKEN'"],
    [{ tiers: { small: 'pi/model' } }, "Invalid run config at 'tiers.small'"],
  ])('raw config schema and parser refuse %j', async (config, error) => {
    expect(workflowRunLaunchConfigSchema.safeParse(config).success).toBe(false);
    const { app } = makeApp();
    for (const transport of ['json', 'multipart']) {
      const form = new FormData();
      form.set('conversationId', 'web-test-abc');
      form.set('message', 'Go');
      form.set('config', JSON.stringify(config));
      const response = await app.request(
        '/api/workflows/bench/run',
        transport === 'json'
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Go', config }),
            }
          : { method: 'POST', body: form }
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: expect.stringContaining(error) });
    }
    expect(mockFindConversationByPlatformId).not.toHaveBeenCalled();
    expect(mockHandleMessage).not.toHaveBeenCalled();
  });

  test('rejects caller-supplied server paths and ineffective config before dispatch', async () => {
    const { app } = makeApp();
    const invalidConfigs = [
      [{ configPath: '/etc/passwd' }, 'configPath is not supported'],
      [{ config: null }, "Invalid run config at 'document'"],
      [{ config: { paths: { worktrees: '/tmp/other' } } }, "Unknown run config key 'paths'"],
      [{ config: { unknown: true } }, "Unknown run config key 'unknown'"],
      [
        { config: { assistant: 'pi', defaultAssistant: 'pi' } },
        "Run config cannot set both 'assistant' and 'defaultAssistant'; use one spelling.",
      ],
    ] as const;
    for (const [payload, expectedError] of invalidConfigs) {
      const response = await app.request('/api/workflows/bench/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Go', ...payload }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining(expectedError),
      });
    }
    for (const [payload, expectedError] of invalidConfigs) {
      const form = new FormData();
      form.append('conversationId', 'web-test-abc');
      form.append('message', 'Go');
      if ('configPath' in payload) form.append('configPath', payload.configPath);
      if ('config' in payload) form.append('config', JSON.stringify(payload.config));
      const response = await app.request('/api/workflows/bench/run', {
        method: 'POST',
        body: form,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining(expectedError),
      });
    }
    expect(mockHandleMessage).not.toHaveBeenCalled();
  });

  test('forwards one JSON continuation run id and refuses an invalid declaration', async () => {
    mockFindConversationByPlatformId.mockResolvedValue({ ...MOCK_CONV, codebase_id: 'cb-uuid-1' });
    mockGetWorkflowRun.mockImplementation(async () => null);
    mockFindWorkflowRunsByIdPrefix.mockImplementation(async ref => [
      { ...MOCK_COMPLETED_RUN, id: ref + '-full' },
    ]);
    mockHandleMessage.mockImplementation(async () => {});
    const { app } = makeApp();
    const run = async (extra: Record<string, unknown>): Promise<Response> =>
      app.request('/api/workflows/deploy/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'web-test-abc', message: 'Go', ...extra }),
      });

    expect((await run({ adopt_run_id: 'run-1' })).status).toBe(200);
    expect((await run({ supersedes_run_id: 'run-2' })).status).toBe(200);
    expect(mockFindWorkflowRunsByIdPrefix.mock.calls).toEqual([
      ['run-1', 'cb-uuid-1'],
      ['run-2', 'cb-uuid-1'],
    ]);
    const [adoptCtx, supersedeCtx] = mockHandleMessage.mock.calls.map(call => call[3]);
    expect(adoptCtx).toMatchObject({ workflowAdoptRunId: 'run-1-full' });
    expect(adoptCtx).not.toHaveProperty('workflowSupersedesRunId');
    expect(supersedeCtx).toMatchObject({ workflowSupersedesRunId: 'run-2-full' });
    expect(supersedeCtx).not.toHaveProperty('workflowAdoptRunId');

    mockHandleMessage.mockClear();
    mockAddMessage.mockClear();
    for (const matches of [
      [],
      [
        { ...MOCK_COMPLETED_RUN, id: 'candidate-one' },
        { ...MOCK_COMPLETED_RUN, id: 'candidate-two' },
      ],
      [{ ...MOCK_COMPLETED_RUN, id: 'live-run', status: 'running' as const }],
    ]) {
      mockFindWorkflowRunsByIdPrefix.mockResolvedValue(matches);
      const response = await run({ supersedes_run_id: 'prefix' });
      expect(response.status).toBe(400);
      const { error } = (await response.json()) as { error: string };
      if (matches[0]?.status === 'running') {
        expect(error).toBe("Cannot supersede run 'live-run': it is still running.");
      }
      for (const id of matches.length > 1
        ? matches.map(row => row.id)
        : [matches[0]?.id ?? 'prefix']) {
        expect(error).toContain(id);
      }
    }
    expect(mockAddMessage).not.toHaveBeenCalled();
    expect(mockHandleMessage).not.toHaveBeenCalled();
    for (const [extra, error] of [
      [{ adopt_run_id: '' }, 'adopt_run_id must be a non-empty run id'],
      [{ supersedes_run_id: 7 }, 'supersedes_run_id must be a non-empty run id'],
      [
        { adopt_run_id: 'run-1', supersedes_run_id: 'run-2' },
        'adopt_run_id and supersedes_run_id are mutually exclusive',
      ],
    ] as const) {
      const response = await run(extra);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe(error);
    }
    expect(mockHandleMessage).not.toHaveBeenCalled();
  });
  test('continuation admission distinguishes missing scope, full IDs and backend failures', async () => {
    const fullId = '12345678-1234-1234-1234-123456789abc';
    mockFindConversationByPlatformId.mockResolvedValue(MOCK_CONV);
    const { app } = makeApp();
    const run = (id: string) =>
      app.request('/api/workflows/deploy/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: 'web-test-abc',
          message: 'Go',
          supersedes_run_id: id,
        }),
      });
    const missingScope = await run('12345678');
    expect(missingScope.status).toBe(400);
    expect(await missingScope.json()).toEqual({
      error: expect.stringContaining("prefix '12345678' without a selected project"),
    });
    expect(mockFindWorkflowRunsByIdPrefix).not.toHaveBeenCalled();
    expect(mockGetWorkflowRun).not.toHaveBeenCalled();
    const unknown = await run(fullId);
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({
      error: `Cannot supersede: no workflow run '${fullId}' exists.`,
    });
    expect(mockAddMessage).not.toHaveBeenCalled();
    expect(mockHandleMessage).not.toHaveBeenCalled();
    mockGetWorkflowRun.mockResolvedValue({ ...MOCK_COMPLETED_RUN, id: fullId });
    expect((await run(fullId)).status).toBe(200);
    expect(mockHandleMessage.mock.calls[0][3]).toMatchObject({ workflowSupersedesRunId: fullId });
    mockHandleMessage.mockClear();
    mockAddMessage.mockClear();
    mockGetWorkflowRun.mockRejectedValue(new Error('backend unavailable'));
    const failed = await run(fullId);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: 'Failed to resolve workflow continuation' });
    expect(mockAddMessage).not.toHaveBeenCalled();
    expect(mockHandleMessage).not.toHaveBeenCalled();
  });

  test('authorization refuses before querying a continuation target', async () => {
    const enforced = spyOn(auth, 'isConversationOwnershipEnforced').mockReturnValue(true);
    try {
      const { app } = makeApp();
      const response = await app.request('/api/workflows/deploy/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: 'web-test-abc',
          message: 'Go',
          supersedes_run_id: '12345678',
        }),
      });
      expect(response.status).toBe(401);
      expect(mockFindWorkflowRunsByIdPrefix).not.toHaveBeenCalled();
      expect(mockGetWorkflowRun).not.toHaveBeenCalled();
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(mockHandleMessage).not.toHaveBeenCalled();
    } finally {
      enforced.mockRestore();
    }
  });

  test('invalid target never enters a busy conversation queue', async () => {
    mockFindConversationByPlatformId.mockResolvedValue({ ...MOCK_CONV, codebase_id: 'cb-uuid-1' });
    const lock = new ConversationLockManager();
    const release = Promise.withResolvers<void>();
    await lock.acquireLock('web-test-abc', () => release.promise);
    try {
      const { app } = makeApp(lock);
      const response = await app.request('/api/workflows/deploy/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: 'web-test-abc',
          message: 'Go',
          supersedes_run_id: 'unknown',
        }),
      });
      expect(response.status).toBe(400);
      expect(lock.getStats()).toMatchObject({ active: 1, queuedTotal: 0 });
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(mockHandleMessage).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
  });

  test('refuses at launch when the real adopted branch lacks the selected workflow', async () => {
    const adoptedRunId = '0b1ee8da-1111-2222-3333-444455556666';
    const repo = await mkdtemp(join(tmpdir(), 'archon-adoption-missing-workflow-'));
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
        cwd: repo,
      });
    };
    const workflowFile = join(repo, '.archon', 'workflows', 'deploy.yaml');
    const discovery = require('@archon/workflows/workflow-discovery')
      .discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    const adoption = await import('@archon/core/operations/workflow-adoption');
    const resolve = spyOn(adoption, 'resolveWorkflowAdoption').mockResolvedValue({
      adoptedRun: { ...MOCK_COMPLETED_RUN, id: adoptedRunId, codebase_id: 'cb-uuid-1' },
      lane: {
        kind: 'checkout-branch',
        taskBranch: { kind: 'existing', branch: 'adopted' as BranchName },
      },
    });
    try {
      await mkdir(dirname(workflowFile), { recursive: true });
      await writeFile(workflowFile, 'name: deploy\nnodes:\n  - id: plan\n    bash: echo plan\n');
      git('init', '-q', '-b', 'main');
      git('add', '.');
      git('commit', '-q', '-m', 'checkout defines the workflow');
      git('checkout', '-q', '--orphan', 'adopted');
      await rm(workflowFile);
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'adopted branch lacks the workflow');
      git('checkout', '-q', 'main');
      discovery.mockImplementation(async (cwd: string) => ({
        workflows: cwd === repo ? [makeTestWorkflowWithSource({ name: 'deploy' })] : [],
        errors: [],
      }));
      mockFindConversationByPlatformId.mockResolvedValue({
        ...MOCK_CONV,
        codebase_id: 'cb-uuid-1',
        cwd: repo,
      });
      mockGetCodebase.mockResolvedValue({
        id: 'cb-uuid-1',
        name: 'test-repo',
        kind: 'repo',
        default_cwd: repo,
      });
      mockGetWorkflowRun.mockResolvedValue({
        ...MOCK_COMPLETED_RUN,
        id: adoptedRunId,
        codebase_id: 'cb-uuid-1',
      });
      mockWorkflowStartRefusal.mockImplementation(realWorkflowStartRefusal);
      const { app } = makeApp();

      const response = await app.request('/api/workflows/deploy/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: 'web-test-abc',
          message: 'Continue',
          adopt_run_id: adoptedRunId,
        }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining("does not define workflow 'deploy'"),
      });
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(mockHandleMessage).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
      discovery.mockImplementation(async () => ({ workflows: [], errors: [] }));
      mockGetCodebase.mockResolvedValue(null);
      await removeTempTree(repo);
    }
  });

  test('refuses at launch when the adopted branch definition gains a required input', async () => {
    const adoptedRunId = '0b1ee8da-1111-2222-3333-444455556666';
    const repo = await mkdtemp(join(tmpdir(), 'archon-adoption-required-input-'));
    const home = await mkdtemp(join(tmpdir(), 'archon-adoption-required-input-home-'));
    const originalHome = mockArchonHome;
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
        cwd: repo,
      });
    };
    const workflowFile = join(repo, '.archon', 'workflows', 'deploy.yaml');
    const discovery = require('@archon/workflows/workflow-discovery')
      .discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    const adoption = await import('@archon/core/operations/workflow-adoption');
    const resolve = spyOn(adoption, 'resolveWorkflowAdoption').mockResolvedValue({
      adoptedRun: { ...MOCK_COMPLETED_RUN, id: adoptedRunId, codebase_id: 'cb-uuid-1' },
      lane: {
        kind: 'checkout-branch',
        taskBranch: { kind: 'existing', branch: 'adopted' as BranchName },
      },
    });
    let write: ReturnType<typeof spyOn> | undefined;
    try {
      setMockArchonHome(home);
      await mkdir(dirname(workflowFile), { recursive: true });
      await writeFile(workflowFile, 'name: deploy\nnodes:\n  - id: plan\n    bash: echo plan\n');
      git('init', '-q', '-b', 'main');
      git('add', '.');
      git('commit', '-q', '-m', 'checkout defines an optional input');
      git('checkout', '-q', '--orphan', 'adopted');
      await writeFile(
        workflowFile,
        [
          'name: deploy',
          'inputs:',
          '  decision:',
          '    required: true',
          'nodes:',
          '  - id: plan',
          '    bash: echo plan',
          '',
        ].join('\n')
      );
      git('add', '.');
      git('commit', '-q', '-m', 'adopted branch requires the input');
      git('checkout', '-q', 'main');
      discovery.mockImplementation(async (cwd: string) => {
        if (cwd === repo) {
          return { workflows: [makeTestWorkflowWithSource({ name: 'deploy' })], errors: [] };
        }
        const definition = Bun.YAML.parse(
          readFileSync(join(cwd, '.archon', 'workflows', 'deploy.yaml'), 'utf8')
        ) as { inputs?: Record<string, { required?: boolean }> };
        return {
          workflows: [
            makeTestWorkflowWithSource({
              name: 'deploy',
              ...(definition.inputs ? { inputs: definition.inputs } : {}),
            }),
          ],
          errors: [],
        };
      });
      mockFindConversationByPlatformId.mockResolvedValue({
        ...MOCK_CONV,
        codebase_id: 'cb-uuid-1',
        cwd: repo,
      });
      mockGetCodebase.mockResolvedValue({
        id: 'cb-uuid-1',
        name: 'test-repo',
        kind: 'repo',
        default_cwd: repo,
      });
      mockGetWorkflowRun.mockResolvedValue({
        ...MOCK_COMPLETED_RUN,
        id: adoptedRunId,
        codebase_id: 'cb-uuid-1',
      });
      mockWorkflowStartRefusal.mockImplementation(realWorkflowStartRefusal);
      write = spyOn(fsPromises, 'writeFile');
      const { app } = makeApp();

      const form = new FormData();
      form.set('conversationId', 'web-test-abc');
      form.set('message', 'Continue');
      form.set('adopt_run_id', adoptedRunId);
      form.set('files', new File(['details'], 'request.txt', { type: 'text/plain' }));
      const response = await app.request('/api/workflows/deploy/run', {
        method: 'POST',
        body: form,
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining("requires input 'decision'"),
      });
      expect(write).not.toHaveBeenCalled();
      expect(existsSync(join(home, 'artifacts', 'uploads'))).toBe(false);
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(mockHandleMessage).not.toHaveBeenCalled();
    } finally {
      setMockArchonHome(originalHome);
      write?.mockRestore();
      resolve.mockRestore();
      discovery.mockImplementation(async () => ({ workflows: [], errors: [] }));
      mockGetCodebase.mockResolvedValue(null);
      await removeTempTree(repo);
      await removeTempTree(home);
    }
  });

  test('accepts adopt_run_id in multipart form-data and surfaces synchronous adoption refusals as 400', async () => {
    const originalHome = mockArchonHome;
    const home = await mkdtemp(join(tmpdir(), 'archon-multipart-adoption-'));
    setMockArchonHome(home);
    const write = spyOn(fsPromises, 'writeFile');
    mockFindConversationByPlatformId.mockResolvedValue({ ...MOCK_CONV, codebase_id: 'cb-uuid-1' });
    mockFindWorkflowRunsByIdPrefix.mockImplementation(async ref => [
      { ...MOCK_COMPLETED_RUN, id: `${ref}-full` },
    ]);
    const { app } = makeApp();

    try {
      const form = new FormData();
      form.set('conversationId', 'web-test-abc');
      form.set('message', 'Decision note: option A');
      form.set('adopt_run_id', 'run-1');
      const okRes = await app.request('/api/workflows/deploy/run', { method: 'POST', body: form });
      expect(okRes.status).toBe(200);
      expect(mockHandleMessage.mock.calls[0]?.[3]).toMatchObject({
        workflowAdoptRunId: 'run-1-full',
      });

      // A supersession rides the same multipart field and never reaches the adoption
      // branch of admission.
      const supersedeForm = new FormData();
      supersedeForm.set('conversationId', 'web-test-abc');
      supersedeForm.set('message', 'Fresh lane');
      supersedeForm.set('supersedes_run_id', 'run-2');
      const supersedeRes = await app.request('/api/workflows/deploy/run', {
        method: 'POST',
        body: supersedeForm,
      });
      expect(supersedeRes.status).toBe(200);
      expect(mockHandleMessage.mock.calls[1]?.[3]).toMatchObject({
        workflowSupersedesRunId: 'run-2-full',
      });
      expect(mockWorkflowStartRefusal).toHaveBeenLastCalledWith(
        expect.objectContaining({
          declaredContinuation: expect.objectContaining({ stamp: { mode: 'supersede' } }),
        })
      );

      mockHandleMessage.mockClear();
      mockAddMessage.mockClear();
      // Refuses only the resolved full id, so a form whose adoption never reaches admission
      // is admitted and fails this test.
      mockWorkflowStartRefusal.mockImplementationOnce(async start =>
        start.declaredContinuation?.stamp.mode === 'adopt' &&
        start.declaredContinuation.run.id === 'run-1-full'
          ? "Cannot adopt run 'run-1-full': neither its worktree nor its branch 'feat/x' still exists."
          : undefined
      );
      const refusedForm = new FormData();
      refusedForm.set('conversationId', 'web-test-abc');
      refusedForm.set('message', 'Decision note');
      refusedForm.set('adopt_run_id', 'run-1');
      refusedForm.set('files', new File(['details'], 'request.txt', { type: 'text/plain' }));
      const refusedRes = await app.request('/api/workflows/deploy/run', {
        method: 'POST',
        body: refusedForm,
      });
      expect(refusedRes.status).toBe(400);
      expect(await refusedRes.json()).toEqual({
        error:
          "Cannot adopt run 'run-1-full': neither its worktree nor its branch 'feat/x' still exists.",
      });
      expect(mockHandleMessage).not.toHaveBeenCalled();
      expect(mockAddMessage).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(await fsPromises.readdir(home)).toEqual([]);
    } finally {
      write.mockRestore();
      setMockArchonHome(originalHome);
      await removeTempTree(home);
    }
  });
});

import { expect } from 'bun:test';
import type {
  CancelNotification,
  InitializeRequest,
  InitializeResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
} from '@agentclientprotocol/sdk';
import acp from '@agentclientprotocol/sdk/schema/v1/schema.json';
import Ajv2020 from 'ajv/dist/2020';
import type { z } from 'zod';
import {
  cancelNotificationSchema,
  initializeRequestSchema,
  initializeResponseSchema,
  newSessionRequestSchema,
  newSessionResponseSchema,
  promptRequestSchema,
  promptResponseSchema,
} from '../wire';

interface AcpLifecycle {
  InitializeRequest: InitializeRequest;
  InitializeResponse: InitializeResponse;
  NewSessionRequest: NewSessionRequest;
  NewSessionResponse: NewSessionResponse;
  PromptRequest: PromptRequest;
  PromptResponse: PromptResponse;
  CancelNotification: CancelNotification;
}

// Archon's lifecycle is a narrower ACP subset with required Archon metadata.
const wireSchemas = {
  InitializeRequest: initializeRequestSchema,
  InitializeResponse: initializeResponseSchema,
  NewSessionRequest: newSessionRequestSchema,
  NewSessionResponse: newSessionResponseSchema,
  PromptRequest: promptRequestSchema,
  PromptResponse: promptResponseSchema,
  CancelNotification: cancelNotificationSchema,
} satisfies { [K in keyof AcpLifecycle]: z.ZodType<AcpLifecycle[K]> };

// The schema's formats (`uint16` and the like) and extra keywords only annotate it.
const acpValidator = new Ajv2020({ strict: false, validateFormats: false }).addSchema(acp, 'acp');

export function checkAcp(name: keyof typeof wireSchemas, value: unknown): void {
  expect(wireSchemas[name].safeParse(value).success).toBe(true);
  acpValidator.validate(`acp#/$defs/${name}`, value);
  expect(acpValidator.errors).toBeNull();
}

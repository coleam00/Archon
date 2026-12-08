/**
 * CLI adapter for stdout output
 * Implements IPlatformAdapter to allow workflow execution via command line
 */
import { CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';
import { cliPolicy } from '@archon/adapters/cli/policy';
import type { IPlatformAdapter, MessageMetadata } from '@archon/core';
import { createLogger } from '@archon/paths';
import { workflowHelp } from '../help-table/workflow';

/** The `archon workflow` verbs the CLI routes itself, as its help table lists them. */
const CLI_WORKFLOW_VERBS = new Set(workflowHelp.entries.map(entry => entry.subcommand));

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('cli.adapter');
  return cachedLog;
}

/** Configuration options for CLIAdapter */
export interface CLIAdapterOptions {
  recordMessage?: (
    conversationId: string,
    message: string,
    metadata?: MessageMetadata
  ) => Promise<void>;
}

export class CLIAdapter implements IPlatformAdapter {
  readonly capabilities = {
    messagePersistence: 'core',
    defaultWorkflowDispatch: 'foreground',
  } as const;
  private readonly recordMessage: CLIAdapterOptions['recordMessage'];

  constructor(options?: CLIAdapterOptions) {
    this.recordMessage = options?.recordMessage;
  }

  async sendMessage(
    conversationId: string,
    message: string,
    metadata?: MessageMetadata
  ): Promise<void> {
    // Output to stdout
    console.log(message);

    if (this.recordMessage) {
      try {
        await this.recordMessage(conversationId, message, metadata);
      } catch (error) {
        getLog().warn({ err: error as Error }, 'cli_message_persist_failed');
      }
    }
  }

  /**
   * CLI has no threading - passthrough
   */
  async ensureThread(originalConversationId: string, _messageContext?: unknown): Promise<string> {
    return originalConversationId;
  }

  getStreamingMode(): 'stream' | 'batch' {
    return 'batch';
  }

  getPlatformType(): string {
    return cliPolicy.id;
  }

  /**
   * A chat verb the CLI has no `archon workflow` route for (`reload`, the `ls`
   * alias) keeps the chat spelling, which `archon chat` still accepts.
   */
  formatWorkflowCommand(command: string): string | undefined {
    const verb = command.split(' ')[0];
    return CLI_WORKFLOW_VERBS.has(verb)
      ? CLI_WORKFLOW_SURFACE.formatWorkflowCommand(command)
      : undefined;
  }

  async start(): Promise<void> {
    // No-op for CLI
  }

  stop(): void {
    // No-op for CLI
  }
}

import { WebAPIPlatformError } from '@slack/web-api';
import type { App, BlockAction, BlockElementAction, ViewSubmitAction } from '@slack/bolt';
import type { SlackMessageEvent } from '../adapter';

type Post = Parameters<App['client']['chat']['postMessage']>[0];
type Update = Parameters<App['client']['chat']['update']>[0];
type Ephemeral = Parameters<App['client']['chat']['postEphemeral']>[0];
type Reaction = Parameters<App['client']['reactions']['add']>[0];
type FileInfo = NonNullable<Awaited<ReturnType<App['client']['files']['info']>>['file']>;
type Command = Parameters<App['command']>[1];
type EventHandler = (args: {
  event: SlackMessageEvent & { channel_type?: string; bot_id?: string };
}) => Promise<void>;
type Open = Parameters<App['client']['views']['open']>[0];
type ActionHandler = (args: {
  ack: () => Promise<void>;
  body: BlockAction;
  action: BlockElementAction;
}) => Promise<void>;
type ViewHandler = (args: {
  ack: () => Promise<void>;
  body: ViewSubmitAction;
  view: ViewSubmitAction['view'];
}) => Promise<void>;

export class StubSlack {
  posts: Post[] = [];
  // Every postMessage call, including the ones failPost rejects before recording a post.
  postAttempts = 0;
  updates: Update[] = [];
  ephemerals: Ephemeral[] = [];
  added: Reaction[] = [];
  removed: Reaction[] = [];
  events = new Map<string, EventHandler>();
  commands = new Map<string, Command>();
  actions: { pattern: RegExp; handler: ActionHandler }[] = [];
  views = new Map<string, ViewHandler>();
  opened: Open[] = [];
  userLookups = 0;
  historyLookups = 0;
  displayName = 'Alice';
  replies: { ts?: string; text?: string; user?: string; bot_id?: string }[] = [];
  files = new Map<string, FileInfo>();
  failFiles?: 'missing_scope';
  failPost?: Error;
  failUpdate?: Error;
  failUser?: Error;
  failHistory?: Error;
  failOpen?: Error;
  missingTs = false;
  started = false;
  stopped = false;
  failNextRender = false;
  rendered?: () => void;
  postBarrier?: Promise<void>;

  client = {
    chat: {
      postMessage: async (args: Post) => {
        this.postAttempts += 1;
        if (this.failPost) {
          const error = this.failPost;
          this.failPost = undefined;
          throw error;
        }
        this.posts.push(args);
        await this.postBarrier;
        return { ok: true, ts: this.missingTs ? undefined : `msg-${String(this.posts.length)}` };
      },
      update: async (args: Update) => {
        if (this.failNextRender) {
          this.failNextRender = false;
          this.rendered?.();
          throw new Error('fixture render failure');
        }
        if (this.failUpdate) throw this.failUpdate;
        this.updates.push(args);
        return { ok: true };
      },
      postEphemeral: async (args: Ephemeral) => {
        this.ephemerals.push(args);
        return { ok: true };
      },
    },
    views: {
      open: async (args: Open) => {
        if (this.failOpen) throw this.failOpen;
        this.opened.push(args);
        return { ok: true };
      },
    },
    files: {
      info: async ({ file }: { file: string }) => {
        const error = this.failFiles ?? (this.files.has(file) ? undefined : 'file_not_found');
        if (error) throw new WebAPIPlatformError({ ok: false, error });
        return { ok: true, file: this.files.get(file) };
      },
    },
    users: {
      info: async () => {
        this.userLookups++;
        if (this.failUser) throw this.failUser;
        return { ok: true, user: { real_name: this.displayName } };
      },
    },
    conversations: {
      replies: async () => {
        this.historyLookups++;
        if (this.failHistory) throw this.failHistory;
        return { ok: true, messages: this.replies };
      },
    },
    reactions: {
      add: async (args: Reaction) => {
        this.added.push(args);
        return { ok: true };
      },
      remove: async (args: Reaction) => {
        this.removed.push(args);
        return { ok: true };
      },
    },
  };

  event(name: string, handler: EventHandler): void {
    this.events.set(name, handler);
  }
  command(name: string, handler: Command): void {
    this.commands.set(name, handler);
  }
  action(pattern: RegExp, handler: ActionHandler): void {
    this.actions.push({ pattern, handler });
  }
  view(callbackId: string, handler: ViewHandler): void {
    this.views.set(callbackId, handler);
  }
  error(): void {}
  async start(): Promise<void> {
    if (
      this.events.size !== 2 ||
      this.commands.size !== 2 ||
      this.actions.length !== 2 ||
      this.views.size !== 1
    )
      throw new Error('handlers must register before start');
    this.started = true;
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }

  asApp(): App {
    // The double implements only the Bolt surface used by this plugin.
    return this as unknown as App;
  }
}

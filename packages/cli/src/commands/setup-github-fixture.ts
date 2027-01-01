import { beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { generateKeyPairSync } from 'node:crypto';
import * as git from '@archon/git';
import { setupCommand } from './setup';
import * as prompts from '@clack/prompts';
import { removeTempTree } from '@archon/paths/test-utils';
import { parse as parseDotenv } from 'dotenv';

/** How the @mention question opens; the current mention follows. */
export const BOT_MENTION_QUESTION = 'The GitHub bot answers to @';

/** Runs a prompt's own validator, as clack does when the operator submits `value`. */
async function validate(
  options: Pick<prompts.TextOptions, 'validate'>,
  value: string
): Promise<string | Error | undefined> {
  if (typeof options.validate === 'object') throw new Error('Setup validates with functions');
  return options.validate?.(value);
}

export class GitHubSetupFixture {
  privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  pat = 'ghp_fixture_token';
  appId!: string;
  appSlug!: string;
  inputValidation!: (string | Error | undefined)[];
  webhookSecret!: string;
  /** The custom @mention the operator types, or undefined to decline the question. */
  botMention!: string | undefined;
  keyPem!: string;
  keyValidation!: (string | Error | undefined)[];
  root!: string;
  target!: string;
  keyPath!: string;
  allowedUsers!: string | typeof prompts.CANCEL_SYMBOL;
  savedHome!: string | undefined;
  authMode!: 'app' | 'pat';
  keySource!: 'path' | 'inline';
  switchAnswer!: boolean | typeof prompts.CANCEL_SYMBOL;
  setupMode!: 'update' | 'add';
  setupModeOptions!: readonly { value: unknown; hint?: string }[];
  /** What the operator picks at the platform question. */
  platforms!: string[];
  /** Answers the operator leaves out of the replace question, or clack's symbol to cancel it. */
  keepSaved!: string[] | typeof prompts.CANCEL_SYMBOL;
  /** The replace question's options, or undefined when setup did not ask it. */
  replaceOptions!: readonly { label?: string; hint?: string }[] | undefined;
  scope!: 'home' | 'project';
  output!: string[];
  /** Every `gh` call setup makes. It succeeds unless a test says otherwise. */
  gh!: Mock<typeof git.execFileAsync>;
  restore!: (() => void)[];
  initialAuthMode!: unknown;
  passwordMessages!: string[];
  /**
   * The startup environment the wizard reads. Empty, so a token in the operator's shell or
   * a checkout `.env` cannot turn a test about App setup into a conflict refusal. A test
   * that covers an inherited credential sets it here.
   */
  inheritedEnv: NodeJS.ProcessEnv = {};
  run = (force = false) =>
    setupCommand({
      repoPath: this.root,
      scope: this.scope,
      providers: [],
      force,
      inheritedEnv: this.inheritedEnv,
    });
  read = () => parseDotenv(readFileSync(this.target, 'utf8'));

  constructor() {
    beforeEach(() => {
      this.root = mkdtempSync(join(tmpdir(), 'archon-setup-github-'));
      this.savedHome = process.env.ARCHON_HOME;
      process.env.ARCHON_HOME = join(this.root, 'home');
      mkdirSync(join(this.root, 'home'));
      mkdirSync(join(this.root, '.archon'));
      this.target = join(this.root, 'home', '.env');
      this.appId = '123';
      this.appSlug = 'fixture-app';
      this.inputValidation = [];
      this.webhookSecret = 'fixture-webhook-secret';
      this.botMention = undefined;
      this.keyPem = this.privateKey;
      this.keyValidation = [];
      this.allowedUsers = '';
      this.keyPath = join(this.root, 'app.pem');
      writeFileSync(this.keyPath, this.privateKey);
      this.inheritedEnv = {};
      this.authMode = 'app';
      this.keySource = 'path';
      this.switchAnswer = true;
      this.setupMode = 'update';
      this.setupModeOptions = [];
      this.platforms = ['github'];
      this.keepSaved = [];
      this.replaceOptions = undefined;
      this.scope = 'home';
      this.output = [];
      this.initialAuthMode = undefined;
      this.passwordMessages = [];
      const selection = spyOn(prompts, 'select').mockImplementation(async options => {
        if (options.message === 'GitHub authentication mode?')
          this.initialAuthMode = options.initialValue;
        if (options.message === 'What would you like to do?')
          this.setupModeOptions = options.options;
        const wanted =
          options.message === 'What would you like to do?'
            ? this.setupMode
            : options.message === 'GitHub authentication mode?'
              ? this.authMode
              : options.message === 'GitHub App private key source?'
                ? this.keySource
                : undefined;
        const chosen = options.options.find(option => option.value === wanted);
        if (!chosen) throw new Error(`Unexpected select: ${options.message}`);
        return chosen.value;
      });
      const input = spyOn(prompts, 'text').mockImplementation(async options => {
        this.output.push(options.message);
        if (options.message.startsWith('Enter allowed Slack user IDs')) return 'U222';
        if (options.message === 'Enter the @mention name (without @):')
          return this.botMention ?? prompts.CANCEL_SYMBOL;
        if (options.message === 'GitHub App ID:') {
          const error = await validate(options, this.appId);
          this.inputValidation.push(error);
          return error ? prompts.CANCEL_SYMBOL : this.appId;
        }
        if (options.message.startsWith('Enter allowed GitHub usernames')) return this.allowedUsers;
        if (options.message === 'GitHub App private key path:') {
          const error = await validate(options, this.keyPath);
          this.keyValidation.push(error);
          return error ? prompts.CANCEL_SYMBOL : this.keyPath;
        }
        if (options.message.startsWith('GitHub App slug (optional')) return this.appSlug;
        return '';
      });
      const secret = spyOn(prompts, 'password').mockImplementation(async options => {
        this.passwordMessages.push(options.message);
        if (options.message === 'Enter your Slack Bot Token (xoxb-...):') return 'xoxb-new-slack';
        if (options.message === 'Enter your Slack App Token (xapp-...):') return 'xapp-new-slack';
        if (options.message === 'GitHub App private key (PEM):') {
          const value = this.keyPem.replace(/\n/g, '\\n');
          const error = await validate(options, value);
          this.keyValidation.push(error);
          return error ? prompts.CANCEL_SYMBOL : value;
        }
        if (options.message === 'GitHub webhook secret:') {
          const error = await validate(options, this.webhookSecret);
          this.inputValidation.push(error);
          return error ? prompts.CANCEL_SYMBOL : this.webhookSecret;
        }
        if (options.message === 'Enter your GitHub Personal Access Token:') return this.pat;
        throw new Error(`Unexpected password: ${options.message}`);
      });
      const confirmation = spyOn(prompts, 'confirm').mockImplementation(async options => {
        this.output.push(options.message);
        return options.message.startsWith('Replace existing GitHub authentication')
          ? this.switchAnswer
          : options.message.startsWith(BOT_MENTION_QUESTION) && this.botMention !== undefined;
      });
      // clack's multiselect is generic over its option values, so the stub needs the cast.
      const platforms = spyOn(prompts, 'multiselect').mockImplementation((async (
        options: prompts.MultiSelectOptions<string>
      ) => {
        if (options.message.startsWith('Which chat adapters')) return this.platforms;
        this.replaceOptions = options.options;
        this.output.push(
          options.message,
          ...options.options.flatMap(option => [option.label ?? '', option.hint ?? ''])
        );
        const keep = this.keepSaved;
        if (typeof keep === 'symbol') return keep;
        return (options.initialValues ?? []).filter(value => !keep.includes(value));
      }) as typeof prompts.multiselect);
      const notes = spyOn(prompts, 'note').mockImplementation(message => {
        this.output.push(message ?? '');
      });
      const info = spyOn(prompts.log, 'info').mockImplementation(message => {
        this.output.push(message);
      });
      const success = spyOn(prompts.log, 'success').mockImplementation(message => {
        this.output.push(message);
      });
      const warning = spyOn(prompts.log, 'warning').mockImplementation(message => {
        this.output.push(message);
      });
      const nativeSpinner = prompts.spinner;
      const spinner = spyOn(prompts, 'spinner').mockImplementation(options => {
        const native = nativeSpinner(options);
        return {
          ...native,
          stop: message => {
            this.output.push(message ?? '');
            native.stop(message);
          },
        };
      });
      const cancellationOutput = spyOn(prompts, 'cancel').mockImplementation(message => {
        this.output.push(message ?? '');
      });
      this.gh = spyOn(git, 'execFileAsync').mockResolvedValue({ stdout: '', stderr: '' });
      this.restore = [
        cancellationOutput,
        selection,
        input,
        secret,
        confirmation,
        platforms,
        notes,
        info,
        success,
        warning,
        spinner,
        this.gh,
      ].map(spy => () => spy.mockRestore());
    });
    afterEach(async () => {
      for (const undo of this.restore) undo();
      if (this.savedHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = this.savedHome;
      await removeTempTree(this.root);
    });
  }
}

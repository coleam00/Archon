import type { ExampleHelp } from './types';

// Hand-curated example order matching the pre-refactor Examples block. The
// original order is not a natural entry iteration — e.g. workflow run's
// `--adopt` example appears after workflow runs's `--open` example — so we
// keep the exact order here and filter by owner for scoped rendering.
export const orderedExamples: ExampleHelp[] = [
  { text: 'archon chat "What does the orchestrator do?"', owner: { command: 'chat' } },
  { text: 'archon workflow list', owner: { command: 'workflow', subcommand: 'list' } },
  {
    text: 'archon workflow run --workflow sdlc-triage --project my-app --item issue-42 --input issue=42',
    owner: { command: 'workflow', subcommand: 'run' },
  },
  {
    text: 'archon workflow run --workflow sdlc-build --project my-app --item issue-42 --input issue=42 --branch fix/login',
    owner: { command: 'workflow', subcommand: 'run' },
  },
  {
    text: 'archon workflow run --workflow sdlc-triage --project my-app --item issue-42 --input issue=42 --no-follow --json',
    owner: { command: 'workflow', subcommand: 'run' },
  },
  {
    text: 'archon workflow dry-run sdlc-triage --input issue=42 --stubs ./stubs.yaml --json',
    owner: { command: 'workflow', subcommand: 'dry-run' },
  },
  {
    text: 'archon workflow try --workflow my-draft --project my-app --source ../my-app-draft',
    owner: { command: 'workflow', subcommand: 'try' },
  },
  { text: 'archon workflow runs --json', owner: { command: 'workflow', subcommand: 'runs' } },
  {
    text: 'archon workflow runs --since 7d --failed',
    owner: { command: 'workflow', subcommand: 'runs' },
  },
  {
    text: 'archon workflow get <run-id> --json',
    owner: { command: 'workflow', subcommand: 'get' },
  },
  {
    text: 'archon workflow artifacts <run-id> plan.md',
    owner: { command: 'workflow', subcommand: 'artifacts' },
  },
  { text: 'archon project list --json', owner: { command: 'project', subcommand: 'list' } },
  {
    text: 'archon project add --path . --json',
    owner: { command: 'project', subcommand: 'add' },
  },
  {
    text: 'archon project config <id|name|key> --json',
    owner: { command: 'project', subcommand: 'config' },
  },
  {
    text: 'archon project set --project <id|name|key> --clear-base-branch',
    owner: { command: 'project', subcommand: 'set' },
  },
  {
    text: 'archon project remove --project <id|name|key> --json',
    owner: { command: 'project', subcommand: 'remove' },
  },
  {
    text: 'archon workflow logs <run-id> --follow',
    owner: { command: 'workflow', subcommand: 'logs' },
  },
  {
    text: 'archon workflow logs <run-id> --follow --format text',
    owner: { command: 'workflow', subcommand: 'logs' },
  },
  {
    text: 'archon workflow wait <run-id> --json',
    owner: { command: 'workflow', subcommand: 'wait' },
  },
  {
    text: 'archon workflow pause --run <run-id>',
    owner: { command: 'workflow', subcommand: 'pause' },
  },
  {
    text: 'archon workflow resume --run <run-id>',
    owner: { command: 'workflow', subcommand: 'resume' },
  },
  {
    text: 'archon workflow restart --run <run-id>',
    owner: { command: 'workflow', subcommand: 'restart' },
  },
  {
    text: 'archon workflow cancel --run <run-id>',
    owner: { command: 'workflow', subcommand: 'cancel' },
  },
  {
    text: 'archon workflow cancel --project my-app --item issue-42',
    owner: { command: 'workflow', subcommand: 'cancel' },
  },
  { text: 'archon workflow runs --open', owner: { command: 'workflow', subcommand: 'runs' } },
  {
    text: 'archon workflow run --workflow sdlc-review --project my-app --item issue-42 --input issue=42 --adopt <run-id>',
    owner: { command: 'workflow', subcommand: 'run' },
  },
  {
    text: "archon forge <operation> --help    # that operation's request fields and an example",
    owner: { command: 'forge' },
  },
  { text: 'archon skill add', owner: { command: 'skill', subcommand: 'add' } },
  {
    text: 'archon skill add /path/to/project',
    owner: { command: 'skill', subcommand: 'add' },
  },
  {
    text: 'archon skill add --pack owner/repo',
    owner: { command: 'skill', subcommand: 'add' },
  },
  {
    text: 'archon plugin add coleam00/Archon/plugins/forge-github',
    owner: { command: 'plugin', subcommand: 'add' },
  },
];

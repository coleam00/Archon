/**
 * `archon tracker sync`: bring the item tracker up to date without a running server. Letting
 * go of a pass whose holder this host cannot prove gone is the operator table's
 * `tracker release`.
 */
import {
  hostItemTrackerForge,
  ItemTracker,
  type PassWrites,
  type TrackerPassReport,
} from '@archon/adapters/item-tracker/item-tracker';
import { loadConfig } from '@archon/core/config/config-loader';
import { hostGitHubApp } from '@archon/core/github-auth/process-app';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { writeStdout } from '../utils/stdout';
import type { PlainExit } from '../utils/exit-codes';

/** The configured tracker, activated; undefined when the config tracks no project. */
export async function activateConfiguredTracker(
  forgeTrustedEnv: NodeJS.ProcessEnv
): Promise<ItemTracker | undefined> {
  const { itemTracker } = await loadConfig();
  if (!itemTracker) return undefined;
  const tracker = new ItemTracker(
    itemTracker,
    hostItemTrackerForge(hostGitHubApp, forgeTrustedEnv)
  );
  await tracker.activate();
  return tracker;
}

/**
 * `tracker sync`'s pass over every tracked project, asking a project's holder for one more
 * when another process holds it, because this process does not come back. Undefined when
 * the config tracks no project.
 */
export async function syncConfiguredProjects(
  forgeTrustedEnv: NodeJS.ProcessEnv
): Promise<TrackerPassReport[] | undefined> {
  return (await activateConfiguredTracker(forgeTrustedEnv))?.scan({ request: true });
}

/**
 * Exits 1 only when a tracked project could not be scanned at all: misconfigured, or its
 * pass failed. A project another live pass holds is not a failure: that holder runs the
 * pass this one asked for.
 */
export async function trackerSyncCommand(options: {
  json: boolean;
  sync: () => Promise<TrackerPassReport[] | undefined>;
  stdout?: typeof writeStdout;
}): Promise<PlainExit> {
  const stdout = options.stdout ?? writeStdout;
  const projects = await options.sync();
  const ok = (projects ?? []).every(
    project => project.outcome === 'scanned' || project.outcome === 'held'
  );
  if (options.json) await stdout(`${JSON.stringify({ ok, projects: projects ?? [] }, null, 2)}\n`);
  else if (!projects)
    await stdout('No project is tracked: the Archon config has no itemTracker block.\n');
  else await stdout(projects.map(reportLines).join(''));
  return ok ? 0 : 1;
}

/** The `tracker release` command for `project`, its words from the declaration. */
function releaseCommand(project: string): string {
  return `archon ${operatorDeclarations.trackerRelease.cli.command.join(' ')} --project ${project}`;
}

/** One project's pass as text lines, for `tracker sync` and the pass at a command's end. */
export function reportLines(report: TrackerPassReport): string {
  const { project } = report;
  switch (report.outcome) {
    case 'scanned':
      return writeLines(`${project}:`, report);
    case 'held':
      return (
        `${project}: held by ${report.heldBy.host}:${String(report.heldBy.pid)} since ${report.since}; ` +
        `that process runs one more pass. Only once you have confirmed it is gone, run: ${releaseCommand(project)}\n`
      );
    case 'misconfigured':
      return `${project}: misconfigured (${[report.errorKind, ...(report.unsupported ?? []), ...(report.message ? [report.message] : [])].join(': ')})\n`;
    case 'failed':
      return writeLines(`${project}: failed: ${report.error};`, report);
  }
}

function writeLines(head: string, { posted, notPosted }: PassWrites): string {
  return [
    `${head} posted ${String(posted.length)}, not posted ${String(notPosted.length)}\n`,
    ...posted
      .filter(write => write.bodyStored === 'differently')
      .map(write => `  ${write.item}: posted; the forge stored the comment differently\n`),
    ...notPosted.map(
      missed =>
        `  ${missed.item}: ${missed.errorKind}${missed.retried ? ', the next pass retries it' : ''}\n`
    ),
  ].join('');
}

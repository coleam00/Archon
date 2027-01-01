import { latestReleaseTag, releaseHasFile } from '@archon/core/plugins/github-release';
import { replacePlugin } from '../packages/core/src/plugins/install';
import { IMAGE_SLACK_PLUGIN } from '../packages/cli/src/commands/image-chat-plugin';
import { version } from '../package.json';

const REPOSITORY = 'coleam00/Archon';

/**
 * The release this source belongs to. Between the version bump and the upload of its binaries
 * that release has no plugin yet, so a build from such source takes the newest release's.
 */
async function sourceRelease(): Promise<string> {
  const own = `v${version}`;
  if (await releaseHasFile(REPOSITORY, own, 'checksums.txt')) return own;
  const latest = await latestReleaseTag(REPOSITORY);
  console.warn(`${own} has no release files yet; using the Slack plugin of ${latest}`);
  return latest;
}

const tag = process.env.SLACK_PLUGIN_TAG || (await sourceRelease());
const { report } = await replacePlugin(`${IMAGE_SLACK_PLUGIN}@${tag}`, {
  pluginsDir: '/opt/archon/image-plugins',
  archonVersion: version,
});
for (const line of report) console.log(line);

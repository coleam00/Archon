// Boots as cli.ts does (the cwd .env strip, then Archon's env files), then installs the
// wake job through its real configuration into the LaunchAgents directory argv[2] names,
// with a scheduler that accepts everything, and prints the plist's path.
// See native-schedule.test.ts.
import '@archon/paths/strip-cwd-env-boot';
import { loadCliEnv } from '../../load-cli-env';

await loadCliEnv(process.cwd());
const { workflowWakeScheduleConfig } = await import('../../commands/wake-schedule');
const { installNativeSchedule } = await import('../native-schedule');
const { path } = await installNativeSchedule(workflowWakeScheduleConfig(37), {
  platform: 'darwin',
  uid: 501,
  launchAgentsDirectory: process.argv[2],
  runCommand: async () => undefined,
});
console.log(path);

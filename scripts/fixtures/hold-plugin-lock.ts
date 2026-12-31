/** Holds the plugin mutation lock on the folder it is given until something ends the process. */
import { withPluginMutationLock } from '../../packages/cli/src/commands/plugin-mutation-lock';

const [pluginsDir = ''] = process.argv.slice(2);
await withPluginMutationLock(pluginsDir, async () => {
  // A collected SQLite connection would drop the lock.
  Bun.gc(true);
  console.log('held');
  await new Promise(resolve => setInterval(resolve, 2 ** 30));
});

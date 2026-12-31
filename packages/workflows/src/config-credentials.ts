import type { WorkflowConfig } from './deps';
import { subprocessCredentialValues } from './subprocess';

/**
 * The credential values a run or dry run of `config` can show: those its host processes see.
 * For text no one process printed, such as a failure message.
 */
export function configCredentialValues(
  config: Pick<WorkflowConfig, 'envVars' | 'protectedEnvKeys' | 'protectedCredentialValues'>
): string[] {
  return subprocessCredentialValues({ kind: 'host' }, { ...config, env: config.envVars ?? {} });
}

import { isAbsolute } from 'node:path';
import { parsePackagedResourceReference } from '../packaged-workflow';
import type { ResourceValidation } from './context';
import type { ValidationIssue } from './types';

/**
 * Report that the file `reference` names was not found. In a project that is an error, and so it
 * is everywhere for a name packaged with its own pack or an absolute path. Any other may be a
 * project's own. Outside every project nobody can say, so it is `info` that still names it,
 * without the hint, which would put the file in a folder that is no project.
 */
export function reportMissing(
  { config, issues }: ResourceValidation,
  reference: string,
  { nodeId, field, message, hint, suggestions }: Omit<ValidationIssue, 'level'>
): void {
  const projectsOwn = parsePackagedResourceReference(reference) === null && !isAbsolute(reference);
  if (config?.outsideProject === true && projectsOwn)
    issues.push({
      level: 'info',
      nodeId,
      field,
      message: `${message}. Not checked further: a project may supply it, and this check runs outside every project`,
    });
  else
    issues.push({
      level: 'error',
      nodeId,
      field,
      message,
      ...(hint === undefined ? {} : { hint }),
      ...(suggestions === undefined ? {} : { suggestions }),
    });
}

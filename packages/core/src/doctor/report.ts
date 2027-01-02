/** What a check answers and the report of all of them: one shape for every surface. */
import { z } from 'zod';

const checkResultSchema = z.object({
  label: z.string(),
  status: z
    .enum(['pass', 'warn', 'fail', 'skip', 'not_checked'])
    .describe(
      'warn: the install works, but something is wrong or worth knowing. skip: there is nothing to check, or the check could not find out. not_checked: the check needs the folder or shell of the caller and this call has none'
    ),
  message: z.string().describe('What was found, and what to do when the check knows'),
});
export type CheckResult = z.infer<typeof checkResultSchema>;

const doctorRowSchema = checkResultSchema.extend({
  check: z.string().describe('The id of the check; one check can have several rows'),
});
/** One result of a check; a check that reports several things has several rows. */
export type DoctorRow = z.infer<typeof doctorRowSchema>;

export const doctorReportSchema = z.object({
  healthy: z.boolean().describe('False exactly when a row has status fail'),
  version: z.string().describe('The version of the Archon that answered'),
  checks: z.array(doctorRowSchema),
});
export type DoctorReport = z.infer<typeof doctorReportSchema>;

/** How the health of the install reads as CLI text: `archon doctor` and `archon home doctor`. */
import type { DoctorReport, DoctorRow } from '@archon/core/doctor/report';
import type { installHealthOperationEntries } from '@archon/core/operations/install-health-operation';
import { OPERATION_EXITS } from '../utils/exit-codes';
import type { OperationText } from './operator-operations';

const ICONS: Record<DoctorRow['status'], string> = {
  pass: '✓',
  warn: '!',
  fail: '✗',
  skip: '○',
  not_checked: '?',
};

/** One line per row, then the verdict. */
export function doctorText({ checks }: Pick<DoctorReport, 'checks'>): string {
  const count = (status: DoctorRow['status']): number =>
    checks.filter(row => row.status === status).length;
  const [failures, warnings, notChecked] = [count('fail'), count('warn'), count('not_checked')];
  const verdict =
    failures > 0
      ? `${failures} check(s) failed. Run \`archon setup\` to reconfigure.`
      : warnings > 0
        ? `No check failed; ${warnings} warning(s) above.`
        : notChecked > 0
          ? 'No check failed.'
          : 'All checks passed.';
  return [
    ...checks.map(({ label, status, message }) => `${ICONS[status]} ${label}: ${message}`),
    '',
    notChecked > 0 ? `${verdict} ${notChecked} not checked (?).` : verdict,
  ].join('\n');
}

type InstallHealthEntries = typeof installHealthOperationEntries;

/** The text of the checks as an operation. */
export const INSTALL_HEALTH_TEXT: {
  [Name in keyof InstallHealthEntries]: OperationText<InstallHealthEntries[Name], Name>;
} = {
  installHealth: {
    text: async report => `Archon ${report.version}\n\n${doctorText(report)}`,
    exitCode: ({ healthy }) => (healthy ? 0 : OPERATION_EXITS.installHealth.unhealthy.code),
  },
};

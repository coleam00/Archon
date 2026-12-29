import {
  describeHold,
  isMetCondition,
  withdrawHoldCommand,
  type Hold,
  type Holds,
} from '@archon/workflows/schemas/hold';
import { createCliStoreReader } from '../utils/command-host';
import { doctorLog, type CheckResult } from './doctor-check';

const label = 'Holds';

function warn(message: string): CheckResult {
  return { label, status: 'warn', message };
}

function startsHeld(hold: Hold): CheckResult {
  return warn(
    `${describeHold(hold)} keeps new runs from starting. Withdraw only this hold with: ${withdrawHoldCommand(hold)}`
  );
}

/** A run hold keeps one ended run's slots and checkout, so it is not said to keep new runs. */
function runHeld(hold: Hold): CheckResult {
  return warn(
    `${describeHold(hold)}. Once the processes it names are stopped, withdraw only this hold with: ${withdrawHoldCommand(hold)}`
  );
}

/**
 * Name each hold on the install, a project or an ended run. Holds on single items can be many and
 * routine, so they are counted after the rest.
 */
export async function checkHolds(
  readHolds: () => Promise<Holds> = async () => (await createCliStoreReader()).listHolds()
): Promise<CheckResult[]> {
  let holds: Hold[];
  try {
    holds = (await readHolds()).holds.filter(hold => !isMetCondition(hold));
  } catch (err) {
    doctorLog().error({ err }, 'doctor.holds_read_failed');
    const message = `could not read the holds, so new runs may be held: ${(err as Error).message}`;
    return [{ label, status: 'fail', message }];
  }
  const on: Record<Hold['target']['scope'], Hold[]> = {
    install: [],
    project: [],
    run: [],
    item: [],
  };
  for (const hold of holds) on[hold.target.scope].push(hold);
  const items = on.item.length;
  const results = [
    ...on.install.map(startsHeld),
    ...on.project.map(startsHeld),
    ...on.run.map(runHeld),
    ...(items === 0
      ? []
      : [
          warn(
            `${items} hold(s) on single items keep work on them from starting. List them with: archon hold list`
          ),
        ]),
  ];
  return results.length === 0
    ? [{ label, status: 'pass', message: 'none keeps work from starting' }]
    : results;
}

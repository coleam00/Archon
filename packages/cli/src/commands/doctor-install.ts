import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { getArchonHome, getTelemetryStatus } from '@archon/paths';
import { resolveInstallKind } from '@archon/paths/install-kind';
import { doctorLog, type CheckResult } from './doctor-check';
import { runningCheckout } from './update-entry';

export async function checkWorkspaceWritable(): Promise<CheckResult> {
  const label = 'Workspace';
  const home = getArchonHome();
  const probe = join(home, `.doctor-probe-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(probe, 'ok');
  } catch (err) {
    return {
      label,
      status: 'fail',
      message: `${home} not writable: ${(err as Error).message}`,
      fixes: [],
    };
  }
  try {
    rmSync(probe, { force: true });
  } catch (err) {
    // Deletion failure is cosmetic — the write succeeded, so the dir is
    // writable. Log so repeated failures leave a diagnostic trace instead of
    // silently accumulating .doctor-probe-* files in ARCHON_HOME.
    doctorLog().warn({ probe, err }, 'doctor.workspace_probe_delete_failed');
  }
  return { label, status: 'pass', message: `${home} is writable` };
}

export async function checkBundledDefaults(): Promise<CheckResult> {
  const label = 'Bundled defaults';
  try {
    const { BUNDLED_COMMANDS, BUNDLED_WORKFLOWS } = await import('@archon/workflows/defaults');
    const commands = Object.keys(BUNDLED_COMMANDS).length;
    const workflows = Object.keys(BUNDLED_WORKFLOWS).length;
    return {
      label,
      status: 'pass',
      message: `${workflows} workflow(s), ${commands} command(s) loaded`,
    };
  } catch (err) {
    return {
      label,
      status: 'fail',
      message: `failed to load: ${(err as Error).message}`,
      fixes: [],
    };
  }
}

export async function checkTelemetry(): Promise<CheckResult> {
  const label = 'Telemetry';
  const status = getTelemetryStatus();
  if (status.enabled) {
    return {
      label,
      status: 'pass',
      message: `anonymous, ${status.keySource} key (opt out: DO_NOT_TRACK=1)`,
    };
  }
  const setOwn = 'set your own in ~/.archon/.env';
  // `status` is narrowed to the disabled arm here, so `disabledReason` is
  // guaranteed non-null — no fallback branch needed.
  const reasonText: Record<typeof status.disabledReason, string> = {
    ARCHON_TELEMETRY_DISABLED: 'ARCHON_TELEMETRY_DISABLED=1',
    DO_NOT_TRACK: 'DO_NOT_TRACK=1',
    CI: 'CI=true (auto-disabled)',
    POSTHOG_API_KEY: 'POSTHOG_API_KEY set to an opt-out value',
    ARCHON_TELEMETRY_VALUES_DROPPED:
      'an exported telemetry variable (POSTHOG_HOST, POSTHOG_API_KEY or an opt-out) may be from an env ' +
      `file in this directory or one above it; ${setOwn}`,
    ARCHON_TELEMETRY_PARENT_OFF:
      'turned off by the Archon process that started this command: telemetry is off there, this ' +
      "project's configured env sets a telemetry variable, or this is a container run",
  };
  return {
    label,
    status: 'skip',
    message: `disabled (${reasonText[status.disabledReason]})`,
    fixes: status.disabledReason === 'ARCHON_TELEMETRY_VALUES_DROPPED' ? [setOwn] : [],
  };
}

/** How this Archon was installed, which decides how it is updated. */
export async function checkInstallKind(): Promise<CheckResult> {
  const kind = resolveInstallKind();
  return {
    label: 'Install',
    status: 'pass',
    message:
      kind === 'source'
        ? `source checkout at ${runningCheckout()} (update with archon update)`
        : kind === 'docker'
          ? 'docker (archon update prints how to update it)'
          : `${kind} (update with archon update)`,
  };
}

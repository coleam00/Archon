/**
 * The health of the install (`archon home doctor`): the implementation of its declaration in
 * `./operator-declarations`; the operator table holds it. The checks are `runDoctor`'s
 * (`../doctor/run`), which `archon doctor` calls too. The caller has no folder here, so the
 * checks that need one answer `not_checked`.
 */
import { z } from 'zod';
import { doctorReportSchema } from '../doctor/report';
import type { DoctorHost } from '../doctor/run';
import type { HomeBackupDeps } from './home-backup-install';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';

const installHealthRefusals = refusalSet({
  name: 'InstallHealthRefusal',
  schema: z.discriminatedUnion('code', [inputInvalidRefusalSchema, notPermittedRefusalSchema]),
  byCode: notPermittedRefusals,
});

export interface InstallHealthDeps {
  installHealth: DoctorHost;
  install: Pick<HomeBackupDeps['install'], 'engineVersion'>;
}

const installHealth = operationOver<InstallHealthDeps>()(operatorDeclarations.installHealth, {
  input: z.strictObject({}),
  result: doctorReportSchema,
  refusals: { set: installHealthRefusals, codes: [] },
  run: async ({ installHealth: host, install }, _input, actor) => {
    // Loaded here: the table loads for every operation, and only this one runs the checks.
    const { runDoctor } = await import('../doctor/run');
    const version = install.engineVersion;
    return { ok: true, result: await runDoctor({ host, actor, env: process.env, version }) };
  },
});

/** The health of the install; an entry on the operator table. */
export const installHealthOperationEntries = { installHealth } as const;

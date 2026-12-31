/**
 * A command outside the operator table was used wrongly. The CLI's error handler prints it
 * (`failWrongUse`): `detail`, then the usage that help gives for the argv. So it is thrown only
 * where the argv is at fault, and a command that catches its own failures lets it through.
 */
export class WrongUse extends Error {
  constructor(readonly detail?: string) {
    super(detail ?? 'The command was used wrongly.');
    this.name = 'WrongUse';
  }
}

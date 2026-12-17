import { describe, expect, test } from 'bun:test';
import { HttpError } from './http';
import { missingInputsOf, startFailure } from './start-refusal';

describe('missingInputsOf', () => {
  const refused = (body: object) => new HttpError(400, '/api/run/start', JSON.stringify(body));

  test('reads the names of a missing_inputs refusal', () => {
    const err = refused({
      error: 'long text',
      refusal: { code: 'missing_inputs', message: 'x', inputs: ['diff'] },
    });
    expect(missingInputsOf(err)).toEqual(['diff']);
  });

  test('is undefined for any other refusal or failure', () => {
    expect(
      missingInputsOf(refused({ error: 'x', refusal: { code: 'refused', message: 'x' } }))
    ).toBeUndefined();
    expect(missingInputsOf(refused({ error: 'x' }))).toBeUndefined();
    expect(missingInputsOf(new Error('network'))).toBeUndefined();
  });
});

describe('startFailure', () => {
  test('a missing_inputs refusal gives a short note and the fields, not the engine text', () => {
    const err = new HttpError(
      400,
      '/api/run/start',
      JSON.stringify({
        error: 'Pass it with `--input diff=<value>` on the CLI, or `with:` on an include node.',
        refusal: { code: 'missing_inputs', message: 'x', inputs: ['diff'] },
      })
    );
    expect(startFailure(err)).toEqual({ message: 'A required input is empty.', missing: ['diff'] });
  });

  test('any other refusal shows the engine text and marks nothing', () => {
    const err = new HttpError(
      400,
      '/api/run/start',
      JSON.stringify({ error: "Undeclared input 'x'.", refusal: { code: 'refused', message: 'x' } })
    );
    expect(startFailure(err)).toEqual({ message: "Undeclared input 'x'.", missing: [] });
  });
});

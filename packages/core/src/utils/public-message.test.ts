import { describe, expect, test } from 'bun:test';
import { formatPublicFailure, PublicMessageError } from './public-message';

describe('formatPublicFailure', () => {
  test('shows the public message, never the message', () => {
    const error = new PublicMessageError('git failed at /srv/x', {
      publicMessage: 'The clone failed. Check GH_TOKEN permissions.',
    });
    expect(formatPublicFailure(error, 'Not used.')).toBe(
      '⚠️ The clone failed. Check GH_TOKEN permissions. The server log has the details.'
    );
  });

  test.each([new Error('failed at /srv/x'), new PublicMessageError('failed at /srv/x')])(
    'shows the plain line for a %p that says nothing public',
    error => {
      expect(formatPublicFailure(error, 'The step failed.')).toBe(
        '⚠️ The step failed. The server log has the details.'
      );
    }
  );

  test('masks a credential value a raiser let through', () => {
    const secret = 'ghs_publicmessagesecret';
    const error = new PublicMessageError('x', { publicMessage: `Refused ${secret}.` });
    expect(formatPublicFailure(error, 'Not used.')).not.toContain(secret);
  });
});

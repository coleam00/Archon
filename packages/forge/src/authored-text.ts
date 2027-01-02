/**
 * Which text of a forge write its author wrote for people to read, and the masking of the
 * secrets in it before anything is sent.
 */
import { redactAuthoredText } from '@archon/paths/credential-redaction';
import { isMutationRequest, type ForgeMutationRequest, type ForgeRequest } from './operations';

type MutationRequestOf<Op extends ForgeMutationRequest['op']> = Extract<
  ForgeMutationRequest,
  { op: Op }
>;
type AuthoredTextMask<Op extends ForgeMutationRequest['op']> = (
  request: MutationRequestOf<Op>,
  mask: (text: string) => string
) => MutationRequestOf<Op>;

/** A write with no authored text: names, ids, paths and file bytes, which must stay exact. */
const exact = <R extends ForgeMutationRequest>(request: R): R => request;

/** Which text of each write its author wrote for people to read. Every write must say. */
const authoredText: { [Op in ForgeMutationRequest['op']]: AuthoredTextMask<Op> } = {
  'pr.create': (r, mask) => ({ ...r, title: mask(r.title), body: mask(r.body) }),
  // An edit may name only one of the two; the other stays absent.
  'pr.edit': (r, mask) => ({
    ...r,
    ...(r.title === undefined ? {} : { title: mask(r.title) }),
    ...(r.body === undefined ? {} : { body: mask(r.body) }),
  }),
  'workitem.edit-body': (r, mask) => ({ ...r, body: mask(r.body) }),
  'pr.thread.reply': (r, mask) => ({ ...r, body: mask(r.body) }),
  // The marker is the body's first line, so both are masked or a plugin finds them apart.
  'comment.upsert': (r, mask) => ({ ...r, marker: mask(r.marker), body: mask(r.body) }),
  'workitem.comment.upsert': (r, mask) => ({ ...r, marker: mask(r.marker), body: mask(r.body) }),
  'workitem.create': (r, mask) => ({
    ...r,
    title: mask(r.title),
    marker: mask(r.marker),
    body: mask(r.body),
  }),
  'pr.review.submit': (r, mask) => ({
    ...r,
    summary: mask(r.summary),
    comments: r.comments.map(comment => ({ ...comment, body: mask(comment.body) })),
  }),
  'repo.label.ensure': (r, mask) => ({ ...r, description: mask(r.description) }),
  'pr.merge': exact,
  'checks.rerun': exact,
  'pr.ready': exact,
  'pr.draft': exact,
  'pr.close': exact,
  'pr.push': exact,
  'pr.thread.resolve': exact,
  'workitem.close': exact,
  'workitem.labels.set': exact,
  'workitem.label.add': exact,
  'workitem.label.remove': exact,
  'workitem.assignee.add': exact,
  'workitem.assignee.remove': exact,
  'attachment.put': exact,
};

/** `request` with `mask` applied to each text its author wrote, and everything else as it was. */
function maskAuthoredText(
  request: ForgeMutationRequest,
  mask: (text: string) => string
): ForgeMutationRequest {
  // Keyed by the request's own op, the entry takes that request; TypeScript cannot
  // correlate the table's members with the request union on its own.
  const entry = authoredText[request.op] as AuthoredTextMask<ForgeMutationRequest['op']>;
  return entry(request, mask);
}

/**
 * `request` as the plugin gets it: what a write posts may be public, so its text goes out without
 * secrets, and the plugin's answer is checked against the text it was given. `textMasked` is set
 * when that replaced something. Call it once the write's credential is selected, which registers
 * its token as a secret.
 */
export function withTextMasked(request: ForgeRequest): { sent: ForgeRequest; textMasked?: true } {
  if (!isMutationRequest(request)) return { sent: request };
  let changed = false;
  const sent = maskAuthoredText(request, text => {
    const result = redactAuthoredText(text);
    changed ||= result !== text;
    return result;
  });
  return changed ? { sent, textMasked: true } : { sent };
}

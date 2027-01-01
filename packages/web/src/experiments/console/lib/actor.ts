/**
 * Who did a recorded act and through what, in words. The server's types lose the answerer union
 * to `unknown`; `by` is `{ declared }`, `{ userId }` or null. Only the surface when nobody said
 * who they were.
 */
export function actorText(act: { by?: unknown; byProof?: unknown; via?: unknown }): string {
  const { by, byProof, via } = act;
  const name =
    typeof by === 'object' && by !== null
      ? 'declared' in by
        ? by.declared
        : 'userId' in by
          ? by.userId
          : null
      : null;
  // How the name was established: an operator token, or declared and unchecked.
  const proof = typeof byProof === 'string' ? ` (${byProof})` : '';
  const surface = typeof via === 'string' ? via : 'an unnamed surface';
  return typeof name === 'string' ? `${name}${proof} via ${surface}` : surface;
}

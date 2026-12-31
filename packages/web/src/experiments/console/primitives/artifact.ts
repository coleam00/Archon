/** One artifact file as the viewer shows it. A file that is not text is only offered raw. */
export type ArtifactContent = { kind: 'text'; text: string } | { kind: 'binary' };

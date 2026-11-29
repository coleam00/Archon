// Minimal mirror of the Claude Code mod host types copied into
// plugins/claude-code-attention/hooks/register.ts. Claude Code ships no npm declaration for
// mods, so this checked-in fixture is the conformance anchor; the plugin test fails to compile
// when the copy diverges. Source (v2.1.332):
// https://raw.githubusercontent.com/anthropics/claude-code/v2.1.332/mods/types/claude-code.d.ts

export type ProcessSpawnChunk = {
  stream: 'stdout' | 'stderr';
  text: string;
};

export type ProcessSpawnResult = {
  code: number | null;
  signal: string | null;
};

export type HookStream<C, R> = AsyncGenerator<C, R> & {
  readonly result: Promise<R>;
};

import { z } from 'zod';

/**
 * The surface a write or answer came through, recorded as an audit fact: `cli`, `api`,
 * `chat_tool` (the chat agent's operation tools), `mcp` (the server's MCP tools), a chat
 * platform's id such as `slack`, or `engine` for what the engine records by itself
 * (`ENGINE_RECORD_SURFACE`).
 * The surface's own code sets it; nothing infers it, and it never names or classifies who
 * acted. A string rather than an enum because chat platforms are pluggable, and so a reader
 * built before a new surface existed still reads its records.
 */
export const recordSurfaceSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u);
export type RecordSurface = z.infer<typeof recordSurfaceSchema>;

/**
 * The surface of a record the engine makes by itself, with no operator behind it. No chat
 * plugin can take the name (`RESERVED_CHAT_PLATFORMS`).
 */
export const ENGINE_RECORD_SURFACE = 'engine' satisfies RecordSurface;

/**
 * Chat attachment limits and client-side filtering. The server is the authoritative
 * upload validator (`api-message-dispatch.ts`); the console may not import it, so these
 * rules restate it and `scripts/upload-rules-conformance.test.ts` fails if they differ.
 */

export const MAX_FILES = 5;
export const MAX_FILE_MB = 10;
export const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024;

/** Accepted by MIME type, besides every `text/*`. */
export const BINARY_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'application/json',
]);

/** Accepted by extension when the MIME type is empty or `application/*`. */
export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md',
  '.txt',
  '.csv',
  '.xml',
  '.html',
  '.htm',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.env',
  '.log',
  '.css',
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.py',
  '.rb',
  '.go',
  '.java',
  '.c',
  '.cpp',
  '.cc',
  '.cxx',
  '.h',
  '.hpp',
  '.cs',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.rs',
  '.swift',
  '.kt',
  '.scala',
  '.r',
  '.sql',
]);

/** Comma-separated string for the file input's `accept` attribute. */
export const ACCEPTED_EXTENSIONS = [
  ...['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf'],
  ...TEXT_EXTENSIONS,
].join(',');

/** True if the server will take the file's type. */
export function isAcceptedFileType(file: File): boolean {
  // Strip any `;charset=…` parameter — some sources (and Bun's File) append one.
  const mime = (file.type.split(';')[0] ?? '').trim().toLowerCase();
  if (mime.startsWith('text/') || BINARY_MIME_TYPES.has(mime)) return true;
  if (mime && !mime.startsWith('application/')) return false;
  const dot = file.name.lastIndexOf('.');
  return dot !== -1 && TEXT_EXTENSIONS.has(file.name.slice(dot).toLowerCase());
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${String(Math.round(bytes / 1024))} KB`;
  return `${String(Math.round(bytes / (1024 * 1024)))} MB`;
}

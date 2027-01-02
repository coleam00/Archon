/**
 * The files sent with a chat message, from the console or a chat plugin: which are allowed, and
 * where they are until the reply ends.
 */
import { randomUUID } from 'crypto';
import { mkdir, unlink, writeFile } from 'fs/promises';
import { basename, join } from 'path';
import type { AttachedFile } from '@archon/core';
import { createLogger, getArchonHome } from '@archon/paths';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  return (cachedLog ??= createLogger('message-files'));
}

/** Maximum allowed upload size per file (10 MB) */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Maximum number of files per message (enforced server-side) */
export const MAX_FILES_PER_MESSAGE = 5;
/**
 * Binary (non-text) MIME types explicitly allowed for upload.
 * All text/* types are accepted separately via isAllowedUploadType().
 */
export const ALLOWED_UPLOAD_BINARY_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  // application/json is a structured text type browsers may report for .json files
  'application/json',
]);

/** Text and code extensions accepted when the MIME type is empty or `application/*`. */
export const ALLOWED_UPLOAD_EXTENSIONS = new Set([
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

/** The one MIME cleanup: the type the upload rule checks is the type an attachment is stored with. */
function normalizeUploadMime(mimeType: string): string {
  return (mimeType.split(';')[0] ?? '').trim().toLowerCase() || 'application/octet-stream';
}

/**
 * Returns true if the file is allowed for upload. The console's `isAcceptedFileType`
 * restates this rule; `scripts/upload-rules-conformance.test.ts` holds the two together.
 */
export function isAllowedUploadType(mimeType: string, fileName: string): boolean {
  const mime = normalizeUploadMime(mimeType);
  // All text/* types are acceptable (covers .md, .py, .rs, .go, .sh, .yaml, etc.)
  if (mime.startsWith('text/')) return true;
  if (ALLOWED_UPLOAD_BINARY_MIME_TYPES.has(mime)) return true;
  // Code and config files arrive with no type or an `application/*` one: the browser
  // picks it, or the multipart parser guesses it from the name. The extension decides.
  if (!mime.startsWith('application/')) return false;
  const dotIndex = fileName.lastIndexOf('.');
  return dotIndex !== -1 && ALLOWED_UPLOAD_EXTENSIONS.has(fileName.slice(dotIndex).toLowerCase());
}

/** Why a message may not carry `count` files, or undefined when it may. */
export function tooManyFiles(count: number): string | undefined {
  return count > MAX_FILES_PER_MESSAGE
    ? `Maximum ${MAX_FILES_PER_MESSAGE.toString()} files per message`
    : undefined;
}

/**
 * Stores the files of one message until its reply ends, or says why they are refused. Whoever
 * calls it removes them with `removeUploadedFiles`. All messages share one folder: each stored
 * name starts with a UUID.
 */
export async function persistUploadedFiles(
  fileEntries: File[]
): Promise<
  { ok: true; savedFiles: AttachedFile[] } | { ok: false; status: 400 | 500; error: string }
> {
  const tooMany = tooManyFiles(fileEntries.length);
  if (tooMany !== undefined) return { ok: false, status: 400, error: tooMany };

  // Validate all files before writing any to disk.
  for (const entry of fileEntries) {
    const displayName = basename(entry.name).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!isAllowedUploadType(entry.type, entry.name)) {
      return {
        ok: false,
        status: 400,
        error: `File "${displayName}" has an unsupported type: ${entry.type}`,
      };
    }
    if (entry.size > MAX_UPLOAD_BYTES) {
      return {
        ok: false,
        status: 400,
        error: `File "${displayName}" exceeds the 10 MB size limit`,
      };
    }
  }

  const uploadDir = join(getArchonHome(), 'artifacts', 'uploads');
  const savedFiles: AttachedFile[] = [];
  try {
    await mkdir(uploadDir, { recursive: true });
    for (const entry of fileEntries) {
      const fileId = randomUUID();
      const safeName = basename(entry.name).replace(/[^a-zA-Z0-9._-]/g, '_');
      const filePath = join(uploadDir, `${fileId}_${safeName}`);
      await writeFile(filePath, Buffer.from(await entry.arrayBuffer()));
      savedFiles.push({
        path: filePath,
        name: safeName || fileId,
        mimeType: normalizeUploadMime(entry.type),
        size: entry.size,
      });
    }
  } catch (writeErr: unknown) {
    await removeUploadedFiles(savedFiles);
    getLog().error({ err: writeErr }, 'upload.write_failed');
    return {
      ok: false,
      status: 500,
      error: 'Failed to save uploaded file. Check available disk space.',
    };
  }

  return { ok: true, savedFiles };
}

/** Removes stored files. One that stays is logged and fails nothing: the reply is over. */
export async function removeUploadedFiles(files: readonly AttachedFile[]): Promise<void> {
  for (const { path } of files) {
    await unlink(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') getLog().warn({ err, filePath: path }, 'upload.cleanup_failed');
    });
  }
}

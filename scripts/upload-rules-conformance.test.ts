/**
 * The console filters attachments before the send and the server checks them again.
 * The console may not import server code, so it restates the server's upload rules;
 * this test fails when the two differ.
 */
import { describe, expect, test } from 'bun:test';
import * as server from '../packages/server/src/routes/api-message-dispatch';
import * as web from '../packages/web/src/experiments/console/primitives/file';

describe('console and server upload rules', () => {
  test('have the same file count and size limits', () => {
    expect(web.MAX_FILES).toBe(server.MAX_FILES_PER_MESSAGE);
    expect(web.MAX_FILE_BYTES).toBe(server.MAX_UPLOAD_BYTES);
  });

  test('list the same binary types and extensions', () => {
    expect([...web.BINARY_MIME_TYPES].sort()).toEqual(
      [...server.ALLOWED_UPLOAD_BINARY_MIME_TYPES].sort()
    );
    expect([...web.TEXT_EXTENSIONS].sort()).toEqual([...server.ALLOWED_UPLOAD_EXTENSIONS].sort());
  });

  test('give every name and MIME type the same answer', () => {
    const names = [
      ...server.ALLOWED_UPLOAD_EXTENSIONS,
      ...['.png', '.pdf', '.svg', '.heic', '.bmp', '.zip', ''],
    ].flatMap(extension => [`a${extension}`, `A${extension.toUpperCase()}`, extension || '.']);
    const types = [
      ...server.ALLOWED_UPLOAD_BINARY_MIME_TYPES,
      ...['', 'text/plain', 'Text/Plain;charset=utf-8', 'application/json;charset=utf-8'],
      ...['application/yaml', 'application/octet-stream', 'image/svg+xml', 'image/heic'],
      ...['image/bmp', 'video/mp2t'],
    ];
    const differing = names.flatMap(name =>
      types
        .map(type => new File(['x'], name, { type }))
        .filter(
          file => web.isAcceptedFileType(file) !== server.isAllowedUploadType(file.type, file.name)
        )
        .map(file => `${file.name} ${file.type}`)
    );
    expect(differing).toEqual([]);
  });
});

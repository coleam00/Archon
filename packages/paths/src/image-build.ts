/**
 * Which build of Archon's Docker image this container runs. The image has no other mark of its
 * own: two builds from the repository can report the same version, and the image carries no git.
 * The Dockerfile's last layer writes it through `writeImageBuild`, so it changes when any layer
 * before it does, and an image built on this one inherits it.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';

const IMAGE_BUILD_PATH = '/opt/archon/image-build.json';

const imageBuildSchema = z.object({
  /** Random for each build: a rebuild on a newer base image is another image too. */
  id: z.string().min(1),
  /** The release tag the image was published as, null for one built from the repository. */
  release: z.string().nullable(),
});
export type ImageBuild = z.infer<typeof imageBuildSchema>;

export function writeImageBuild(release: string | null): void {
  const build: ImageBuild = { id: randomUUID(), release };
  mkdirSync(dirname(IMAGE_BUILD_PATH), { recursive: true });
  writeFileSync(IMAGE_BUILD_PATH, `${JSON.stringify(build)}\n`);
}

/** Undefined when the image names no build: an older one, or one not built by our Dockerfile. */
export function readImageBuild(): ImageBuild | undefined {
  let text: string;
  try {
    text = readFileSync(IMAGE_BUILD_PATH, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return imageBuildSchema.parse(JSON.parse(text));
}

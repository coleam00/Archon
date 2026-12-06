/**
 * Notice for a bundled chat adapter that no maintainer owns. It warns; the feature
 * keeps working, and no removal is scheduled.
 */
export function deprecatedNotice(name: string): string {
  return (
    `${name} is deprecated: no Archon maintainer owns it. It keeps working, but fixes are not ` +
    'guaranteed. For a version you control, build your own plugin: ' +
    'https://archon.diy/guides/publishing-plugins/'
  );
}

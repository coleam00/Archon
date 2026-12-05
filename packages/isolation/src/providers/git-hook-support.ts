/**
 * Test-only probe: does the installed git run hooks defined in config and list them?
 *
 * `hook.<name>.command` and `git hook list` arrived together in a newer git than some
 * supported installs carry. On an older git the hook probe exits 129, so the provider
 * treats every checkout as hooked and keeps it; tests that prove the newer path skip
 * there instead of failing. The probe asks git itself rather than parsing its version.
 */
export const gitListsConfiguredHooks =
  Bun.spawnSync(
    [
      'git',
      '-c',
      'hook.archon-probe.event=post-checkout',
      '-c',
      'hook.archon-probe.command=true',
      'hook',
      'list',
      'post-checkout',
    ],
    // Tests run from a checkout, so this file's directory is inside a repository.
    { cwd: import.meta.dir, stdout: 'ignore', stderr: 'ignore' }
  ).exitCode === 0;

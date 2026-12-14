/**
 * Environment keys that decide the Archon home: ARCHON_HOME directly, ARCHON_DOCKER,
 * WORKSPACE_PATH and HOME through `isDocker`, HOME and USERPROFILE (Windows) through
 * `os.homedir()` for the default `~/.archon`, and ARCHON_INSTALL_HOME, which carries the
 * home when ARCHON_HOME is blank (an agent node's env, see `agentArchonHomeEnv`). Every
 * list of keys that must not move, or must carry, the home is built from this one. A conformance test in
 * home-paths.test.ts fails when `getArchonHome` reads a key not listed here.
 *
 * This module imports nothing. The CWD env strip reads these keys at boot, before the
 * logger may load: the logger reads LOG_LEVEL when it loads, so loading it before the
 * strip would let a repository's root `.env` set Archon's log level.
 */
export const ARCHON_HOME_INPUT_KEYS = [
  'ARCHON_HOME',
  'HOME',
  'USERPROFILE',
  'ARCHON_DOCKER',
  'WORKSPACE_PATH',
  'ARCHON_INSTALL_HOME',
] as const;

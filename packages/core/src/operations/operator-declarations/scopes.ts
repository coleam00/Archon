/** The reasons `--chat-project-id` does not apply that more than one family states. */

/** Why `--chat-project-id` does not apply to an operation on a ref. */
export const REF_SCOPE =
  'a ref: a ref names one item across the install, and project scope on refs comes in a later change.';

/** Why `--chat-project-id` does not apply to an operation on a run target. */
export const RUN_TARGET_SCOPE =
  'a run target: it names its run, or its project, itself, and project scope on run targets comes in a later change.';

/** Why `--chat-project-id` does not apply to an operation over the whole install. */
export const INSTALL_SCOPE = 'this command: it covers every project registered in the install.';

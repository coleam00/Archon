/**
 * The one parser of a Git remote URL into host, port and repository path. It
 * reads what a remote names and decides nothing: each caller applies its own
 * policy (which hosts it serves, how many path segments a repository has).
 *
 * A local path names no URL form and comes back unrecognized, as does anything
 * else this parser cannot read with certainty.
 */

// The URL schemes Git's documentation lists, `git+ssh` and `ssh+git` read as `ssh`.
const URL_FORMS = ['ssh', 'git', 'http', 'https', 'ftp', 'ftps', 'file'] as const;

/** How a remote is written: Git's scp-like `[user@]host:path`, or a URL scheme. */
export type GitRemoteForm = 'scp' | (typeof URL_FORMS)[number];

export interface GitRemote {
  form: GitRemoteForm;
  /**
   * The login of an `scp` or `ssh` remote. An http(s) userinfo is a credential,
   * so it is never kept, and a password is dropped from every form.
   */
  sshUser: string | undefined;
  /** Lowercased host; an IPv6 literal keeps its brackets. Empty only for `file:///path`. */
  host: string;
  /** The port as a number, even when it is the scheme's default. */
  port: number | undefined;
  /**
   * The authority as written, `host[:port]` without the user: case and leading
   * zeros kept. Use it where the spelling is stored, such as a directory name.
   */
  authority: string;
  /**
   * The repository path as written, without the leading slash. An http(s)
   * remote's query and fragment are dropped; elsewhere `?` and `#` are kept.
   */
  path: string;
  /** `path` split on `/`, without empty segments, with a trailing `.git` removed. */
  segments: string[];
}

export type ParsedGitRemote = { ok: true; remote: GitRemote } | { ok: false };

const UNRECOGNIZED: ParsedGitRemote = { ok: false };

const URL_REMOTE =
  /^([a-z][a-z\d+.-]*):\/\/(?:([^@/?#]*)@)?(\[[^\]/?#]+\]|[^:/?#@[\]\s]*)(?::(\d*))?([/?#].*)?$/i;

// Git reads `host:path` as scp-like only when no slash comes before the colon.
// The path may hold spaces; the trimmed value cannot end in one.
const SCP_REMOTE = /^(?:([^@/:\s]+)@)?(\[[^\]/]+\]|[^@/:[\]\s]+):(.+)$/;

export function parseGitRemote(remote: string): ParsedGitRemote {
  const value = remote.trim();
  const url = URL_REMOTE.exec(value);
  if (url) return urlRemote(url);
  if (value.includes('://')) return UNRECOGNIZED;
  const scp = SCP_REMOTE.exec(value);
  if (!scp) return UNRECOGNIZED;
  const [, user, host, path] = scp;
  // `C:/repo` and `C:\repo` are Windows drive paths, not a host named C.
  if (/^[A-Za-z]$/.test(host) && /^[/\\]/.test(path)) return UNRECOGNIZED;
  return recognized({ form: 'scp', sshUser: user, host, port: undefined, authority: host, path });
}

function urlRemote([, scheme, userinfo, host, port, rest = '']: RegExpExecArray): ParsedGitRemote {
  const lowered = scheme.toLowerCase();
  const name = lowered === 'git+ssh' || lowered === 'ssh+git' ? 'ssh' : lowered;
  const form = URL_FORMS.find(candidate => candidate === name);
  if (!form || (host === '' && form !== 'file')) return UNRECOGNIZED;
  // Only http(s) has a query and a fragment; in every other form `?` and `#`
  // are literal path characters, as Git reads them.
  const path = form === 'http' || form === 'https' ? rest.replace(/[?#].*$/, '') : rest;
  if (path !== '' && !path.startsWith('/')) return UNRECOGNIZED;
  return recognized({
    form,
    sshUser: form === 'ssh' ? userinfo?.split(':')[0] || undefined : undefined,
    host,
    port: port ? Number(port) : undefined,
    authority: port ? `${host}:${port}` : host,
    path: path.slice(1),
  });
}

function recognized(remote: Omit<GitRemote, 'segments'>): ParsedGitRemote {
  const segments = remote.path.split('/').filter(segment => segment !== '');
  const last = segments.pop()?.replace(/\.git$/, '');
  if (last) segments.push(last);
  return { ok: true, remote: { ...remote, host: remote.host.toLowerCase(), segments } };
}

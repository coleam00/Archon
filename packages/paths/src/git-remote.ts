import { escapeRegExp } from './regexp';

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

/** Where a remote points. It never holds a password, a token or an http(s) userinfo. */
export interface RemoteLocation {
  /** Lowercased host; an IPv6 literal keeps its brackets. Empty only for `file:///path`. */
  host: string;
  /** `host[:port]` for comparing servers: the port is left out when it is the scheme's default. */
  endpoint: string;
  /** The port as written, also when it is the scheme's default. Undefined when none is written. */
  port: number | undefined;
  /**
   * The repository path without the leading slash of a URL, trailing slashes and a
   * trailing `.git`. The query and fragment of an http(s) or `other` remote are
   * dropped; elsewhere `?` and `#` are kept.
   */
  repository: string;
  /** `repository` split on `/`, without empty segments. */
  segments: string[];
}

export interface GitRemote extends RemoteLocation {
  form: GitRemoteForm;
  /**
   * The login of an `scp` or `ssh` remote. An http(s) userinfo is a credential,
   * so it is never kept, and a password is dropped from every form.
   */
  sshUser: string | undefined;
  /**
   * The authority as written, `host[:port]` without the user: case and leading
   * zeros kept. Use it where the spelling is stored, such as a directory name.
   */
  authority: string;
  /** `repository` as written, with its trailing slashes and `.git`. */
  path: string;
}

/**
 * `other` names a host but is no remote Git itself can fetch: a scheme only a
 * remote helper serves (`s3://bucket/app`), or `git@host:` without a path.
 */
export type ParsedGitRemote =
  | { kind: 'git'; remote: GitRemote }
  | { kind: 'other'; remote: RemoteLocation }
  | { kind: 'unrecognized' };

const UNRECOGNIZED: ParsedGitRemote = { kind: 'unrecognized' };

const DEFAULT_PORTS: Partial<Record<GitRemoteForm, number>> = {
  ssh: 22,
  http: 80,
  https: 443,
  ftp: 21,
  git: 9418,
};

// Both patterns admit only host name characters in a host, so text that is not a
// host name never reaches a caller that shows, logs or compares the host.

// A URL's userinfo runs to the last `@`: an email address is a valid login.
const URL_REMOTE =
  /^([a-z][a-z\d+.-]*):\/\/(?:([^/?#]*)@)?(\[[\da-f:.]+(?:%[\w.-]+)?\]|[\w.\-\u0080-\uffff]*)(?::(\d*))?(?:\/([^?#]*(?:[?#].*)?)|[?#].*)?$/i;

// Git reads `host:path` as scp-like only when no slash comes before the colon.
// The path may hold spaces; the trimmed value cannot end in one. Brackets hold an
// IPv6 address or `host:port`.
const SCP_REMOTE = /^(?:([^@/:\s]+)@)?(\[[\w.:%-]+\]|[\w.\-\u0080-\uffff]+):(.*)$/;

export function parseGitRemote(remote: string): ParsedGitRemote {
  const value = remote.trim();
  const url = URL_REMOTE.exec(value);
  if (url) return urlRemote(url);
  if (value.includes('://')) return UNRECOGNIZED;
  const scp = SCP_REMOTE.exec(value);
  if (!scp) return UNRECOGNIZED;
  const [, sshUser, host, path] = scp;
  // `C:/repo` and `C:\repo` are Windows drive paths, not a host named C.
  if (!sshUser && /^[A-Za-z]$/.test(host) && /^(?:[/\\]|$)/.test(path)) return UNRECOGNIZED;
  const at = location({ host, port: '', path, defaultPort: undefined });
  return path === ''
    ? { kind: 'other', remote: at }
    : { kind: 'git', remote: { ...at, form: 'scp', sshUser, authority: host, path } };
}

function urlRemote([
  ,
  scheme,
  userinfo,
  host,
  port = '',
  rest = '',
]: RegExpExecArray): ParsedGitRemote {
  const lowered = scheme.toLowerCase();
  const name = lowered === 'git+ssh' || lowered === 'ssh+git' ? 'ssh' : lowered;
  const form = URL_FORMS.find(candidate => candidate === name);
  const http = form === 'http' || form === 'https';
  if (host === '' && form !== 'file') return UNRECOGNIZED;
  // An HTTP client maps a non-ASCII host to an ASCII one: `github。com` is github.com.
  if (http && /[^\x21-\x7e]/.test(host)) return UNRECOGNIZED;
  // In Git's own non-http forms `?` and `#` are literal path characters. A query
  // can carry a token, so every other form drops it.
  const path = form && !http ? rest : rest.replace(/[?#].*$/, '');
  const at = location({ host, port, path, defaultPort: form && DEFAULT_PORTS[form] });
  if (!form) return { kind: 'other', remote: at };
  const sshUser = form === 'ssh' ? userinfo?.split(':')[0] || undefined : undefined;
  const authority = port ? `${host}:${port}` : host;
  return { kind: 'git', remote: { ...at, form, sshUser, authority, path } };
}

function location(parts: {
  host: string;
  port: string;
  path: string;
  defaultPort: number | undefined;
}): RemoteLocation {
  const host = parts.host.toLowerCase();
  const port = parts.port ? Number(parts.port) : undefined;
  const repository = parts.path.replace(/\/+$/, '').replace(/\.git$/, '');
  return {
    host,
    endpoint: port === undefined || port === parts.defaultPort ? host : `${host}:${port}`,
    port,
    repository,
    segments: repository.split('/').filter(segment => segment !== ''),
  };
}

/**
 * `url` with its repository path replaced: transport, login, host, port and a trailing `.git`
 * stay as written. Null when `url` names no repository on a host (a local path, or a remote the
 * parser cannot read), when an http(s) query or fragment follows its path, or when
 * `repository` would not read back as it was given.
 */
export function withRepository(url: string, repository: string): string | null {
  const value = url.trim();
  const parsed = parseGitRemote(value);
  if (parsed.kind !== 'git' || parsed.remote.form === 'file') return null;
  const { form, path, endpoint, repository: current } = parsed.remote;
  if ((form === 'http' || form === 'https') && /[?#]/.test(value)) return null;
  const segments = repository.split('/');
  if (/[\s?#\\]/.test(repository) || segments.some(part => ['', '.', '..'].includes(part)))
    return null;
  const root = /^\/*/.exec(path)?.[0] ?? '';
  const replaced =
    value.slice(0, value.length - path.length) + root + repository + path.slice(current.length);
  const read = parseGitRemote(replaced);
  return read.kind === 'git' &&
    read.remote.endpoint === endpoint &&
    read.remote.repository === root + repository
    ? replaced
    : null;
}

/** An address split at its login, or null for a local path, which has none. */
function splitLogin(address: string): { scheme: string; login: string; rest: string } | null {
  const url = /^([^/]*:\/\/)(.*)$/s.exec(address);
  const isPath = url
    ? /^\s*file:/i.test(address)
    : /^[a-z]:[\\/]/i.test(address) || !/^[^/\\]*:/.test(address);
  if (isPath) return null;
  const [, scheme, body] = url ?? [address, '', address];
  // A `/` can sit in a URL's login only after its password's `:`, since a password may
  // hold one unescaped: then the login runs to the last `@`. Otherwise it ends at the
  // last `@` before the first `/`, where a URL parser ends it, so `host/one@v2.git` has
  // none, and neither has `https://tok/en@host`, whose host git reads as `tok`.
  // `host:443/path@x` still reads as a login and is over-masked, on purpose: from the
  // text it cannot be told from an all-digit password with a `/`, `user:1234/5@host`.
  const login = (url ? /^(?=[^/]*:).*@|^[^/]*@/s : /^(?:[^/:]*|[^/]*)@/).exec(body)?.[0] ?? '';
  return { scheme, login, rest: body.slice(login.length) };
}

/**
 * `address` as it may be shown or logged: its login and anything after `?` or `#`
 * become `***`. Only the login `git` stays, since a token can stand in any other
 * login. A local path comes back unchanged. This works on the text and not on the
 * parse, so an address the parser cannot read is masked too.
 */
export function maskRemoteCredentials(address: string): string {
  const split = splitLogin(address);
  if (!split) return address;
  const { scheme, login, rest } = split;
  // An `@` after `?` or `#` may end a login or sit in a query, so no part is safe to show.
  if (/[?#]/.test(login)) return `${scheme}***`;
  const shown = login === '' || login === 'git@' ? login : '***@';
  return `${scheme}${shown}${rest.replace(/([?#]).+$/s, '$1***')}`;
}

/** Whether `address` was masked by {@link maskRemoteCredentials}, so it no longer names the remote. */
export function isMaskedRemote(address: string): boolean {
  return /(?:^|:\/\/)\*{3}(?:@|$)|[?#]\*{3}$/.test(address.trim());
}

/**
 * The parts of an address that may be secret, also as ssh receives them: percent-decoded.
 * They cover every login a client may read from a URL, ending at any `@` before the
 * first `/`, `?` or `#` (git takes the first, a URL parser the last), plus the wider
 * login of {@link splitLogin}.
 */
function secretParts(address: string): string[] {
  const split = splitLogin(address);
  if (!split) return [];
  const logins = [split.login.slice(0, -1)];
  if (split.scheme !== '') {
    const body = split.login + split.rest;
    const end = body.search(/[/?#]/);
    for (let at = body.indexOf('@'); at !== -1 && (end === -1 || at < end); ) {
      logins.push(body.slice(0, at));
      at = body.indexOf('@', at + 1);
    }
  }
  const parts = [
    ...logins.flatMap(login =>
      login === 'git' ? [] : [login, login.slice(login.indexOf(':') + 1)]
    ),
    /[?#](.+)$/s.exec(split.rest)?.[1] ?? '',
  ];
  const decoded = parts.map(part => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  // A part the masked address still prints, such as an owner login that is also a path
  // segment (`org@dev.azure.com/org/...`), is public: masking it elsewhere protects nothing.
  const shown = maskRemoteCredentials(address);
  return [...new Set([...parts, ...decoded])]
    .filter(part => part !== '' && shown.search(asWord(part)) === -1)
    .sort((a, b) => b.length - a.length);
}

/** `part` where it stands as a word: not inside a longer run of word characters. */
function asWord(part: string): RegExp {
  return new RegExp(`(?<!\\w)${escapeRegExp(part)}(?!\\w)`, 'g');
}

/**
 * The characters {@link maskRemoteCredentialsInText} can act on with no addresses. The address
 * rule needs no trigger, so do not gate a call that passes addresses on this. Callers that
 * need a cheap gate before masking, such as a JSON log line before per-string decoding, use
 * {@link mayHoldRemoteCredential} rather than restating this set.
 */
const REMOTE_CREDENTIAL_TRIGGER = /[@?#]/;

/** Whether `text` holds a character a rule in {@link maskRemoteCredentialsInText} keys on with no addresses. */
export function mayHoldRemoteCredential(text: string): boolean {
  return REMOTE_CREDENTIAL_TRIGGER.test(text);
}

/**
 * `text`, such as a failed command and its output, with every remote address in it
 * masked by {@link maskRemoteCredentials}. `addresses` are ones the caller knows: their
 * secret parts are masked wherever they stand as a word, also outside the address,
 * unless the masked address prints them anyway.
 */
export function maskRemoteCredentialsInText(
  text: string,
  addresses: readonly string[] = []
): string {
  let masked = text;
  for (const address of addresses) {
    masked = masked.replaceAll(address, () => maskRemoteCredentials(address));
    for (const part of secretParts(address)) {
      masked = masked.replace(asWord(part), '***');
    }
  }
  // The lookbehinds start a match only where a word starts, so a long line stays cheap.
  return (
    masked
      // A bare `#anchor` stays: forges print documentation links in their errors.
      .replace(/(?<![a-z\d+.:-])[a-z\d+.:-]+:\/\/[^\s'"`<>]+/gi, url =>
        /[@?]/.test(url) ? maskRemoteCredentials(url) : url
      )
      // ssh names its target without a scheme: `login@host: Permission denied`.
      .replace(/^(?!git@[^\s@]+: )\S+@(?=[^\s@]+: )/gm, '***@')
      .replace(/(?<![^\s'"`@/])[^\s'"`@/:]+:[^\s'"`/]*@/g, '***@')
      // `host:path?query`, as git names an SSH shorthand it could not push to.
      .replace(/(?<![^\s'"`@])([^\s'"`@/:]+:(?!\/\/)[^\s'"`?#]*[?#])[^\s'"`]+/g, '$1***')
  );
}

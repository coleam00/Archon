import { parseGitRemote, type GitRemote, type GitRemoteForm } from '@archon/paths/git-remote';

/**
 * Preserve remote identity before WHATWG URL normalization drops default ports and dot segments.
 * This is for a plugin that reads a URL remote, and for checking a declared alias key. Dispatch
 * reads the host of a remote through `parseGitRemote`.
 */
export function parseRemoteUrl(value: string): { url: URL; host: string; pathname: string } {
  const url = new URL(value);
  const parts = /^[a-z][a-z\d+.-]*:\/\/([^/\\?#]*)([^?#]*)/i.exec(value);
  if (!parts) throw new TypeError('Remote URL must contain an authority');
  const port = /:(\d+)$/.exec(parts[1]);
  const host = port ? `${url.hostname}:${Number(port[1])}` : url.host;
  return { url, host: host.toLowerCase(), pathname: parts[2] };
}

/** The forms of remote a forge can serve: not a file, and not a bare FTP download. */
const FORGE_FORMS: Record<GitRemoteForm, boolean> = {
  scp: true,
  ssh: true,
  git: true,
  http: true,
  https: true,
  ftp: false,
  ftps: false,
  file: false,
};

function forgeRemote(remote: string): GitRemote | undefined {
  const parsed = parseGitRemote(remote);
  return parsed.kind === 'git' && FORGE_FORMS[parsed.remote.form] ? parsed.remote : undefined;
}

/**
 * The forge authority a remote names, or undefined for a local path or a remote no forge serves.
 * A port written in the remote stays, also when it is the default: a host claim may name it.
 */
export function remoteHost(remote: string | null): string | undefined {
  const parsed = remote === null ? undefined : forgeRemote(remote);
  if (!parsed) return undefined;
  return parsed.port === undefined ? parsed.host : `${parsed.host}:${parsed.port}`;
}

/**
 * The port an SSH remote writes, or undefined for any other remote. It is the port of the SSH
 * server, not of the forge's web address: the default one names the same server as no port, and
 * any other may be another forge on the same host.
 */
export function sshRemotePort(
  remote: string
): { host: string; port: number; isDefault: boolean } | undefined {
  const parsed = forgeRemote(remote);
  if (parsed?.form !== 'ssh' || parsed.port === undefined) return undefined;
  const { host, port, endpoint } = parsed;
  return { host, port, isDefault: endpoint === host };
}

/** The bare host an HTTPS remote on the default port names, or undefined for any other remote. */
export function httpsDefaultPortRemoteHost(remote: string): string | undefined {
  const parsed = forgeRemote(remote);
  // HTTPS :443 used to select bare-host claims before explicit ports were preserved.
  return parsed?.form === 'https' && parsed.port === 443 ? parsed.host : undefined;
}

/**
 * `remote` without the userinfo of a `scheme://` URL, where a clone URL can carry a password
 * or token. What the forge routes on (scheme, host, port and path) is kept as written. An
 * scp-like remote or a path has no such part and comes back unchanged.
 */
export function remoteWithoutCredentials(remote: string): string {
  return remote.replace(/^([a-z][a-z\d+.-]*:\/\/)[^/\\?#]*@/i, '$1');
}

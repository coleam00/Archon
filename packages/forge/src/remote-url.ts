/** Preserve remote identity before WHATWG URL normalization drops default ports and dot segments. */
export function parseRemoteUrl(value: string): { url: URL; host: string; pathname: string } {
  const url = new URL(value);
  const parts = /^[a-z][a-z\d+.-]*:\/\/([^/\\?#]*)([^?#]*)/i.exec(value);
  if (!parts) throw new TypeError('Remote URL must contain an authority');
  const port = /:(\d+)$/.exec(parts[1]);
  const host = port ? `${url.hostname}:${Number(port[1])}` : url.host;
  return { url, host: host.toLowerCase(), pathname: parts[2] };
}

/** The bare host an HTTPS remote on the default port names, or undefined for any other remote. */
export function httpsDefaultPortRemoteHost(remote: string): string | undefined {
  try {
    const { url, host } = parseRemoteUrl(remote.trim());
    // HTTPS :443 used to select bare-host claims before explicit ports were preserved.
    if (url.protocol === 'https:' && host === `${url.hostname}:443`) {
      // The URL parser already lowercases the host of a special scheme, so this module needs
      // no host normalizer of its own; importing the forge's would cycle through its schemas.
      return url.hostname;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * `remote` without the userinfo of a `scheme://` URL, where a clone URL can carry a password
 * or token. What the forge routes on (scheme, host, port and path) is kept as written. An
 * scp-like remote or a path has no such part and comes back unchanged.
 */
export function remoteWithoutCredentials(remote: string): string {
  return remote.replace(/^([a-z][a-z\d+.-]*:\/\/)[^/\\?#]*@/i, '$1');
}

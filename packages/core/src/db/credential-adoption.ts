/**
 * The one-time adoption of the per-user AI credentials older builds stored
 * (`remote_agent_user_provider_keys`) as named install credentials (#6520).
 *
 * Each source row is adopted once, recorded in `remote_agent_credential_adoptions`, so a
 * credential the operator removes later never comes back. The ciphertext is copied as is:
 * the same encryption key reads it. The name is the owning user's display name, lowercased
 * with spaces as hyphens, when that is unique among the vendor's rows; otherwise the user's
 * id. A vendor with exactly one source row gets it as the install default when it has none;
 * a vendor several users stored has no default, so its runs refuse until the operator picks
 * one, rather than silently spending one user's account.
 *
 * The SQL is portable: SQLite runs it from its data migration, and PostgreSQL runs the same
 * text from `migrations/000_combined.sql`, which `credential-adoption.test.ts` checks
 * contains it verbatim. The source table is only read, never changed: older binaries may
 * still use it.
 */

/** Source rows not yet adopted; shared by the adoption and its pending check. */
const UNADOPTED = `NOT EXISTS (
    SELECT 1 FROM remote_agent_credential_adoptions a WHERE a.source_id = k.id
  )`;

const SLUG = "lower(replace(trim(COALESCE(u.display_name, '')), ' ', '-'))";

export const ADOPT_USER_PROVIDER_KEYS_SQL = `INSERT INTO remote_agent_credentials
  (id, vendor, name, kind, api_key_encrypted, oauth_creds_encrypted)
SELECT k.id, k.provider,
  CASE WHEN n.slug <> '' AND length(n.slug) <= 64 AND NOT EXISTS (
      SELECT 1 FROM remote_agent_user_provider_keys k2
      JOIN remote_agent_users u ON u.id = k2.user_id
      WHERE k2.provider = k.provider AND k2.id <> k.id AND ${SLUG} = n.slug
    ) THEN n.slug ELSE CAST(k.user_id AS TEXT) END,
  k.kind, k.api_key_encrypted, k.oauth_creds_encrypted
FROM remote_agent_user_provider_keys k
JOIN (SELECT u.id, ${SLUG} AS slug FROM remote_agent_users u) n ON n.id = k.user_id
WHERE ${UNADOPTED}
ON CONFLICT DO NOTHING;
INSERT INTO remote_agent_credential_defaults (vendor, project_key, credential_name, set_by)
SELECT c.vendor, NULL, c.name, 'adoption'
FROM remote_agent_credentials c
JOIN remote_agent_user_provider_keys k ON k.id = c.id
WHERE ${UNADOPTED}
  AND (SELECT COUNT(*) FROM remote_agent_user_provider_keys k3 WHERE k3.provider = c.vendor) = 1
  AND NOT EXISTS (
    SELECT 1 FROM remote_agent_credential_defaults d
    WHERE d.vendor = c.vendor AND d.project_key IS NULL
  );
INSERT INTO remote_agent_credential_adoptions (source_id)
SELECT k.id FROM remote_agent_user_provider_keys k WHERE ${UNADOPTED};`;

/** True while a source row waits for adoption: the schema is then not current. */
export const PENDING_ADOPTION_SQL = `SELECT 1 FROM remote_agent_user_provider_keys k
WHERE ${UNADOPTED}`;

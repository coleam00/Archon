## A PostgreSQL role with more than 100,000 SCRAM iterations (PR 8928)

**What breaks.** The updated PostgreSQL driver refuses to log in to such a role, and
Archon stops with `exceeds scramMaxIterations of 100000`. PostgreSQL uses 4096
unless someone raised `scram_iterations`, so few installs are affected.

**What to do.** Before you update, lower `scram_iterations` on the PostgreSQL server to
100,000 or fewer. Then set the role's password again, to the same password, because
Archon keeps using the one in `DATABASE_URL`: `ALTER ROLE <role> PASSWORD '<password>';`.
In a URL, special characters in a password are written as codes, such as `%40` for `@`.
Give `ALTER ROLE` the password itself, with each code turned back into its character.

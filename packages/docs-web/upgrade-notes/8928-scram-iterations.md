## A PostgreSQL role with more than 100,000 SCRAM iterations (PR 8928)

**What breaks.** The updated PostgreSQL driver refuses to log in to such a role, and
Archon stops with `exceeds scramMaxIterations of 100000`. PostgreSQL uses 4096
unless someone raised `scram_iterations`, so few installs are affected.

**What to do.** Before you update, set the role's password again with 100,000
iterations or fewer:
`SET scram_iterations = 100000; ALTER ROLE <role> PASSWORD '<password>';`.

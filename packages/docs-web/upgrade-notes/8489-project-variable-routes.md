## HTTP routes for project variables (issue 8489)

**What breaks.** Programs that call the old routes get a 404. A project is now named by its id, name or key.

| Old | New |
|---|---|
| `GET /api/codebases/{id}/env`, answering `keys` | `GET /api/project-env/list?project=<project>`, answering `names` |
| `PUT /api/codebases/{id}/env` with `{key, value}` | `POST /api/project-env/set` with `{project, name, value}` |
| `DELETE /api/codebases/{id}/env/{key}` | `POST /api/project-env/unset` with `{project, name}` |

Setting a variable now refuses an empty value, a value with a NUL byte, and a name with anything but letters, digits and underscores or with a digit first. Removing a variable that is not set answers 404. Variables you already stored are not changed.

**What to do.** Change the calls, or use `archon project env set`, `list` and `unset`. An operator token may now call these routes on an install with web login.

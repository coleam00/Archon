## With a GitHub App, chat has the GitHub access of its project (issue 7115)

Only for installs with a GitHub App. Others change nothing.

**What breaks.** The assistant in chat used the server's own credential, which reached every
repository of the App. It now gets what a run of the same person on the same project gets:

- It can no longer push to a second repository, unless that one is listed for the project.
- A chat without a project has no GitHub access, so the assistant can no longer clone a private
  repository in its shell.
- Where people act as themselves, a person who has not connected has no GitHub access in chat.
- A chat on a GitHub repository where the App is not installed fails with that error.

**What to do.** List the other repositories under
[`githubApp.tokenRepositories`](/adapters/github-app-setup/#what-a-token-reaches). Choose a project
in the chat. To add a private repository, an admin gives the assistant its address: Archon clones
it with the App and registers it. **Add Project** in the console does the same. Let each person run
`archon auth github` once. Install the App on the repository's owner.

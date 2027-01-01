# AGENTS.md

Guidance for agents working **in** this repo.

## Layout

- `projects/<slug>/` — larger incubating projects that may later graduate to standalone repositories.
- `repos/<slug>/` — standalone repositories rolled up here with preserved commit history (lowercase directory names, e.g., `dashviz`, `twostepgps`, `stash`).
- `snippets/<slug>/` — small experiments, API tests, and one-offs that were never standalone repos.
- Keep the repo root lean: only repo-level docs and config belong at root.

## Rolling up a repo into `repos/<slug>/`

1. Clone the source repo into a temporary directory and inspect its branches, tags, releases, workflows, PRs, and issues.
2. **Audit full git history before importing.** This repo is **public**; source repos may be private or have leaked `.env` files, API keys, or large compiled binaries in earlier commits. If needed, scrub them first with `git filter-repo --invert-paths` / `--replace-text`.
3. *(Optional)* If adding a README or rendered screenshot, commit it on top of the source repo's HEAD **before** subdirectory filtering, backdating `GIT_AUTHOR_DATE` and `GIT_COMMITTER_DATE` right after the repo's last original commit (matching original author/timezone).
4. Rewrite all paths under `repos/<slug>/`:
   ```bash
   git filter-repo --force --to-subdirectory-filter repos/<slug>
   ```
5. Merge the filtered history into a new branch (`import/<slug>`) with `--allow-unrelated-histories`:
   ```text
   import: <slug>

   Imported from https://github.com/rudyorre/<orig>
   Original HEAD: <sha>
   Commits: <count>
   ```
6. Open a PR into `main` and note in the PR description to merge with **Create a merge commit** (not Squash or Rebase) so the imported commit history and timestamps are preserved. Never delete the source repo without confirmation after the PR is merged.

## Rules

- This repo is public. Never commit secrets, tokens, or credentials.
- Don't edit source code inside archived `repos/` unless explicitly asked.

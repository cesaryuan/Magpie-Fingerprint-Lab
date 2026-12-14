# Project Workflow Rules

## Git Commit & Push
- After completing requested code changes and confirming relevant checks/tests pass, automatically stage the files modified for the task, create a commit with a concise English imperative message matching the repository's history style, and `git push` to the current branch's upstream without waiting for extra confirmation.
- Do not commit or push if tests fail, if unrelated dirty changes would be swept into the commit, or if a force-push or other destructive git operation would be required.

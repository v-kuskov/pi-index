# Issue tracker: GitHub

Issues and specs for this repo live in GitHub Issues for `v-kuskov/pi-index`.
Use the `gh` CLI for all operations.

## Conventions

- Create: `gh issue create --title "..." --body "..."`
- Read: `gh issue view <number> --comments`
- List: `gh issue list --state open`
- Comment: `gh issue comment <number> --body "..."`
- Label: `gh issue edit <number> --add-label "..."` /
  `--remove-label "..."`
- Close: `gh issue close <number> --comment "..."`

The repository is inferred from `git remote -v`; `gh` does this automatically
when run inside a clone.

## Pull requests as a triage surface

**PRs as a request surface: no.**

External PRs are not included in triage unless this flag is changed to `yes`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --comments`.

## Wayfinding operations

Use a GitHub issue labelled `wayfinder:map` as the map and linked child issues
as tickets. Use GitHub sub-issues and native issue dependencies where available;
otherwise use task-list and `Blocked by: #<n>` conventions in issue bodies.

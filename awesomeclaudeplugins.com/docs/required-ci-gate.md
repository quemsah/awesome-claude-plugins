# Required CI gate for main

The [CI workflow](../../.github/workflows/ci.yml) runs on every pull request targeting `main` and every push to `main`. Its stable final job name is `CI gate`. Do not add a workflow-level path filter or rename this job without migrating the required status check in repository settings.

## Repository settings (owner action)

**Rollout blocker: preserve catalog publishing.** The crawler currently publishes by directly updating the configured Git ref (see [GitHub publisher](../crawler/src/publish/githubGit.ts) and [publication configuration](../crawler/src/config.ts)). The main history contains direct-looking daily dataset refresh commits, for example [12 December](https://github.com/quemsah/awesome-claude-plugins/commit/96fa8185). A newly generated commit has no pre-existing successful CI gate, so enforcing this check on main can reject the publisher's ref update. Confirm the production publication target and migrate any direct-to-main publisher to a PR-based or equivalently pre-validated flow before enabling enforcement. The publication must retain conflict handling, idempotency, and only report completion after the commit is on main. Do not silently add an automation bypass: it would violate the guarantee that all main changes pass CI. Verify a real publication after migration. This PR does not change the crawler or its deployment configuration.

The workflow cannot enforce branch protection by itself. Once the publication prerequisite is satisfied, configure the repository's existing [default-branch ruleset](https://github.com/quemsah/awesome-claude-plugins/rules/10957430) in [Settings → Rules → Rulesets](https://github.com/quemsah/awesome-claude-plugins/settings/rules):

1. Keep the ruleset active, targeting the default branch, and preserve its existing creation/deletion rules.
2. Enable **Require status checks to pass** and select the exact check context `CI gate` from GitHub Actions (pin the GitHub Actions source if offered). Do not require the conditional `app`, `crawler` or individual E2E jobs separately.
3. Keep the bypass list empty, including for administrators and automation. Require a pull request before merging with zero required approvals (once direct publication has migrated); do not introduce required reviews or a merge queue. For protection against stale integration results, enable **Require branches to be up to date before merging**; a PR may then need an update and another CI run when main advances.
4. Save the ruleset. In [Settings → General → Pull Requests](https://github.com/quemsah/awesome-claude-plugins/settings), enable **Allow auto-merge** if it is disabled. This enables opting in per PR; it does not bypass required checks.
5. Verify the saved active rule includes `required_status_checks`, the exact context and intended source, and no bypass actors. Do not grant the CI workflow administration credentials to change these settings.

As of the initial audit, the ruleset only had creation/deletion rules, classic protection reported no required checks, and repository auto-merge was disabled. The repository integration returned HTTP 403 for classic branch-protection details and exposes no administration write action. This document does not apply or verify the settings above.

## Gate contract

| Scenario | Expected check result |
| --- | --- |
| Changed-path detection fails, is cancelled, or returns missing/invalid outputs | Failure or cancelled; never a successful gate |
| UI affected | App checks and all three E2E matrix suites must succeed; the app aggregate must succeed |
| Crawler affected | Crawler build, typecheck, lint, test coverage and integration typecheck must succeed |
| Area unaffected | Its aggregate job must be skipped |
| Both areas unaffected | Only changed-path detection and the gate need to run; gate succeeds |
| An affected job fails, is unexpectedly skipped, or is cancelled | Gate fails or is cancelled; never successful |

The gate uses `always()` so a dependency failure does not silently skip the required gate. A cancelled workflow must be rerun or superseded by a successful run for the current PR head. Do not mark required work `continue-on-error`. The workspace documentation directory is outside the affected-area filters; the root README and other paths explicitly listed in the filters may legitimately trigger tests.

## Verification

A local Bash execution of the current gate step covered all 1,024 combinations of four dependency conclusions (success, failure, cancelled, skipped) and four path-filter values (true, false, empty, invalid). Exactly four combinations succeeded, one for each valid affected-area combination with matching successful or skipped jobs. All 1,020 other combinations failed. This checks the actual shell predicate, not GitHub's server-side branch enforcement.


Existing CI runs demonstrate [successful app checks with crawler skipped](https://github.com/quemsah/awesome-claude-plugins/actions/runs/49007632533), [crawler failure](https://github.com/quemsah/awesome-claude-plugins/actions/runs/49007442885), [cancelled E2E jobs and failed gate](https://github.com/quemsah/awesome-claude-plugins/actions/runs/49007483343), and [success with both areas skipped](https://github.com/quemsah/awesome-claude-plugins/actions/runs/49005676845).

After applying the settings, verify actual enforcement on a disposable PR (never merge intentionally failing changes):

- A documentation-only change under this directory yields a successful gate with package jobs skipped and is eligible for merge.
- A temporary failing test or lint/typecheck error in an affected package produces a failed gate and GitHub refuses the merge, even for an administrator without bypass.
- Revert the temporary error on the PR branch, confirm all affected checks pass, and confirm the merge is allowed (or auto-merge completes if opted in).
- Inspect the active ruleset again. If another workflow introduces a job named `CI gate`, resolve the naming collision before relying on the check.

A green gate is evidence of workflow success, not evidence that branch protection is enabled. Both must be verified separately.

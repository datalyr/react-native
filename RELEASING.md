# Releasing

1. In a pull request, set the version in `package.json`, `package-lock.json` and `src/version.ts` (a test compares them), and give the version its section and date in `CHANGELOG.md`. Merge it when the checks are green.
2. Tag that commit on `main` and push the tag: `git tag v1.2.3 && git push origin v1.2.3`.
3. The Release workflow tests and packs that commit, waits for a reviewer, and stages the package on npm.
4. On npmjs.com, open Staged Packages, compare the package with the workflow's, and approve with two-factor authentication. Only now is the version public.
5. Publish the draft GitHub release.

A version with a dash, such as `1.2.3-beta.1`, is published under the npm tag `next`. A published version cannot be replaced: fix a mistake with a new version.

## Switching the workflow on

It does nothing until all of this is set:

- GitHub, Settings, Environments: an environment `npm` with a required reviewer, limited to tags `v*`.
- GitHub, Settings, Rules: only maintainers can create, move or delete tags `v*`.
- npmjs.com, the package's settings, Trusted Publisher: this repository, workflow `release.yml`, environment `npm`. Leave direct publishing off. npm drops the entry when nothing is published with it within two days, so add it just before a release.
- GitHub, Settings, Secrets and variables, Actions, Variables: `NPM_RELEASE` = `on`.

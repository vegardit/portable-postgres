# Maintainer guide

Use this guide when deciding whether to merge a change, operating the source updater, or publishing a release.
For setup, platform build commands and preparing a pull request, see [Contributing](../CONTRIBUTING.md).

## Contents

- [Reviewing a pull request before merge](#reviewing-a-pull-request-before-merge)
  - [Check the native build](#check-the-native-build)
  - [Decide whether to accept the evidence](#decide-whether-to-accept-the-evidence)
- [Operating the source updater](#operating-the-source-updater)
  - [Reviewing an update from the bot](#reviewing-an-update-from-the-bot)
  - [Accepting license changes with a comment](#accepting-license-changes-with-a-comment)
- [Releasing](#releasing)
  - [Publishing a release](#publishing-a-release)
  - [Version numbers](#version-numbers)
  - [After a failed release](#after-a-failed-release)
  - [Local release checks](#local-release-checks)
  - [How publication works](#how-publication-works)
  - [npm packages](#npm-packages)
  - [What's in the source bundle](#whats-in-the-source-bundle)

## Reviewing a pull request before merge

Merging into `main` records our approval of the change, including its license and host evidence.
For a documentation-only change, review the text and the documentation checks.
For a change to the native distribution, review the CI results and decide whether the evidence covers what we will ship.
For a pull request from the [source updater](#operating-the-source-updater) into `main`,
a successful native Build is approval to merge when its job **Compare targets** ran the step **Check: tracked source reviews**.
Without that step, the updater has yet to update the pull request, and the Build of its next commit decides.

### Check the native build

Open the [Build workflow](../.github/workflows/build.yml) for the pull request.
Check that `Native release readiness` passed for the revision being merged.
The check reports on every pull request and runs the full native matrix for merge groups.
It also requires the Node.js wrapper's tests against the released archives,
for a pull request that changes the wrapper or its inputs and for every merge group.

- **Jobs without a runner.** GitHub cancels a job that got no runner within 15 minutes, which is common for macOS.
  Such a job has no log. The [Rerun lost jobs workflow](../.github/workflows/rerun-lost-jobs.yml) repeats it,
  up to the run's tenth attempt, unless another job failed for a reason of its own.
  For the source updater's pull request, [Merge source updates](../.github/workflows/merge-source-updates.yml) does the same.
  After that, choose **Re-run failed jobs** later.
- **Target tests.** The jobs test the extracted archives on their target platforms.
  They restore gzip and LZ4 dumps and use the bundled `pg_verifybackup` to check compressed base backups against their manifests.
- **Release validation.** Each job uploads its candidate and review evidence before running release validation.
  A pending license or host review fails the job and names who has to do what.
  On a pull request of the source updater it fails nothing: the job notes it in the step
  **Pending: license review**, and the cross-target comparison decides.
- **Cross-target comparison.** CI requires a manifest for every target and checks for differences in the PostgreSQL version,
  source pins, extension versions and extension files.
  To investigate locally, download the `manifest-<target>` artifacts into separate directories named for each artifact.
  Run `pnpm binaries:compare --require-all-targets <downloads>` on their parent directory.

### Decide whether to accept the evidence

CI checks that the review is complete and matches the archive.
We still need to decide whether the cited sources support the licenses and host requirements in the pull request.

1. **Read the review diff against the base branch.** This shows what you are being asked to accept,
   even after the author updates the evidence and CI passes.
   To investigate a reopened component, use the Build run that reported it.
   Its summary lists up to 20 notice signature changes per component, with additions first as `license text added`
   and removals as `license text gone`.
   Each addition can have up to three example paths.
   Compare the draft's `noticeSignatures` with the previous review for the full list.
2. **Trace the change to the archive.** Read each updated source's release notes and compare its license, copyright and notice files.
   Newly bundled code can reuse an existing notice or have no detected notice.
   A copyright year alone leaves the signature unchanged, but changing a pinned notice changes its hash and reopens the review.
   Check that the affected binaries, SQL or data files have component coverage and that the archive carries the required notices.
3. **Check the target-specific claims.** Compare toolchain contributions and imported host libraries with the build evidence.
   Check measured requirements, including the glibc symbol version on Linux, against the proposed review.
   When a review cites a tested OS or CPU, check what the run actually exercised.
4. **Merge when the evidence supports the change.** If a license, notice or host requirement is unexplained, request an update on the PR.
   The author can use the [evidence update procedure](../CONTRIBUTING.md#updating-license-and-host-evidence-in-your-pr).
   Once the evidence and required checks are satisfactory, merge the reviewed revision.

The native artifact contract explains [which evidence carries forward](native-artifact.md#reusing-review-evidence)
and [which toolchain components each platform must cover](native-artifact.md#linked-toolchain-components).

## Operating the source updater

The [Update Sources workflow](../.github/workflows/update-sources.yml) runs every Monday.
When a pin changes, it opens or refreshes a pull request from `dependencies/sources`.
It uses a GitHub App so the pull request's checks run automatically.
Maintainers with write access are trusted to push to `main` and to edit the workflows that use the App key.
Set the App's client ID as the `PR_UPDATER_CLIENT_ID` repository variable and `PR_UPDATER_APP_PRIVATE_KEY` as a repository secret.

The updater checks the latest GitHub branch activity for the App's bot account and the exact commit it published
before replacing an existing branch head or merging it.
The finalizer uses a separate token with pull request write access to update the description.

Build compares all six targets and prepares any supported review-file changes.
A completed Build on `dependencies/sources` triggers [Merge source updates](../.github/workflows/merge-source-updates.yml).
It publishes those files on the bot's pull request when the Build passed and proposed them.
Such a Build is green although its reviews are pending.
The updater never merges it, and nobody should merge it by hand: the new commit runs the full Build again.
A pending review alone never fails a Build of the bot's pull request into `main`.
For another base branch it fails as for any other change, and the maintainer who started the run updates the review files.
When an update stops, the failing step says who has to act and how.
GitHub notifies nobody of a failed Build that the App started, so the finalizer also comments on the pull request,
once per Build attempt. It does not comment while [jobs without a runner](#check-the-native-build) are still being repeated.
Watch the repository with **All Activity** to receive these comments;
the default, **Participating and @mentions**, does not report them.
The comment names the jobs that did not pass, or, for a stopped license review, lists its findings.
Once the native Build passes, the App rechecks the live PR and pushes the tested head commit to `main`.
When the push connects, Git checks that the PR branch still points to the tested commit.
When the server applies the update, it advances `main` only from the tested base to that commit.
GitHub then marks the PR merged.
If the PR is still open after a minute, the App checks its branch names and head commit again
and requests closure if they still match.
If the updater sees that `main` has advanced or Release has published the proposed tag,
it regenerates the pins and lets Build test them again.
It installs the selected base's tooling before looking up releases.
It updates the pull request description from the published pins and checks it again before merge.
If the lookup finds no newer pins, the updater reports the base and PR head in the description.
Check the pins before closing that proposal.
Unexplained source changes and unrelated failures leave the pull request open.

For a manual run, select the intended base branch.
To change the destination of an open updater pull request, close it and run Update Sources for the new base.
GitHub can associate several pull requests with a Build.
The finalizer ignores associations whose base belongs to another repository.
It skips publication if a base repository cannot be identified or the number of local associations differs from one.
The single local PR must point from the tested updater head into `main`.
The merge uses that PR number and the tested head commit.
The updater refuses a tag, its own update branch, or a base that conflicts with an open pull request from the update branch.
Once a reviewer commits changes to the update branch, that pull request follows the contributor review and merge procedure.
It also preserves commits pushed while a refresh is in progress.
After a squash or rebase merge that included reviewer commits, remove the retained updater branch
so the next update can create a fresh one.
Use the PR head SHA recorded at merge as the deletion lease.
Replace `<merged-pr-head-sha>` below with that SHA.
If the lease fails, inspect the newer work before taking further action.

```sh
git push '--force-with-lease=refs/heads/dependencies/sources:<merged-pr-head-sha>' origin :refs/heads/dependencies/sources
```

If the bot PR was a draft when its finalizer ran, mark it ready and rerun **Merge source updates**
for the Build that tested the current head while its review artifact is available.
The finalizer checks the live PR and the tested commits again.

### Reviewing an update from the bot

Build checks both pinned archives for each changed source, even if its target inventories still match.
It can carry evidence forward for an identical source tree, an extension control file's version change,
or a versioned SQL installation script whose bytes and permissions match the previous script.
For other changes, the updater keeps the review of a source only when all of these hold:

- No license file in the source tree is new or has a changed text.
  License files are those that the notice scan recognizes by name, plus `PATENTS` and `UNLICENSE`,
  and every file in a directory with such a name, for example `LICENSES/MIT.txt`.
  The text is compared without spacing and without the years of its copyright lines.
- Each source file that ships as a notice (`licenseFile` and `noticeFiles` in `sources.json`) keeps its notice text:
  the whole text of a license file, or the notice lines of a code file.
  The updater then records the new hash of the shipped copy, whatever else changed in the file.
  The shipped copy must have exactly the bytes of the source file that was compared.
- The notice lines of the built source tree name no copyright holder that the reviewed tree did not name.
- No changed path names a license that it did not name before.
  A new file may use the names of the files directly in its nearest existing source directory.
  A new top-level directory has no previously reviewed names.
  A name is also accepted when every target's review already lists that license for the source
  and the text identifies the license exactly, as "Apache License 2.0" does.
  In an SPDX expression, every operand must be approved as written.
  "BSD license" or an Apache license without a version does not, and GPL-family names are approved nowhere.
  Neither is a capitalized name that the updater does not know, as in "under the Example Public License".
- No changed file stops naming a license that the reviews approve while it still names one that they do not,
  as a header does that changes from "MIT License or GNU General Public License" to the latter alone.

Other changes to notice lines, such as known lines in a new combination or removed lines, are recorded in the review
and do not stop the update.
These rules read license files, notice lines and license names. They do not see:

- a copyright holder that is named without a year or a copyright mark, or only in a DocBook `<holder>` element
- a license text that the source tree reaches only through a link
- a license statement after the first 8 MiB of a file
- a restriction that is worded without a license name
- a license in a wording that the updater does not know, for example in lower case ("zlib license")
- a license file that is removed while the code that it covered stays
- a change of the words between two license names, such as "or" to "and"
- a new file under a license that another file at the same place already names
- a year that changes in a line of a license file that also has a copyright mark
- a second holder on a line that names its holders before their years

A component that is not an updated source keeps the strict comparison: any change to its notices or notice signatures stops.
The one exception is a notice that it cites from an updated source, as an extension cites PostgreSQL's license:
its hash is refreshed together with that source's.

Each target also compares its file coverage and build evidence with the tracked review.
When all checks pass, the updater reuses the previously approved license identifiers.
The native build checks that the sources CMake lists for the LZ4 shared library are directly under upstream's `lib/`.
For the Apache-only TimescaleDB build, it checks the listed translation units for `tsl/` paths and Timescale License declarations.

If an update stops, the step **Prepare: source update reviews** of the comparison job fails.
Its log, the job summary and the comment on the pull request say what a maintainer can do,
and list the reasons of all sources and all targets, with the text diff of each changed license text.
Upstream text appears only inside code blocks, where it cannot mention anyone or add links.
Findings that need a license decision are listed separately from differences that the updater cannot carry forward at all,
such as an unexplained payload file.
Such a difference ends the check of its target, so that target can have further findings after it is resolved.
No review file is proposed then, and the pull request stays open.
If all findings need only a license decision, a maintainer can [accept them with a comment](#accepting-license-changes-with-a-comment).
Otherwise review and complete the pull request directly, as a contributor would.

The target reviews retain all contributors' file credits, including credits on renamed versioned libraries.
When Windows linker inputs change, Build checks the current receipt against the payload and compares it with the receipt
covered by the previous review.
It searches retained receipts from this repository's `main` branch, warns about malformed historical receipts,
and continues until it finds one matching the reviewed digest.
If none matches or the current receipt is invalid, the comparison fails.
New toolchain members, a changed toolchain notice, or changed host requirements need a target-specific review.

Check the proposed releases against the `upstream` entries in [sources.json](../binaries/sources/sources.json).
PostgreSQL stays within its pinned major version and OpenSSL on the 3.5 LTS patch series.
ICU, zlib, LZ4 and separately released extensions follow their newest stable releases.
The Windows toolchain has its own manually maintained pins.

| Archive                                             | Evidence for the pinned SHA-256                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| PostgreSQL, OpenSSL and LZ4 release archives        | The updater compares the download with the publisher's checksum file.                      |
| Named GitHub release assets, including zlib and ICU | It checks the digest for that exact asset on the selected release.                         |
| Generated GitHub tag archives                       | GitHub publishes no checksum for these archives. The digest comes from the first download. |

Check the [packaging revision](../CONTRIBUTING.md#archive-names-and-revisions) and investigate any reopened components before merging.
See [Updating pinned sources](../CONTRIBUTING.md#updating-pinned-sources) for the local command and how to resolve build failures.

### Accepting license changes with a comment

When an update stops only for license decisions, the bot's comment lists them, and a maintainer can accept all of them at once.

1. **Check the listed changes.** The comment also names the licenses that every review file keeps for each source.
   Accept only if these still apply. If a license itself changes, complete the review files by hand.
2. **Post this comment on the pull request:**

   ```text
   /accept-licenses
   ```

   It counts only from a person with write access. A remark can follow on the lines below, but not on the same line.
3. **Leave the rest to the updater.** [Accept licenses](../.github/workflows/accept-license.yml) repeats the failed jobs of the Build,
   which completes the review files. The updater publishes them, and merges the update when the next full Build passes.
   The review files record who accepted which changes, with a link to the comment.

Your comment accepts what the bot's last comment before it shows: the archives, these licenses and every listed change.
If one of them changes later, your acceptance ends, and the bot comments again.
Otherwise it stays valid, also when the updater rebuilds the pull request on a newer `main`.
To withdraw it before the merge, delete the comment and close the pull request.

## Releasing

### Publishing a release

1. In [.ci/release-trigger.sh](../.ci/release-trigger.sh), change the version of what you want to release:
   - `BINARIES_RELEASE_VERSION`: the PostgreSQL binaries. Use the version that `main` contains, for example `18.7-r2`.
   - `NODE_WRAPPER_RELEASE_VERSION`: the Node.js wrapper. You choose the version, for example `0.2.0`.
2. Push this change to `main`.

The [Release workflow](../.github/workflows/release.yml) then builds and tests everything,
and publishes the release on GitHub and the [npm packages](#npm-packages) on npm. You can release both in one push.
A published version can never be changed, and no further question comes before it is published.

Only a push that changes the version releases. Every other push to `main` starts the same workflow, but only for the checks.
In a fork, no push releases.
If the version is released already, or `main` contains another one, the run stops before the build and names the right version.
Then nothing of the push is released, also not the other product.
The message says whether pushing the correction is enough, or whether you have to start the workflow by hand afterwards.

You can try a release without publishing anything: start the workflow by hand, choose one product or `both`, and leave `dry-run` enabled.
It tries the versions in `.ci/release-trigger.sh`, or the next ones if those are released already.
To try a new version before you release it, change its line on a branch other than `main`, and start the workflow from there.
A dry run makes the same checks as a release, creates no tag, and its last job shows what it would publish on npm.
A pending license or host review fails it, as it fails a release.

To take back a release that is not published yet:

1. Cancel its run. If the run has just failed because [GitHub had no runner](#check-the-native-build), its next attempt
   starts shortly, with the old commit. Wait for it and cancel that one.
2. Set the version back to the last released one and push. This releases nothing.

If you forget the first step, the run still asks `main` for the version directly before it publishes, and stops if it changed.
A change in the last moment can come too late for that.
If you still want the other product of the same push, start the workflow by hand from `main`, choose that product,
and turn `dry-run` off.
Before you request the same version again, cancel the old run in any case: it cannot tell the two requests apart.

A published release is immutable. To publish a correction, release the next packaging revision.

The README describes the npm packages and the Node.js wrapper as they will be published.
Until their first release, the install commands in the README fail.
The README promises that a minor version or packaging revision never removes an extension or raises a host requirement.
The Build workflow's job **Compare targets** checks this against the previous release, for pull requests and releases.
When it fails, undo the change that causes it or keep it for the next major version of PostgreSQL.

### Version numbers

The version of a **native release** consists of the PostgreSQL version and the packaging revision.
PostgreSQL 18.7 with revision 2 is `18.7-r2`, with the tag `native-v18.7-r2`.
The revision counts our releases of the same PostgreSQL version. Two files on `main` contain the version of the next release,
and you change neither of them by hand:

- [sources.json](../binaries/sources/sources.json) contains the PostgreSQL version.
  The source updater sets it, and then also sets the revision back to 1.
- [revision.json](../binaries/sources/revision.json) contains the revision.
  After a release, the Release workflow raises it by 1 in a commit of its own. Pull before your next push.

The **npm packages with the PostgreSQL binaries** are `@vegardit/portable-postgres-binaries` and the six platform packages.
They have the version of the native release, with the revision as the third number: `18.7-r2` is `18.7.2` on npm.
Their `package.json` files are not in this repository. The build creates them with this version, so there is nothing to set.

The **npm package of the Node.js wrapper** is `@vegardit/portable-postgres`.
It has a version of its own, which does not depend on native releases. You choose it when you release:

- the next patch version if there are only fixes,
- the next minor version if there is something new,
- the next major version if code that uses the wrapper has to change. Before `1.0.0`, the next minor version is enough for that.

You do not change [wrappers/node/package.json](../wrappers/node/package.json) yourself.
The release packs the wrapper with the version that you chose, with the tag `node-v0.2.0` for example.
Afterwards the workflow sets `package.json` to the next patch version with the suffix `-dev`, such as `0.2.1-dev`,
so that you can tell a development build from the release.

### After a failed release

- **If GitHub had no runner for a job,** wait. The [job is repeated](#check-the-native-build), and the release then continues by itself.
- **If it failed by accident,** for example because a download was interrupted, choose **Re-run failed jobs**.
  This works for 14 days, because GitHub keeps the tested packages that long. What is published already stays as it is.
- **If something has to be fixed before the release is on GitHub,** cancel the run if it is still going or being repeated,
  because it would publish the old commit. Then push the fix to `main`,
  start the Release workflow by hand from `main`, choose what is missing, and turn `dry-run` off. The version stays the same.
- **If the workflow itself has to be fixed after something is published,** release the next version,
  because a repeated run uses the old workflow.

Release publication, the source updater and its finalizer use the same queue through their publication steps.
If a queued release's tag now belongs to different pins on `main`, start Release again from `main`.

### Local release checks

Preparing assets that include a Windows ZIP archive requires Python 3 on `PATH` as `python` on Windows
or `python3` on Linux and macOS. Use the version in [.python-version](../.python-version) to match CI.

- **Check a candidate's layout.** Run `pnpm binaries:validate:candidate <target> <installation>`.
- **Rehearse asset preparation.** Run `pnpm binaries:release <downloads> <output> <owner/repository>` with downloaded candidate archives and a new output directory.
  Omitting `--require-all-targets` lets you supply a single target.
  Every supplied ZIP or tarball must still match the current revision, source pins and a supported target.
- **Rehearse the npm packages.** Run `pnpm binaries:build:npm <assets> <output>` with a new output directory.
  `<assets>` holds a release's descriptor and its six archives, for example the published assets or the output of `pnpm binaries:release`.
  It checks every archive against the descriptor and writes the binaries package and the six platform packages, ready for `npm pack`.
  It publishes nothing.

To exercise the Linux x64 build job and its release validation locally, use [act](https://github.com/nektos/act)
with the Build workflow, which the Release workflow calls after it has decided what to release.

```sh
act workflow_dispatch -W .github/workflows/build.yml --matrix output:linux-x64
```

act refuses the Release workflow itself, whose publish job uses `queue` in its `concurrency` (act 0.2.99).
Even if a later version accepts it, the workflow publishes nothing when act runs it.
Its artifact server also cannot accept the Build workflow's upload action,
so a dry run's release assets and npm package tests run only on GitHub.
[Release tests](../tests/release.test.ts) cover the asset checks, checksums, descriptor and release notes.

### How publication works

1. **Build and test.** Release calls the same Build workflow used on pull requests.
   Publishing requires every archive to pass release validation, the same contents on every target,
   and compatibility with the previous release of the same PostgreSQL major version.
2. **Prepare the release.** A job downloads the archives from its own run.
   It reads their manifests without unpacking the full archives again.
   It checks that all six targets are present, match the checkout's release version and source pins,
   and carry verified reviews. It then compares their contents.
   It writes the per-target manifests, `SHA256SUMS`, a descriptor with each archive's URL and SHA-256, and the release notes.
   It also packs the source bundle.
   The job then checks that the tag is unused and repeats the comparison with the previous release,
   because another release can have been published since the build.
   If a newer release of the same PostgreSQL major version exists by then, it publishes nothing, because the newer one
   contains its changes, too.
   Finally, it uploads the assets to a draft GitHub release.
3. **Sign and publish.** A second job attests the provenance of the files in `SHA256SUMS`.
   It looks for a newer release once more, because you can repeat this job alone, and checks that `main` still asks for
   this version. Then it publishes the draft.
   Until then, nothing is public.
4. **Prepare the next version.** A job of its own raises the packaging revision on `main`,
   unless the source updater has moved on to another version already.
5. **Publish to npm.** Another job publishes the [npm packages](#npm-packages) that the run has tested.
   It publishes the Node.js wrapper only if `main` still asks for that version.
   The wrapper's tag, its GitHub release and the next version follow after that.

### <a name="npm-packages"></a>npm packages

The job **Publish npm packages** publishes the six platform packages, then the binaries package,
so that nobody can install that one while a platform package is missing. It also publishes the Node.js wrapper.
These are the same packages that the run has tested. See [Version numbers](#version-numbers) for their versions.

If this job fails, the release of the binaries on GitHub is complete already. See [After a failed release](#after-a-failed-release).

A published version can never be changed.
If npm has one of the versions with other content, the job stops. It checks this for all packages with the binaries
before it publishes the first of them, and then for the wrapper.
So when you release both, the binaries can be on npm although the wrapper is refused. They are released on GitHub by then, too.

Each version gets one tag: `latest` if it is the highest one, otherwise `pg18` if it is the highest of PostgreSQL 18, otherwise `backfill`.

#### Setting up npm

The Release workflow has no npm token. npm lets it publish because each package trusts its file, `release.yml`.
This covers every job in the file with the permission `id-token: write`, so such a job must not install packages of others.
A maintainer with npm rights for `@vegardit` sets this up once, and again for a target that is new:

1. Run `npm login`.
2. Run `node binaries/npm/setup.ts` to see what it will do, then again with `--apply`.
   Use a terminal of your own, because npm asks for your second factor. It offers to skip it for the next five minutes.
   The script publishes an empty version `0.0.0` of each package that does not exist yet, because npm trusts a workflow only for a package that exists.
3. Publish a release of the binaries and one of the wrapper within two days.
   npm drops a trust entry that nothing was published with by then.
4. In each package's settings on npmjs.com, select **Require two-factor authentication and disallow tokens**.
   The workflow needs no token, so nobody can publish with a stolen one.

### What's in the source bundle

`portable-postgres-<version>-sources.tar.gz` contains the files from the release commit and the pinned source archives.
The archives are under `binaries/work/downloads/`, where a build from the bundle finds them and verifies their hashes.
Redistributors can pass on this bundle alongside the native archive.

Creating the bundle requires a clean tracked working tree.
Build tools are installed separately as described in [Building native archives](../CONTRIBUTING.md#building-native-archives).

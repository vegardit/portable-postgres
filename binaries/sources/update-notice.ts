/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What the source updater tells a maintainer when an update stops: in the Build's job summary, and as a
 * comment on its pull request: GitHub notifies nobody of a failed Build that the updater's App started, but a
 * comment reaches whoever watches the repository.
 */
import * as z from "zod";
import { acceptCommand } from "./license-acceptance.ts";

/** Why the Build stopped, as the comparison job records it for the finalizer. */
export const stopRecord = z.object({
  /** Findings of the rules: a maintainer has to decide about a license. */
  reasons: z.array(z.string()),
  /** Differences that the updater cannot carry forward at all. */
  blockers: z.array(z.string()),
  /** Only without a blocker: a maintainer can accept the reasons, which the code stands for. */
  acceptable: z.object({
    code: z.string().regex(/^[0-9a-f]{16}$/),
    /** The licenses that the review files keep, for each source with a reason. */
    licenses: z.array(z.object({ source: z.string(), names: z.array(z.string()) })),
  }).optional(),
  /** The text diff of each changed license text, by source and path. */
  diffs: z.array(z.object({ source: z.string(), path: z.string(), text: z.string() })),
});
export type StopRecord = z.infer<typeof stopRecord>;

/**
 * Upstream text as a preformatted block of at most `limit` characters of escaped text. Markdown is not
 * parsed up to the closing tag, which the escaped text cannot contain, and GitHub turns neither a mention nor
 * a link in it into one. A code fence is no safe container: GitHub ends one at 255 backticks, however long
 * its opening fence is.
 */
function preformatted(text: string, limit: number): string {
  let escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  if (escaped.length > limit) {
    // Cutting must not leave half of an entity behind.
    escaped = escaped.slice(0, limit).replace(/&[a-z]*$/, "")
      + "\n[cut: the job summary has the rest]";
  }
  return "<pre>" + escaped + "</pre>";
}

/**
 * The findings of a stopped update as Markdown. Upstream text (paths, holders, license text) is shown only
 * in preformatted blocks, where neither markup nor a mention takes effect. Text diffs that do not fit into
 * `limit` characters are left out and counted.
 */
export function formatStop(stop: StopRecord, limit = 900_000): string {
  const lines = [
    "### Action needed by a maintainer: review this source update",
    "",
    "The updater could not carry the license review forward, so it proposed no review files."
    + " Nobody else has to act, and the pull request stays open until a maintainer does one of these:",
    "",
    // This part holds only our own source IDs and reviewed license names, and no upstream text.
    ...stop.acceptable
      ? [
        "- **Accept the changes:** post the comment below on this pull request. It accepts all changes listed here."
        + " The updater then completes the review files, and merges the update when its next Build passes.",
        "  Every review file keeps these licenses, so accept only changes after which they still apply:",
        "",
        ...stop.acceptable.licenses.map(({ source, names }) =>
          "  - " + source + ": " + names.map(name => "`" + name + "`").join(", ")
        ),
        "",
        "  ```",
        "  " + acceptCommand,
        "  ```",
        "",
      ]
      : [],
    "- **" + (stop.acceptable ? "Change the listed licenses" : "Accept the changes")
    + ":** complete the review files on this pull request, as described under"
    + ' "Updating license and host evidence in your PR" in `CONTRIBUTING.md`.',
    "- **Reject the update:** close the pull request.",
    "",
  ];
  const share = Math.floor(limit / 4);
  if (stop.reasons.length > 0) {
    lines.push("These changes need a license decision:", "",
      preformatted(stop.reasons.join("\n"), share), "");
  }
  if (stop.blockers.length > 0) {
    lines.push("These differences are outside what the updater can carry forward"
      + " and need the manual review procedure:", "", preformatted(stop.blockers.join("\n"), share),
      "");
  }
  let text = lines.join("\n");
  let omitted = 0;
  for (const diff of stop.diffs) {
    // The source ID is the updater's own; the path is upstream text and stays in the preformatted block.
    const block = "<details><summary>" + diff.source + ": text change</summary>\n\n"
      + preformatted(diff.path + "\n" + diff.text, limit) + "\n\n</details>\n\n";
    if (text.length + block.length > limit) omitted++;
    else text += block;
  }
  if (omitted > 0) {
    text += omitted + (omitted === 1 ? " more text change is" : " more text changes are")
      + " too long for this page. The job summary of the comparison job lists them.\n";
  }
  return text;
}

/** A Build job that did not pass, with the link to its log. */
export type FailedJob = { name: string; url: string };

/** The comment for a Build that failed outside the license review. */
export function formatFailedBuild(jobs: readonly FailedJob[]): string {
  return [
    "### Action needed by a maintainer: the Build of this source update failed",
    "",
    "The updater cannot finish this update until its Build passes. These jobs did not pass:",
    "",
    ...jobs.map(job => "- [" + job.name + "](" + job.url + ")"),
    "",
    "Open the failed job. If GitHub did not start it, for example because no runner was available,"
    + " re-run the failed jobs of the run.",
    "Otherwise fix the cause on `main` and run the workflow **Update Sources**, or wait for its Monday run:"
    + " it rebuilds this pull request on the new `main`.",
    "",
  ].join("\n");
}

/** The whole comment: what happened and the link to the Build. */
export function formatNotice(
  { marker, body, runUrl }: { marker: string; body: string; runUrl: string },
): string {
  return [marker, body.trimEnd(), "", "Build: " + runUrl, ""].join("\n");
}

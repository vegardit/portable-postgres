/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** Carries reviewed evidence from main to a measured update only for differences the updater can explain. */
import { isDeepStrictEqual } from "node:util";
import { type ArtifactManifest, payloadHashes } from "../artifact/artifact.ts";
import { componentDifference, type parseReview, reviewFileFor } from "../artifact/review.ts";
import { extensionLibraries, windowsImageOwner } from "../artifact/runtime-layout.ts";
import { compareLinkReceipts } from "../windows/review-links.ts";
import { signatureFindings, UpdateStoppedError } from "./update-rules.ts";

/** One updated source with what the comparison of its two archives found. */
export type SourceChange = {
  id: string;
  from: string;
  to: string;
  fromSha256: string;
  toSha256: string;
  /** The licenses that every target's review lists for the source, sorted. An accepted update keeps them. */
  licenses: readonly string[];
  evidence: string;
  /** Why the archives alone already stop the update. */
  reasons: string[];
  notes: string[];
  /** Source paths whose license text is new or changed. */
  licenceFiles: string[];
  /** Payload notices whose bytes changed, with the SHA-256 of the new bytes. */
  refreshedNotices: Record<string, string>;
  /** The payload notices among them whose changed text is a reason. */
  changedNotices: string[];
  /** The text diff of each changed license file or shipped notice that is a reason, by source path. */
  diffs: Record<string, string>;
  /** A maintainer accepted the reasons, and `evidence` names them. */
  accepted?: boolean;
};
/** A finding of the rules in the built tree of an updated source. */
export type SourceReason = { source: string; reason: string };
type Tracked = ReturnType<typeof parseReview>;

/** Both receipts have to match the classified member digests in the corresponding reviews. */
export type WindowsReceipts = { previous: string; current: string };

/**
 * The review of one target for the measured update, with the reasons that still need a person. The review
 * may be published only when no reason is left, here or in any source's archive comparison. A difference
 * that the updater cannot explain at all is an error; it carries the reasons found up to that point, so
 * that one run still reports both.
 */
export function refreshedReview(
  base: Tracked,
  draft: Tracked,
  manifest: ArtifactManifest,
  changes: readonly SourceChange[],
  baseCommit: string,
  receipts?: WindowsReceipts,
): { file: Tracked["file"]; reasons: SourceReason[]; notes: string[] } {
  const reasons: SourceReason[] = [];
  const notes: string[] = [];
  try {
    return {
      file: measuredReview({ base, draft }, manifest, changes, baseCommit, { reasons, notes },
        receipts),
      reasons,
      notes,
    };
  } catch (error) {
    if (reasons.length === 0) throw error;
    throw new UpdateStoppedError(reasons.map(({ source, reason }) => source + ": " + reason), [
      (error as Error).message,
    ]);
  }
}

/** Refreshes one target's review and adds what it finds to `found` as it goes. */
function measuredReview(
  { base, draft }: { base: Tracked; draft: Tracked },
  manifest: ArtifactManifest,
  changes: readonly SourceChange[],
  baseCommit: string,
  { reasons, notes }: { reasons: SourceReason[]; notes: string[] },
  receipts?: WindowsReceipts,
): Tracked["file"] {
  // Another component can cite an updated source's notice, as an extension cites PostgreSQL's license.
  const refreshedNotices = new Map(
    changes.flatMap(change => Object.entries(change.refreshedNotices)),
  );
  const target = manifest.target;
  const files = payloadHashes(manifest);
  for (const [notice, sha256] of refreshedNotices) {
    // Also when the reviewed hash happens to equal the payload: the build must ship the compared file.
    if (files.get(notice) !== sha256) {
      throw new Error(
        target + ": shipped notice does not have the compared source bytes: " + notice,
      );
    }
  }
  const old = base.review.licenseInventory;
  const current = structuredClone(draft.review);
  const components = current.licenseInventory.components;
  if (base.file.target !== target || draft.file.target !== target || old.status !== "verified"
    || base.review.hostRequirements.status !== "verified"
    || !isDeepStrictEqual(current.hostRequirements, base.review.hostRequirements)
    || !isDeepStrictEqual(components.map(c => c.id).sort(), old.components.map(c => c.id).sort()))
  {
    throw new Error(target + ": component inventory or host prerequisites need review");
  }
  const replacements = new Map<string, string>();
  for (const change of changes) {
    for (const ext of manifest.extensions.filter(candidate => candidate.sourceId === change.id)) {
      const prior = extensionLibraries(change.id, ext.name, change.from, target);
      const next = extensionLibraries(change.id, ext.name, change.to, target);
      for (const [i, path] of next.entries()) {
        if (prior[i] !== path && files.has(path)) replacements.set(prior[i]!, path);
      }
    }
  }
  const runtime = components.find(c => c.id === "mingw-runtime");
  const priorRuntime = old.components.find(c => c.id === "mingw-runtime");
  let linkChanges = new Map<string, string>();
  if (runtime?.toolchain && runtime.toolchain !== priorRuntime?.toolchain) {
    if (!receipts || !priorRuntime?.toolchain) {
      throw new Error("Missing reviewed Windows linker receipt");
    }
    const owner = windowsImageOwner(manifest.sources);
    const updated = new Set(changes.map(change => change.id));
    linkChanges = compareLinkReceipts({
      text: receipts.previous,
      toolchain: priorRuntime.toolchain,
    }, { text: receipts.current, toolchain: runtime.toolchain }, manifest, replacements,
      path => updated.has(owner(path)));
  }
  for (const component of components) {
    const previous = old.components.find(c => c.id === component.id)!;
    const source = changes.find(change => change.id === component.id);
    // Preserve every contributor's credit when an extension replaces its versioned image.
    const renamed = [...replacements].filter(([path]) => previous.files.includes(path));
    for (const [, path] of renamed) if (!component.files.includes(path)) component.files.push(path);
    const delta = componentDifference(previous, component);
    // A notice may change its bytes only where the archive comparison read the new ones: it found the notice
    // text unchanged, or the change is one of its reasons. The payload must hold exactly those bytes.
    // A notice that no longer ships has no hash and is never accepted this way.
    // The reviewed hash needs no check against the old source file: validation bound it to the payload of
    // the base build, and an updater commit cannot change how a build produces its notices.
    const notices = delta.noticesChanged.filter(notice =>
      !component.notices.includes(notice) || !previous.notices.includes(notice)
      || component.noticeSha256[notice] === undefined
      || refreshedNotices.get(notice) !== component.noticeSha256[notice]
    );
    const signaturesChanged = delta.signaturesAdded.length > 0 || delta.signaturesGone.length > 0;
    // Only an updated source may differ in its signatures; any other component keeps the strict comparison.
    if (notices.length > 0 || (signaturesChanged && !source)
      || !isDeepStrictEqual(previous.licenses.toSorted(), component.licenses.toSorted()))
    {
      throw new Error(target + ": licenses or notices changed for " + component.id);
    }
    const signatures = signaturesChanged
      ? signatureFindings(previous.noticeSignatures ?? [], component.noticeSignatures ?? [],
        source!.licenceFiles)
      : { reasons: [], notes: [] };
    reasons.push(...signatures.reasons.map(reason => ({ source: component.id, reason })));
    notes.push(...signatures.notes.map(note => component.id + ": " + note));
    const owned = manifest.extensions.filter(ext => ext.sourceId === source?.id);
    const ownsSql = (path: string, mustShip: boolean): boolean => owned.some(ext => {
      const prefix = "share/extension/" + ext.name + "--";
      return path.startsWith(prefix) && /^[\d.]+(?:--[\d.]+)?\.sql$/.test(path.slice(prefix.length))
        && (!mustShip || ext.sql.includes(path));
    });
    const unexplained = [
      ...delta.filesAdded.filter(path =>
        !renamed.some(([, next]) => path === next)
        && !ownsSql(path, true)
      ),
      ...delta.filesRemoved.filter(path =>
        !renamed.some(([prior]) => path === prior) && !ownsSql(path, false)
      ),
    ];
    if (unexplained.length > 0) {
      throw new Error(target + ": unexplained file in " + component.id + ": " + unexplained[0]);
    }
    if (delta.toolchain && !(target === "windows-x64" && receipts
      && runtime?.toolchain !== priorRuntime?.toolchain && (source || component === runtime)))
    {
      throw new Error(target + ": " + delta.toolchain + " for " + component.id);
    }
    // Accepted sources with a changed notice text that this component cites as well. Its own review has to record the
    // acceptance, also when nothing else of it changed: its previous evidence describes the old notice. A notice that
    // changed only its year needed no decision, whatever else of its source somebody accepted.
    const shared = changes.filter(change =>
      change.accepted && change !== source
      && delta.noticesChanged.some(notice => change.changedNotices.includes(notice))
    );
    const changed = source || shared.length > 0 || delta.filesAdded.length > 0
      || delta.filesRemoved.length > 0 || delta.toolchain;
    const unchangedSignatures =
      "the source notice signatures add no copyright holder and no license file.";
    let comparison = "Shipped notices and source notice signatures match.";
    if (source?.accepted) {
      comparison =
        (shared.length > 0 ? "The acceptances below cover" : "The acceptance below covers")
        + " what changed in its licenses and notices.";
    } else if (shared.length > 0) {
      comparison = "The acceptance below covers the changed notice that it shares with "
        + shared.map(change => change.id).join(" and ")
        + ". The text of every other shipped notice matches, and " + unchangedSignatures;
    } else if (signaturesChanged || delta.noticesChanged.length > 0) {
      comparison = "The notice text of every shipped notice matches, and " + unchangedSignatures;
    }
    component.evidence = changed
      ? [
        "Continues the " + component.id + " review for " + target + " at " + baseCommit + ". "
        + comparison,
        ...source ? [source.evidence] : [],
        ...shared.map(change => change.evidence),
        ...renamed.map(([from, to]) => "Retained file credit from " + from + " on " + to + "."),
        ...delta.toolchain
          ? [
            "Compared both Windows linker receipts. The pinned packages match and all selected members were already reviewed.",
            ...[...linkChanges].filter(([path]) => component.files.includes(path)).map((
              [path, detail],
            ) => path + ": " + detail),
          ]
          : [],
      ]
      : previous.evidence;
    component.status = "verified";
  }
  return reviewFileFor(target, current, base.file);
}

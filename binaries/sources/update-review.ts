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

export type SourceChange = { id: string; from: string; to: string; evidence: string };
type Tracked = ReturnType<typeof parseReview>;

/** Both receipts have to match the classified member digests in the corresponding reviews. */
export type WindowsReceipts = { previous: string; current: string };

export function refreshedReview(
  base: Tracked,
  draft: Tracked,
  manifest: ArtifactManifest,
  changes: readonly SourceChange[],
  baseCommit: string,
  receipts?: WindowsReceipts,
): Tracked["file"] {
  const target = manifest.target;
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
  const files = payloadHashes(manifest);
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
    if (delta.noticesChanged.length > 0 || delta.signaturesAdded.length > 0
      || delta.signaturesGone.length > 0
      || !isDeepStrictEqual(previous.licenses.toSorted(), component.licenses.toSorted()))
    {
      throw new Error(target + ": licenses or notices changed for " + component.id);
    }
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
    const changed = source || delta.filesAdded.length > 0 || delta.filesRemoved.length > 0
      || delta.toolchain;
    component.evidence = changed
      ? [
        "Continues the " + component.id + " review for " + target + " at " + baseCommit
        + ". Shipped notices and source notice signatures match.",
        ...source ? [source.evidence] : [],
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

/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** Checks that a Windows build reuses toolchain members already covered by the base review. */
import { hash } from "node:crypto";
import { type ArtifactManifest, payloadHashes } from "../artifact/artifact.ts";
import { isIcuDataLibrary } from "../artifact/runtime-layout.ts";

type Rows = Map<string, string[]>;
type LinkReceipt = { hashes: Map<string, string>; inputs: Rows };

/** A malformed candidate in the retained history can be skipped while searching for the reviewed receipt. */
export class InvalidWindowsReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidWindowsReceiptError";
  }
}

function receiptRows(block: string): Rows {
  const rows: Rows = new Map();
  for (const line of block.split("\n")) {
    const [path, ...fields] = line.split(" ");
    if (!path || fields.length === 0 || fields.includes("") || rows.has(path)) {
      throw new InvalidWindowsReceiptError("Incomplete or duplicate Windows linker receipt row");
    }
    rows.set(path, fields);
  }
  return rows;
}

export function matchingReceipt(
  text: string,
  toolchain: string,
): LinkReceipt | undefined {
  const [hashes, classified, ...extra] = text.replaceAll("\r\n", "\n").trimEnd().split("\n\n");
  if (!hashes || !classified || extra.length > 0) {
    throw new InvalidWindowsReceiptError(
      "Expected hash and input blocks in Windows linker receipt",
    );
  }
  const fingerprints = new Map<string, string>();
  for (const [path, fields] of receiptRows(hashes)) {
    const [fingerprint] = fields;
    if (!fingerprint || fields.length !== 1 || !/^[a-f0-9]{64}$/.test(fingerprint)) {
      throw new InvalidWindowsReceiptError("Invalid image hash in Windows linker receipt");
    }
    fingerprints.set(path, fingerprint);
  }
  const inputs = receiptRows(classified);
  if (!toolchain.endsWith(" / " + hash("sha256", classified))) return undefined;
  return { hashes: fingerprints, inputs };
}

function receipt(text: string, toolchain: string): LinkReceipt {
  const parsed = matchingReceipt(text, toolchain);
  if (!parsed) {
    throw new Error("Windows linker receipt does not match the reviewed toolchain digest");
  }
  return parsed;
}

export function compareLinkReceipts(
  previous: { text: string; toolchain: string },
  current: { text: string; toolchain: string },
  manifest: Pick<ArtifactManifest, "files">,
  replacements: ReadonlyMap<string, string>,
  isChangedImage: (path: string) => boolean,
): Map<string, string> {
  const before = receipt(previous.text, previous.toolchain);
  const after = receipt(current.text, current.toolchain);
  if (previous.toolchain.split(" / ")[0] !== current.toolchain.split(" / ")[0]) {
    throw new Error("Windows toolchain package pins changed");
  }
  const payload = payloadHashes(manifest);
  const native = new Set(
    manifest.files.filter(file => /\.(exe|dll)$/i.test(file.path)).map(file => file.path),
  );
  if (native.size !== after.hashes.size) {
    throw new Error("Windows linker receipt image count differs from the manifest");
  }
  for (const path of native) {
    const fingerprint = after.hashes.get(path);
    if (!fingerprint || fingerprint !== payload.get(path)
      || (!isIcuDataLibrary(path, "windows-x64") && !after.inputs.has(path)))
    {
      throw new Error("Windows linker receipt does not cover " + path);
    }
  }
  const approved = new Set([...before.inputs.values()].flat());
  const changes = new Map<string, string>();
  if (before.inputs.size !== after.inputs.size) throw new Error("Windows linked images changed");
  for (const [oldPath, oldMembers] of before.inputs) {
    const path = replacements.get(oldPath) ?? oldPath;
    const members = after.inputs.get(path);
    if (!native.has(path) || !members) throw new Error("Missing linked image " + path);
    const added = members.filter(member => !oldMembers.includes(member));
    const removed = oldMembers.filter(member => !members.includes(member));
    const unknown = added.find(member => !approved.has(member));
    if (unknown) throw new Error("Previously unreviewed linker input in " + path + ": " + unknown);
    if (added.length > 0 || removed.length > 0) {
      if (!isChangedImage(path)) {
        throw new Error("Unexpected change to linker inputs of " + path);
      }
      changes.set(path,
        "Added " + (added.join(", ") || "no members") + ". Removed "
          + (removed.join(", ") || "no members") + ".");
    }
  }
  return changes;
}

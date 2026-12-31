/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Decides whether a source update keeps its license review without a person. An update stops for a new or
 * changed license text, a changed notice text in a file that ships as a notice, a copyright holder new to the
 * source, or a license name at a path that did not name it before and that the reviews do not approve for the
 * source, also when a file stops naming its approved license and keeps another one. Other changes to notice
 * lines are recorded and do not stop the update.
 */
import { createHash } from "node:crypto";
import {
  decodeText,
  isLicenceFile,
  licenceFileSignature,
  noticeSignature,
  statesTerms,
} from "../artifact/notice-scan.ts";
import { additionalNoticeName } from "../artifact/notices.ts";
import type { StopRecord } from "./update-notice.ts";

/** What `compare-archives.py` reports for one source: paths are relative to the root of the source tree. */
export type ArchiveComparison = {
  changed: string[];
  /** The license names of a changed path that its location did not name before. */
  names: Record<string, string[]>;
  /** Both name sets of a changed file that no longer names a license it named before and still names one. */
  narrowed: Record<string, { before: string[]; after: string[] }>;
  /** Changed files that may state terms or that ship as notices, with both texts in base64. */
  texts: Array<{
    path: string;
    oldPresent: boolean;
    newPresent: boolean;
    old: string | null;
    new: string | null;
    diff?: string;
  }>;
};

export type ArchiveFindings = {
  /** Why the update needs a person; empty when the archives alone give no reason. */
  reasons: string[];
  /** What changed without stopping the update. */
  notes: string[];
  /** Source paths whose license text is new or changed. Each one changes a signature of the built tree. */
  licenceFiles: string[];
  /**
   * Payload notices whose bytes changed, each with the SHA-256 of the new source file. A build ships a copy of
   * that file, so its payload hash must be this one. A changed notice text is a reason as well.
   */
  refreshedNotices: Record<string, string>;
  /** The payload notices among them whose text changed, which is a reason. The others changed only a year or code. */
  changedNotices: string[];
  /** What changed in the text of each existing file whose changed text is a reason, by source path. */
  diffs: Record<string, string>;
};

type NoticePin = { id: string; licenseFile: string; noticeFiles?: readonly string[] };

/** The source files that ship as notices, each with the payload path of its copy. */
export function shippedNoticeFiles(pin: NoticePin): Map<string, string> {
  return new Map([
    [pin.licenseFile, "notices/" + pin.id + ".txt"],
    ...(pin.noticeFiles ?? []).map((file): [string, string] => [
      file,
      "notices/" + additionalNoticeName(pin.id, file),
    ]),
  ]);
}

/**
 * The SPDX identifier that the reviews must approve for a license name of the archive scan. A name without
 * an entry is approved nowhere: copyleft and source-available licenses, and prose that identifies no single
 * license, such as "BSD license" or an Apache license without a version, and names that the scan reports as
 * unrecognized.
 */
const approvingLicence: Readonly<Record<string, string>> = {
  "Apache-2.0": "Apache-2.0",
  "BSD-2-Clause": "BSD-2-Clause",
  "BSD-3-Clause": "BSD-3-Clause",
  ISC: "ISC",
  MIT: "MIT",
  PostgreSQL: "PostgreSQL",
  Boost: "BSL-1.0",
  "Unicode-3.0": "Unicode-3.0",
  "Public-Domain": "LicenseRef-Public-Domain",
};

/** Whether every target's review approves the named license for the source. */
function isApproved(name: string, approved: readonly string[]): boolean {
  const expression = /^SPDX (.+)$/.exec(name)?.[1];
  if (expression === undefined) {
    const licence = approvingLicence[name];
    return licence !== undefined && approved.includes(licence);
  }
  // A malformed expression identifies nothing. The parentheses need a check of their own: any other stray
  // character ends up in an operand, which then matches no approved license, and so does a missing operand.
  if (/\(\s*\)/.test(expression)) return false;
  let depth = 0;
  for (const character of expression) {
    if (character === "(") depth++;
    else if (character === ")" && --depth < 0) return false;
  }
  if (depth !== 0) return false;
  // Each operand must be approved as written, so an exception counts only together with its license.
  const operands = expression.replaceAll(/[()]/g, " ").split(/\s+(?:AND|OR)\s+/i).map(operand =>
    operand.trim().replaceAll(/\s+/g, " ")
  );
  return operands.every(operand => approved.includes(operand));
}

/** The licenses that all the given reviews approve for each component. */
export function approvedLicences(
  reviews: ReadonlyArray<
    { licenseInventory: { components: ReadonlyArray<{ id: string; licenses: readonly string[] }> } }
  >,
): Map<string, string[]> {
  const approved = new Map<string, string[]>();
  for (const [index, review] of reviews.entries()) {
    const seen = new Set<string>();
    for (const component of review.licenseInventory.components) {
      seen.add(component.id);
      const before = approved.get(component.id);
      if (before !== undefined) {
        approved.set(component.id, before.filter(licence => component.licenses.includes(licence)));
      } else if (index === 0) {
        approved.set(component.id, [...component.licenses]);
      }
    }
    // A component that one target does not review has no license that every target approves.
    for (const id of approved.keys()) if (!seen.has(id)) approved.set(id, []);
  }
  return approved;
}

/** The legal content of a file that ships as a notice: all of a license file, the notice lines of code. */
function noticeText(path: string, text: string): string {
  return isLicenceFile(path) ? licenceFileSignature(path, text) : noticeSignature(text, path) ?? "";
}

/** The notice lines that a code file lost and gained. A diff of the whole file would bury them in its code. */
function noticeLineDiff(path: string, before: string, after: string): string {
  const [old, current] = [before, after].map(text =>
    (noticeSignature(text, path) ?? "").split(" | ").filter(Boolean)
  );
  return [
    ...old!.filter(line => !current!.includes(line)).map(line => "-" + line),
    ...current!.filter(line => !old!.includes(line)).map(line => "+" + line),
  ].join("\n");
}

function decoded(base64: string | null): string | undefined {
  return base64 === null ? undefined : decodeText(Buffer.from(base64, "base64"));
}

/** Applies the rules that need only the two archives: license files, shipped notices and license names. */
export function archiveFindings(
  pin: NoticePin,
  comparison: ArchiveComparison,
  approved: readonly string[],
): ArchiveFindings {
  const reasons: string[] = [];
  const notes: string[] = [];
  const licenceFiles: string[] = [];
  const refreshedNotices: Record<string, string> = {};
  const changedNotices: string[] = [];
  const diffs: Record<string, string> = {};
  const shipped = shippedNoticeFiles(pin);
  for (const entry of comparison.texts) {
    const payload = shipped.get(entry.path);
    // Every file of a directory such as `LICENSES/` is a license text, whatever its own name is.
    const terms = entry.path.split("/").some(part => statesTerms(part));
    if (!terms && payload === undefined) continue;
    const label = payload === undefined ? "license file" : "shipped notice";
    if (!entry.newPresent) {
      if (payload === undefined) notes.push("license file removed: " + entry.path);
      else reasons.push("shipped notice removed: " + entry.path);
      continue;
    }
    const [before, after] = [decoded(entry.old), decoded(entry.new)];
    if (after === undefined || (entry.oldPresent && before === undefined)) {
      // Without both texts nothing shows that the terms are the same.
      reasons.push(label + " changed and is too large, a link or not text: " + entry.path);
      if (terms) licenceFiles.push(entry.path);
      continue;
    }
    if (payload !== undefined) {
      refreshedNotices[payload] = createHash("sha256").update(Buffer.from(entry.new!, "base64"))
        .digest("hex");
    }
    if (before === undefined) {
      reasons.push("new " + label + ": " + entry.path);
      if (terms) licenceFiles.push(entry.path);
      if (payload !== undefined) changedNotices.push(payload);
      continue;
    }
    // A license file is compared whole even when it does not ship; code only by its notice lines.
    const same = terms
      ? licenceFileSignature(entry.path, before) === licenceFileSignature(entry.path, after)
      : noticeText(entry.path, before) === noticeText(entry.path, after);
    if (!same) {
      reasons.push(label + " text changed: " + entry.path);
      if (terms) licenceFiles.push(entry.path);
      if (payload !== undefined) changedNotices.push(payload);
      // Notice lines that only changed their order leave nothing to list.
      const diff = (terms ? "" : noticeLineDiff(entry.path, before, after)) || entry.diff;
      if (diff !== undefined) diffs[entry.path] = diff;
    } else if (payload !== undefined) {
      notes.push("shipped notice changed outside its notice text: " + entry.path);
    }
  }
  for (const [path, names] of Object.entries(comparison.names)) {
    for (const name of names) {
      const subject = name.replace(/^SPDX /, "") + " in " + path;
      if (isApproved(name, approved)) {
        notes.push("approved license named at a new place: " + subject);
      } else reasons.push("license name new to its path: " + subject);
    }
  }
  // A dual-licensed file that drops its approved alternative adds no name. A name that appears together with
  // the removal is already a reason or a note above.
  // What a name offers of the approved licenses: itself, or the approved operands of an SPDX expression that
  // also names others. "MIT OR GPL-2.0-only" offers MIT, although the expression as a whole is not approved.
  const offers = (name: string): string[] => {
    if (isApproved(name, approved)) return [name];
    if (!name.startsWith("SPDX ")) return [];
    return name.slice(5).replaceAll(/[()]/g, " ").split(/\s+(?:AND|OR)\s+/i).map(operand =>
      operand.trim()
    ).filter(operand => approved.includes(operand));
  };
  for (const [path, { before, after }] of Object.entries(comparison.narrowed)) {
    const lost = [...new Set(before.flatMap(offers))];
    if (lost.length > 0
      && after.every(name => before.includes(name) && offers(name).length === 0))
    {
      const spell = (names: readonly string[]): string =>
        names.map(name => name.replace(/^SPDX /, "")).join(", ");
      reasons.push("approved license no longer named: " + spell(lost) + " in " + path
        + ", which still names " + spell(after));
    }
  }
  return { reasons, notes, licenceFiles, refreshedNotices, changedNotices, diffs };
}

const licenceFileEntry = /^licence file (.+) sha256:[0-9a-f]{64}$/;
const mark = String.raw`(?:\(c\)|©|&#169;|&copy;)`;
const year = String.raw`(?:YYYY|(?:19|20)\d\d)`;
// A holder follows the word or the mark together with a year, the word together with the mark, or the SPDX
// tag. The bare word also occurs in messages and translations, which name no holder.
const holderLine = new RegExp(
  String.raw`(?:copyright\s*${mark}?\s*${year}|copyright\s*${mark}\s*(?=\S)|${mark}\s*${year}`
    + String.raw`|SPDX-FileCopyrightText:\s*${mark}?)`
    + String.raw`[\s,;:\-–]*(?:${year}[\s,;:\-–]*)*(?:by\s+)?(.*)$`,
  "i",
);

// OpenSSL and ICU also write "Copyright Nokia 2007-2019". The form is tried only on a line where the pattern
// above finds nothing: in "@copyright Copyright (c) 2008 A. Person" it would take the statement for the name.
const holderBeforeYear = new RegExp(String.raw`[Cc]opyright\s+(\p{Lu}.*?)[\s,]+${year}`, "u");

/** What follows the copyright statement of a notice line, or `undefined` when the line has none. */
function holderText(line: string): string | undefined {
  const text = line.replaceAll(/<[^>]+>/g, " ");
  return holderLine.exec(text)?.[1] ?? holderBeforeYear.exec(text)?.[1];
}

/** A holder's name without what varies between files of the same holder. */
function holderName(text: string): string | undefined {
  // Addresses, years and the reservation of rights vary between files of the same holder.
  const name = text.replaceAll(/<[^>]*>|\([^)]*(?:https?:|@)[^)]*\)|https?:\S+|\S+@\S+/g, " ")
    .replaceAll(/all rights reserved\.?/gi, " ").replaceAll("YYYY", " ")
    .replaceAll(/["';\\]+|\s+-\s+.*$/g, " ").replaceAll(/^[^\p{L}\p{N}]+|[\s.,:]+$/gu, "")
    .replaceAll(/\s+/g, " ").trim().toLowerCase();
  // Two letters are a name too, such as "HP".
  return name.length >= 2 && /\p{L}/u.test(name) ? name : undefined;
}

/** The copyright holders in notice signatures. A license file's signature is a digest and names none. */
export function copyrightHolders(signatures: Iterable<string>): Set<string> {
  const found = new Set<string>();
  for (const signature of signatures) {
    if (licenceFileEntry.test(signature)) continue;
    const lines = signature.split(" | ");
    for (const [index, line] of lines.entries()) {
      const text = holderText(line);
      if (text === undefined) continue;
      // Old BSD headers end the line after the year and name the holder on the next one.
      const name = holderName(text) ?? holderName(lines[index + 1] ?? "");
      if (name !== undefined) found.add(name);
    }
  }
  return found;
}

/**
 * Applies the rules that need a built tree: compares the notice signatures of the reviewed and the built
 * source. A new holder is a reason to stop. A new or changed license file must already be a finding of the
 * archive comparison, so a file that only one of the two scans treats as a license file is an error instead
 * of a silent pass.
 */
export function signatureFindings(
  previous: readonly string[],
  current: readonly string[],
  licenceFiles: readonly string[],
): { reasons: string[]; notes: string[] } {
  const added = current.filter(signature => !previous.includes(signature));
  const gone = previous.filter(signature => !current.includes(signature));
  for (const signature of added) {
    const path = licenceFileEntry.exec(signature)?.[1];
    if (path !== undefined && !licenceFiles.includes(path)) {
      throw new Error(
        "The built tree has a new or changed license file that the archive comparison did not report: "
          + path,
      );
    }
  }
  const known = copyrightHolders(previous);
  const reasons = [...copyrightHolders(current)].filter(name => !known.has(name)).map(name =>
    "new copyright holder: " + name
  );
  const notes = added.length + gone.length === 0
    ? []
    : [`notice signatures: ${added.length} added, ${gone.length} gone, no new copyright holder`];
  return { reasons, notes: reasons.length === 0 ? notes : [] };
}

/**
 * An update that needs a person, with everything found in one run. A reason is a finding of the rules, which
 * a license decision settles. A blocker is a difference that the updater cannot carry forward at all.
 * Without a blocker, a maintainer can accept all reasons with a comment on the pull request.
 */
export class UpdateStoppedError extends Error {
  readonly reasons: readonly string[];
  readonly blockers: readonly string[];
  readonly acceptable: StopRecord["acceptable"];
  constructor(
    reasons: readonly string[],
    blockers: readonly string[] = [],
    acceptable?: StopRecord["acceptable"],
  ) {
    super(
      "The source update needs a review:\n"
        + [...reasons, ...blockers].map(entry => "- " + entry).join("\n"),
    );
    this.name = "UpdateStoppedError";
    this.reasons = reasons;
    this.blockers = blockers;
    this.acceptable = acceptable;
  }
}

/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Checks which source updates keep their license review without a person. The named cases reproduce, in
 * reduced form, what changed in real upstream releases of the pinned sources.
 */
import { hash } from "node:crypto";
import { expect, it } from "vitest";
import { licenceFileSignature } from "../binaries/artifact/notice-scan.ts";
import {
  type ArchiveComparison,
  approvedLicences,
  archiveFindings,
  copyrightHolders,
  signatureFindings,
} from "../binaries/sources/update-rules.ts";

const base64 = (text: string): string => Buffer.from(text).toString("base64");
const newline = String.fromCodePoint(10);
const text = (path: string, before: string | null, after: string | null) => ({
  path,
  oldPresent: before !== null,
  newPresent: after !== null,
  old: before === null ? null : base64(before),
  new: after === null ? null : base64(after),
  ...before !== null && after !== null ? { diff: "-" + before + "\n+" + after } : {},
});
const comparison = (
  texts: ArchiveComparison["texts"] = [],
  names: ArchiveComparison["names"] = {},
  narrowed: ArchiveComparison["narrowed"] = {},
): ArchiveComparison => ({ changed: ["src/changed.c"], names, narrowed, texts });
const pin = { id: "example", licenseFile: "LICENSE", noticeFiles: ["include/cron.h"] };
const header = "/*\n * Copyright (c) 1988 The Regents of the University of California.\n"
  + " * Redistribution and use in source and binary forms are permitted\n */\n";

it("accepts updates that leave license texts, shipped notice texts and license names as reviewed", () => {
  // hypopg 1.4.6: code changes only.
  expect(archiveFindings(pin, comparison(), ["PostgreSQL"])).toEqual({
    reasons: [],
    notes: [],
    licenceFiles: [],
    refreshedNotices: {},
    changedNotices: [],
    diffs: {},
  });
  // OpenSSL 3.5.10: new files under the license that the reviews approve for the source.
  const named = archiveFindings(pin,
    comparison([], {
      "crypto/aes/asm/aesni-xts-avx512.pl": ["Apache-2.0"],
      "crypto/new.c": ["SPDX Apache-2.0 OR MIT"],
    }), ["Apache-2.0", "MIT"]);
  expect(named.reasons).toEqual([]);
  expect(named.notes).toEqual([
    "approved license named at a new place: Apache-2.0 in crypto/aes/asm/aesni-xts-avx512.pl",
    "approved license named at a new place: Apache-2.0 OR MIT in crypto/new.c",
  ]);
  // PostgreSQL minor releases: the code of a source file that ships as a notice changes below its header,
  // and the year of the license file moves.
  const refreshed = archiveFindings(pin,
    comparison([
      text("include/cron.h", header + "int before;\n", header + "int after;\n"),
      text("LICENSE", "Copyright (c) 1996-2025, The Example Group\n\nPermission to use\n",
        "Copyright (c) 1996-2026, The Example Group\nPermission  to use\n"),
    ]), []);
  expect(refreshed.reasons).toEqual([]);
  expect(refreshed.licenceFiles).toEqual([]);
  // Each refreshed notice is bound to the bytes of the new source file, which the build ships as a copy.
  expect(refreshed.refreshedNotices).toEqual({
    "notices/example-include-cron.h.txt": hash("sha256", header + "int after;" + newline),
    "notices/example.txt": hash("sha256",
      "Copyright (c) 1996-2026, The Example Group" + newline + "Permission  to use" + newline),
  });
  expect(refreshed.changedNotices).toEqual([]);
});

it("stops for a new or changed license text and for a changed notice text of a shipped notice", () => {
  // pg_partman 5.4.1: the license file itself has other terms.
  const relicensed = archiveFindings(pin,
    comparison([text("LICENSE", "Permission to use for any purpose\n", "Permission to use\n")]),
    []);
  expect(relicensed.reasons).toEqual(["shipped notice text changed: LICENSE"]);
  expect(relicensed.licenceFiles).toEqual(["LICENSE"]);
  // The new bytes are bound here as well: once a maintainer accepts the change, the build must ship them.
  expect(relicensed.refreshedNotices).toEqual({
    "notices/example.txt": hash("sha256", "Permission to use" + newline),
  });
  expect(relicensed.changedNotices).toEqual(["notices/example.txt"]);
  expect(Object.keys(relicensed.diffs)).toEqual(["LICENSE"]);
  // pg_cron 1.6.7: the notice lines of a source file that ships as a notice change.
  const reworded = archiveFindings(pin,
    comparison([
      text("include/cron.h", header + "int before;\n",
        header.replace("Regents", "Trustees") + "int after;\n"),
    ]), []);
  expect(reworded.reasons).toEqual(["shipped notice text changed: include/cron.h"]);
  // The maintainer sees the notice lines, not the code around them.
  const shown = reworded.diffs["include/cron.h"]!.split("\n");
  expect(shown.map(line => line[0])).toEqual(["-", "+"]);
  expect(shown[1]).toContain("Trustees");
  expect(shown[1]!.slice(1)).toBe(shown[0]!.slice(1).replace("Regents", "Trustees"));
  // lz4 1.10.0: further license files appear, one of them at a path with a space, next to GPL-licensed tools.
  const added = archiveFindings(pin,
    comparison([
      text("examples/COPYING", null, "GNU GENERAL PUBLIC LICENSE\n"),
      text("my docs/LICENSE.txt", null, "Permission to use\n"),
      text("PATENTS", null, "Additional grant of patent rights\n"),
      text("contrib/UNLICENSE", "This is free software\n",
        "This is free and unencumbered software\n"),
      // A file in a license directory is a license text whatever its own name is.
      text("LICENSES/MIT.txt", "Permission is granted\n", "Permission is granted for evaluation\n"),
      // Code and a removed license file are no license text to decide on.
      text("src/copyright.c", "int a;\n", "int b;\n"),
      text("old/COPYING", "Permission to use\n", null),
    ], { NEWS: ["GPL"], "examples/COPYING": ["GPL"] }), ["BSD-2-Clause"]);
  expect(added.reasons).toEqual([
    "new license file: examples/COPYING",
    "new license file: my docs/LICENSE.txt",
    "new license file: PATENTS",
    "license file text changed: contrib/UNLICENSE",
    "license file text changed: LICENSES/MIT.txt",
    "license name new to its path: GPL in NEWS",
    "license name new to its path: GPL in examples/COPYING",
  ]);
  expect(added.licenceFiles).toEqual([
    "examples/COPYING",
    "my docs/LICENSE.txt",
    "PATENTS",
    "contrib/UNLICENSE",
    "LICENSES/MIT.txt",
  ]);
  expect(added.notes).toEqual(["license file removed: old/COPYING"]);
  // Without both texts nothing shows that the terms are unchanged.
  const unreadable = { ...text("LICENSE", "Permission to use\n", null), newPresent: true };
  expect(archiveFindings(pin, comparison([unreadable]), []).reasons).toEqual([
    "shipped notice changed and is too large, a link or not text: LICENSE",
  ]);
  // A new link with a license name has no text to compare.
  const link = { ...text("vendor/LICENSE", null, null), newPresent: true };
  expect(archiveFindings(pin, comparison([link]), []).reasons).toEqual([
    "license file changed and is too large, a link or not text: vendor/LICENSE",
  ]);
  expect(archiveFindings(pin, comparison([text("LICENSE", "Permission\n", null)]), []).reasons)
    .toEqual(["shipped notice removed: LICENSE"]);
});

it("approves a license name only when it identifies one license that every target approves", () => {
  const stops = (name: string, approved: string[]): boolean =>
    archiveFindings(pin, comparison([], { "src/a.c": [name] }), approved).reasons.length > 0;
  const everything = [
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "GPL-2.0-only",
    "MIT",
    "PostgreSQL",
  ];
  // A GPL header copied to an existing file stops, whatever the reviews list.
  expect(stops("GPL", everything)).toBe(true);
  expect(stops("LGPL", everything)).toBe(true);
  // Prose that leaves the variant or the version open identifies no license.
  expect(stops("BSD (variant not stated)", everything)).toBe(true);
  expect(stops("Apache (version not stated)", everything)).toBe(true);
  expect(stops("Apache-2.0", everything)).toBe(false);
  expect(stops("Apache-2.0", ["MIT"])).toBe(true);
  expect(stops("Unicode (version not stated)", [...everything, "Unicode-3.0"])).toBe(true);
  expect(stops("Unicode-3.0", [...everything, "Unicode-3.0"])).toBe(false);
  expect(stops("SPDX MIT", everything)).toBe(false);
  expect(stops("SPDX (MIT AND BSD-2-Clause) OR PostgreSQL", everything)).toBe(false);
  expect(stops("SPDX MIT AND Zlib", everything)).toBe(true);
  expect(stops("SPDX (MIT", everything)).toBe(true);
  expect(stops("SPDX MIT) OR (PostgreSQL", everything)).toBe(true);
  expect(stops("SPDX MIT AND ()", everything)).toBe(true);
  expect(stops("SPDX () MIT", everything)).toBe(true);
  // A stated BSD variant and ISC are licenses of their own, approved like any other.
  expect(stops("BSD-3-Clause", everything)).toBe(false);
  expect(stops("BSD-3-Clause", ["MIT"])).toBe(true);
  expect(stops("ISC", everything)).toBe(true);
  expect(stops("ISC", ["ISC"])).toBe(false);
  // A license that the name list does not know is approved nowhere.
  expect(stops("Unrecognized (Example Public License)", everything)).toBe(true);
  // An exception is approved only together with its license, as the reviews spell it.
  expect(stops("SPDX Apache-2.0 WITH LLVM-exception", everything)).toBe(true);
  expect(stops("SPDX Apache-2.0 WITH LLVM-exception", ["Apache-2.0 WITH LLVM-exception"])).toBe(
    false,
  );
  expect(stops("SPDX GPL-2.0-only WITH Classpath-exception-2.0", everything)).toBe(true);

  // A file that loses its approved alternative keeps only terms that no review covers.
  const narrowed = (before: string[], after: string[], approved: string[]): string[] =>
    archiveFindings(pin, comparison([], {}, { "src/a.c": { before, after } }), approved).reasons;
  expect(narrowed(["GPL", "MIT"], ["GPL"], ["MIT"])).toEqual([
    "approved license no longer named: MIT in src/a.c, which still names GPL",
  ]);
  // The same license in another spelling is still named, and an unapproved source had nothing to lose.
  expect(narrowed(["GPL", "MIT"], ["GPL", "SPDX MIT"], ["MIT"])).toEqual([]);
  expect(narrowed(["GPL", "MIT"], ["GPL"], ["PostgreSQL"])).toEqual([]);
  // An alternative of an SPDX expression is an approved license of the file as well.
  expect(narrowed(["GPL", "SPDX MIT OR GPL-2.0-only"], ["GPL"], ["MIT"])).toEqual([
    "approved license no longer named: MIT in src/a.c, which still names GPL",
  ]);
  expect(
    narrowed(["GPL", "MIT", "SPDX MIT OR GPL-2.0-only"], ["GPL", "SPDX MIT OR GPL-2.0-only"], [
      "MIT",
    ]),
  ).toEqual([]);

  const review = (licenses: Record<string, string[]>) => ({
    licenseInventory: {
      components: Object.entries(licenses).map(([id, list]) => ({ id, licenses: list })),
    },
  });
  // A license approved on five targets only is not approved for the source.
  const approved = approvedLicences([
    ...Array.from({ length: 5 }, () => review({ zlib: ["Zlib", "MIT"], icu: ["ICU"] })),
    review({ zlib: ["Zlib"] }),
  ]);
  expect(approved.get("zlib")).toEqual(["Zlib"]);
  expect(approved.get("icu")).toEqual([]);
});

it("stops for a copyright holder that is new to the source", () => {
  const reviewed = [
    "Copyright YYYY The OpenSSL Project Authors. All Rights Reserved. | Licensed under the Apache License 2.0",
    "Copyright (c) YYYY-YYYY, PostgreSQL Global Development Group",
    "licence file LICENSE.txt sha256:" + "1".repeat(64),
  ];
  expect([...copyrightHolders(reviewed)]).toEqual([
    "the openssl project authors",
    "postgresql global development group",
  ]);
  // The SPDX tag names a holder, and old BSD headers name it on the line after the year.
  expect([
    ...copyrightHolders([
      "SPDX-FileCopyrightText: YYYY Jane Doe <jane@example.org>",
      '.\\" Copyright (c) YYYY | .\\" The Regents of the University of California. All rights reserved.',
    ]),
  ]).toEqual(["jane doe", "the regents of the university of california"]);
  expect(
    signatureFindings(["SPDX-FileCopyrightText: YYYY Jane Doe"], [
      "SPDX-FileCopyrightText: YYYY John Roe",
    ], []).reasons,
  ).toEqual(["new copyright holder: john roe"]);
  expect([...copyrightHolders(["Copyright (c) YYYY 株式会社サンプル"])]).toEqual([
    "株式会社サンプル",
  ]);
  expect([...copyrightHolders(["Copyright (c) YYYY HP"])]).toEqual(["hp"]);
  // OpenSSL and ICU also name the holder before the year.
  expect([
    ...copyrightHolders([
      "Copyright Example Corp YYYY",
      "(C) Copyright IBM Corp. YYYY - All Rights Reserved",
    ]),
  ]).toEqual(["example corp", "ibm corp"]);
  // A documentation tag in front of the statement is not the holder.
  expect([...copyrightHolders(["@copyright Copyright (c) YYYY Example Person <p@example.org>"])])
    .toEqual(["example person"]);
  // A message or a translation that contains the bare word names no holder.
  expect(copyrightHolders(['printf("Copyright information is in the file COPYING")']).size).toBe(0);
  // hypopg 1.4.6: known lines in a new combination, and a line without a holder.
  const rearranged = signatureFindings(reviewed, [
    ...reviewed.slice(1),
    "Copyright YYYY The OpenSSL Project Authors. All Rights Reserved.",
    "Portions Copyright (c) YYYY, PostgreSQL Global Development Group <pgsql@example.org> | see the file",
  ], []);
  expect(rearranged).toEqual({
    reasons: [],
    notes: ["notice signatures: 2 added, 1 gone, no new copyright holder"],
  });
  // OpenSSL 3.5.9: a red-black tree imported from OpenBSD.
  expect(
    signatureFindings(reviewed, [
      ...reviewed,
      "Copyright YYYY Niels Provos <provos@citi.umich.edu> | Copyright (c) YYYY David Gwynne <dlg@openbsd.org>",
    ], []).reasons,
  ).toEqual(["new copyright holder: niels provos", "new copyright holder: david gwynne"]);
});

it("refuses a license file change that the archive comparison did not report", () => {
  const reviewed = [licenceFileSignature("my docs/LICENSE.txt", "Permission to use\n")];
  const built = [licenceFileSignature("my docs/LICENSE.txt", "Permission to use and sell\n")];
  expect(() => signatureFindings(reviewed, built, [])).toThrow(
    "did not report: my docs/LICENSE.txt",
  );
  expect(signatureFindings(reviewed, built, ["my docs/LICENSE.txt"]).reasons).toEqual([]);
  // A removed license file is information.
  expect(signatureFindings(reviewed, [], []).reasons).toEqual([]);
});

/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Checks the archive readers on crafted archives, and what the extractor writes and refuses. */
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import { type ArchiveEntry, readArchive } from "../src/archive.ts";
import { extractArchive } from "../src/extract.ts";
import type { Target } from "../src/platform.ts";
import { packTar, packZip, tarData, type TarMember, type ZipMember } from "./archives.ts";

const posix = process.platform !== "win32";

/** Reads a whole archive, with the content of its files. */
async function read(archive: Buffer, format: "tar" | "zip"): Promise<unknown[]> {
  const entries: unknown[] = [];
  const target = format === "zip" ? "windows-x64" : "linux-x64-glibc";
  for await (const entry of readArchive(archive, target)) {
    entries.push(entry.kind === "file"
      ? { ...entry, content: Buffer.from(await entry.content()).toString("latin1") }
      : entry);
  }
  return entries;
}

const large = "0123456789abcdef".repeat(20_000);

test("reads what the packers write", async () => {
  assert.deepEqual(
    await read(
      packTar([
        { name: "./", type: "5" },
        { name: "./bin/", type: "5" },
        { name: "./bin/psql", mode: 0o755, content: "program" },
        { name: "./lib/empty" },
        { name: "./lib/large", content: large },
        { name: "./lib/link", type: "2", link: "large" },
        { name: "name", prefix: "./share/long", content: "x" },
      ]),
      "tar",
    ),
    [
      { path: "", kind: "directory" },
      { path: "bin", kind: "directory" },
      { path: "bin/psql", kind: "file", executable: true, content: "program" },
      { path: "lib/empty", kind: "file", executable: false, content: "" },
      { path: "lib/large", kind: "file", executable: false, content: large },
      { path: "lib/link", kind: "symlink", target: "large" },
      { path: "share/long/name", kind: "file", executable: false, content: "x" },
    ],
  );
  assert.deepEqual(
    await read(
      packZip([
        { name: "bin/" },
        { name: "bin/psql.exe", content: large },
        { name: "lib/empty" },
        { name: "lib/stored", content: "x", stored: true },
      ]),
      "zip",
    ),
    [
      { path: "bin", kind: "directory" },
      { path: "bin/psql.exe", kind: "file", executable: false, content: large },
      { path: "lib/empty", kind: "file", executable: false, content: "" },
      { path: "lib/stored", kind: "file", executable: false, content: "x" },
    ],
  );
});

test("refuses tar archives that the packer does not write", async () => {
  const file: TarMember = { name: "./lib/a", content: "data" };
  const members: Array<[string, TarMember, RegExp]> = [
    ...["x", "g", "L", "K", "1", "3", "4", "6", "7", "\0"].map(
      (type): [string, TarMember, RegExp] => [
        "the type " + JSON.stringify(type),
        { ...file, type },
        /unsupported type/,
      ],
    ),
    ["a wrong checksum", { ...file, wrongChecksum: true }, /wrong checksum/],
    ["GNU tar's signature", {
      ...file,
      change: header => {
        header.write("ustar  \0", 257, "latin1");
      },
    }, /not plain USTAR/],
    ["a size that fills its field", {
      ...file,
      change: header => {
        header.write("000000000004", 124, "latin1");
      },
    }, /invalid number/],
    ["a binary size", {
      ...file,
      change: header => {
        header.writeUInt8(0x80, 124);
      },
    }, /invalid number/],
    ["a directory with data", { ...file, type: "5" }, /unsupported type/],
    ["a link with data", { ...file, type: "2", link: "b" }, /unsupported type/],
    ["a file with a link's target", { ...file, link: "b" }, /unsupported type/],
    ["a name outside ASCII", { name: "./lib/\u00E4" }, /not printable ASCII/],
    ["a link outside ASCII", { name: "./lib/a", type: "2", link: "\u00E4" }, /not printable ASCII/],
  ];
  for (const [what, member, problem] of members) {
    await assert.rejects(read(packTar([member]), "tar"), problem, what);
  }
  const complete = packTar([file]);
  const archives: Array<[string, Buffer, RegExp]> = [
    ["cut gzip data", complete.subarray(0, -12), /unexpected end of file/],
    [
      "a changed gzip checksum",
      Buffer.concat([complete.subarray(0, -8), Buffer.alloc(8)]),
      /incorrect data check/,
    ],
    ["no gzip data", tarData([file]), /incorrect header check/],
    // Zeros, which would otherwise count as more of the end.
    [
      "a second gzip member",
      Buffer.concat([complete, gzipSync(Buffer.alloc(512))]),
      /[Tt]railing junk/,
    ],
    ["an end within a file", gzipSync(tarData([file]).subarray(0, 600)), /ends early/],
    ["no end", packTar([file], Buffer.alloc(0)), /ends early/],
    ["half an end", packTar([file], Buffer.alloc(512)), /no complete end/],
    [
      "data after the end",
      packTar([file], Buffer.concat([Buffer.alloc(1024), tarData([file])])),
      /data after its end/,
    ],
  ];
  for (const [what, archive, problem] of archives) {
    await assert.rejects(read(archive, "tar"), problem, what);
  }
});

test("refuses ZIP archives that the packer does not write", async () => {
  const file: ZipMember = { name: "lib/a", content: large };
  const second: ZipMember = { name: "lib/b", content: "b" };
  const set = (offset: number, value: number, bytes: 2 | 4 = 2) => (header: Buffer): void => {
    header.writeUIntLE(value, offset, bytes);
  };
  const cases: Array<[string, Buffer, RegExp]> = [
    ["encryption", packZip([{ ...file, both: set(2, 1) }]), /features/],
    ["a data descriptor", packZip([{ ...file, both: set(2, 8) }]), /features/],
    ["an extra field", packZip([{ ...file, both: set(24, 4) }]), /features/],
    ["a comment of an entry", packZip([{ ...file, central: set(32, 1) }]), /features/],
    ["Unix modes", packZip([{ ...file, central: set(38, 0x81_ED_00_00, 4) }]), /features/],
    ["an entry made on Unix", packZip([{ ...file, central: set(4, 0x03_14) }]), /features/],
    ["another disk", packZip([{ ...file, central: set(34, 1) }]), /features/],
    ["another compression method", packZip([{ ...file, both: set(4, 12) }]), /method 12/],
    ["a directory with data", packZip([{ name: "lib/", content: "x" }]), /has data/],
    ["a directory with a CRC", packZip([{ name: "lib/", both: set(10, 1, 4) }]), /has data/],
    [
      "bytes after the deflated data",
      packZip([{ ...file, packed: Buffer.concat([deflateRawSync(large), Buffer.from("x")]) }]),
      /[Tt]railing junk/,
    ],
    ["a wrong CRC", packZip([{ ...file, both: set(10, 1, 4) }]), /does not match its size/],
    [
      "a size that is too large",
      packZip([{ ...file, both: set(18, large.length + 1, 4) }]),
      /does not match its size/,
    ],
    [
      "a size that is too small",
      packZip([{ ...file, both: set(18, 10, 4) }]),
      /larger than 10 bytes/,
    ],
    [
      "a local header with another size",
      packZip([{ ...file, local: set(22, 1, 4) }]),
      /headers of lib\/a disagree/,
    ],
    [
      "a local header without its signature",
      packZip([{ ...file, local: set(0, 0) }]),
      /headers of lib\/a disagree/,
    ],
    [
      "an entry that overlaps another",
      packZip([file, { ...second, central: set(42, 0, 4) }]),
      /headers of lib\/b disagree/,
    ],
    ["ZIP64 sizes", packZip([{ ...file, both: set(14, 0xFF_FF_FF_FF, 4) }]), /disagree/],
    ["a name outside ASCII", packZip([{ name: "lib/\u00E4" }]), /not printable ASCII/],
    [
      "a directory without its signature",
      packZip([{ ...file, central: set(0, 0) }]),
      /directory is damaged/,
    ],
    [
      "fewer entries than it has",
      packZip([file, second], end => {
        end.writeUInt16LE(1, 8);
        end.writeUInt16LE(1, 10);
      }),
      /no entry describes/,
    ],
    [
      "more entries than it has",
      packZip([file], end => {
        end.writeUInt16LE(2, 8);
        end.writeUInt16LE(2, 10);
      }),
      /directory is damaged/,
    ],
    [
      "an entry that does not fit in its directory",
      packZip([file], end => {
        end.writeUInt16LE(2, 8);
        end.writeUInt16LE(2, 10);
      }, { inDirectory: Buffer.from("PK\u0001\u0002", "latin1") }),
      /directory is damaged/,
    ],
    [
      "bytes before its directory",
      packZip([file], undefined, { beforeDirectory: Buffer.alloc(1) }),
      /no entry describes/,
    ],
    [
      "bytes at the end of its directory",
      packZip([file], undefined, { inDirectory: Buffer.alloc(1) }),
      /no entry describes/,
    ],
    ["several disks", packZip([file], set(4, 1)), /end record/],
    ["entries on another disk", packZip([file], set(8, 2)), /end record/],
    ["a comment", packZip([file], set(20, 1)), /end record/],
    ["ZIP64", packZip([file], set(16, 0xFF_FF_FF_FF, 4)), /end record/],
    ["data after its end", Buffer.concat([packZip([file]), Buffer.alloc(1)]), /no end record/],
    ["nothing", Buffer.alloc(0), /no end record/],
  ];
  for (const [what, archive, problem] of cases) {
    await assert.rejects(read(archive, "zip"), problem, what);
  }
  // The name repeats in the local header, where another one could stand.
  const renamed = packZip([file]);
  renamed.write("lib/z", 30, "latin1");
  await assert.rejects(read(renamed, "zip"), /headers of lib\/a disagree/);
});

test("names both formats when an archive has the other one", async () => {
  await assert.rejects(read(packTar([{ name: "./", type: "5" }]), "zip"),
    /it is a \.tar\.gz archive, but windows-x64 needs a \.zip archive/);
  await assert.rejects(read(packZip([{ name: "lib/a" }]), "tar"),
    /it is a \.zip archive, but \S+ needs a \.tar\.gz archive/);
});

const file = (path: string, executable = false): ArchiveEntry => ({
  path,
  kind: "file",
  executable,
  content: () => Promise.resolve(Buffer.from(path)),
});
const directory = (path: string): ArchiveEntry => ({ path, kind: "directory" });
const link = (path: string, target: string): ArchiveEntry => ({ path, kind: "symlink", target });

/** Runs `use` with a new directory inside another one, which shows what is written outside. */
async function inDirectory(use: (staging: string, parent: string) => Promise<void>): Promise<void> {
  const parent = await mkdtemp(join(tmpdir(), "portable-postgres-extract-"));
  try {
    const staging = join(parent, "staging");
    await mkdir(staging);
    await use(staging, parent);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

test("writes files, directories and links, with modes that the umask can only reduce", async () => {
  const umask = posix ? process.umask(0o022) : 0;
  try {
    for (const mask of [0o022, 0o002, 0o000, 0o077]) {
      if (posix) process.umask(mask);
      await inDirectory(async staging => {
        await extractArchive(
          [
            directory(""),
            // A link before its target, a directory that no entry lists, and one that is listed after its content.
            ...posix ? [link("lib/link", "deep/er/file")] : [],
            file("bin/psql", true),
            file("lib/deep/er/file"),
            directory("lib/deep"),
            directory("bin"),
            file("native-artifact.json"),
          ],
          staging,
        );
        assert.equal(await readFile(join(staging, "lib", "deep", "er", "file"), "utf8"),
          "lib/deep/er/file");
        if (!posix) return;
        const mode = async (path: string): Promise<number> =>
          // Without the set-ID bits: a new directory can inherit one from its parent.
          (await lstat(join(staging, path))).mode & 0o777;
        assert.equal(await mode("bin"), 0o755 & ~mask);
        assert.equal(await mode("lib/deep/er"), 0o755 & ~mask);
        assert.equal(await mode("bin/psql"), 0o755 & ~mask);
        assert.equal(await mode("native-artifact.json"), 0o644 & ~mask);
        assert.equal(await readlink(join(staging, "lib", "link")), "deep/er/file");
      });
    }
  } finally {
    if (posix) process.umask(umask);
  }
});

test("takes nothing but the execute bit from a tar entry's mode", {
  skip: posix ? false : "Windows has no file modes",
}, async () => {
  await inDirectory(async staging => {
    await extractArchive(
      readArchive(
        packTar([
          { name: "./bin/setuid", mode: 0o6777, content: "x" },
          { name: "./lib/writable", mode: 0o666, content: "x" },
        ]),
        "linux-x64-glibc",
      ),
      staging,
    );
    assert.equal((await lstat(join(staging, "bin", "setuid"))).mode & 0o7022, 0);
    assert.equal((await lstat(join(staging, "lib", "writable"))).mode & 0o7133, 0);
  });
});

test("refuses entries that must not be written, and writes nothing outside", async () => {
  const cases: Array<[string, ArchiveEntry[], RegExp]> = [
    ...[
      "/etc/passwd",
      "C:/x",
      "../x",
      "lib/../../x",
      "lib\\x",
      "lib//x",
      "lib/./x",
      "lib/con",
      "lib/x:stream",
      "lib/x.",
      "lib/x ",
      "x",
      "etc/x",
    ].flatMap((path): Array<[string, ArchiveEntry[], RegExp]> => [
      [`the file ${path}`, [file(path)], /path|segment|reserved/],
      [`the directory ${path}`, [directory(path)], /path|segment|reserved/],
    ]),
    ["a file as the root", [file("")], /the root is no directory/],
    ["a file as a payload directory", [file("lib")], /lib is no directory/],
    ["a link as a payload directory", [link("lib", "bin")], /lib is no directory/],
    ["a directory as the manifest", [directory("native-artifact.json")], /is no file/],
    ["a link as the manifest", [link("native-artifact.json", "lib/a")], /is no file/],
    ["a file twice", [file("lib/a"), file("lib/a")], /appears twice/],
    ["a directory twice", [directory("lib/a"), directory("lib/a")], /appears twice/],
    ["the root twice", [directory(""), directory("")], /appears twice/],
    ["a file where a directory is", [file("lib/a/b"), file("lib/a")], /collide/],
    ["a listed directory as a file", [directory("lib/a"), file("lib/a")], /appears twice/],
    ["a directory where a file is", [file("lib/a"), directory("lib/a")], /appears twice/],
    ["a file below a file", [file("lib/a"), file("lib/a/b")], /collide/],
    ["a file below a link", [link("lib/a", "b"), file("lib/a/b")], /collide/],
    ["files that differ in case", [file("lib/a"), file("lib/A")], /collide/],
    ["parents that differ in case", [file("lib/a/x"), file("lib/A/y")], /collide/],
    ...[
      "/etc/passwd",
      "../../etc/passwd",
      "..",
      "missing",
      "other",
      "deep",
      "..\\lib\\file",
      "",
      // Joined with the link's directory, or normalized, these name a file of the archive.
      "/file",
      "x\\y/../file",
      "../native-artifact.json",
    ].map((target): [string, ArchiveEntry[], RegExp] => [
      "a link to " + JSON.stringify(target),
      [
        file("lib/file"),
        file("lib/deep/x"),
        file("native-artifact.json"),
        link("lib/link", target),
        link("lib/other", "file"),
      ],
      /link lib\/\w+ does not point to a file/,
    ]),
  ];
  for (const [what, entries, problem] of cases) {
    await inDirectory(async (staging, parent) => {
      await assert.rejects(extractArchive(entries, staging), problem, what);
      assert.deepEqual(await readdir(parent), ["staging"], what);
      assert.ok(!(await readdir(staging, { recursive: true })).includes(join("lib", "link")), what);
    });
  }
});

test("takes no other name for the root than the packer's", async () => {
  const archives: Array<[Target, Buffer]> = [
    ["linux-x64-glibc", packTar([{ name: "/", type: "5" }])],
    ["linux-x64-glibc", packTar([{ name: ".//", type: "5" }])],
    ["linux-x64-glibc", packTar([{ name: "", type: "5" }])],
    ["windows-x64", packZip([{ name: "/" }])],
  ];
  for (const [target, archive] of archives) {
    await inDirectory(async staging => {
      await assert.rejects(extractArchive(readArchive(archive, target), staging),
        /absolute path: \/|has no name/);
    });
  }
});

test("stops at an abort, after the files that it has begun", async () => {
  await inDirectory(async staging => {
    const controller = new AbortController();
    const reason = new Error("enough");
    let finished = false;
    function* endless(): Generator<ArchiveEntry> {
      try {
        for (let index = 0;; index++) {
          if (index === 10) controller.abort(reason);
          yield file(`lib/${index}`);
        }
      } finally {
        finished = true;
      }
    }
    await assert.rejects(extractArchive(endless(), staging, controller.signal),
      (error: unknown) => error === reason);
    // The source was closed, and nothing is written after the rejection.
    assert.ok(finished);
    const written = await readdir(join(staging, "lib"));
    assert.ok(written.length <= 10, String(written.length));
    for (const name of written) {
      assert.equal(await readFile(join(staging, "lib", name), "utf8"), `lib/${name}`);
    }
  });
});

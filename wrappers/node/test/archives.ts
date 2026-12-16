/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Writes archives in the two formats of a native release, byte by byte, so that a test can give them any content and
 * change any header, which the tools that pack real archives do not allow.
 */
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import type { Target } from "../src/platform.ts";

export interface TarMember {
  readonly name: string;
  /** Default `0`, a regular file. */
  readonly type?: string;
  readonly mode?: number;
  readonly content?: string | Buffer;
  readonly link?: string;
  /** The start of a long name, which a header stores apart from its end. */
  readonly prefix?: string;
  /** Changes the header before its checksum is written. */
  readonly change?: (header: Buffer) => void;
  /** Writes another checksum than the header's. */
  readonly wrongChecksum?: boolean;
}

/** The tar data of the members, with `end` after them: two blocks of zeros unless the test gives something else. */
export function tarData(
  members: readonly TarMember[],
  end: Buffer = Buffer.alloc(1024),
): Buffer {
  const blocks: Buffer[] = [];
  for (const member of members) {
    const { name, type = "0", mode = type === "0" ? 0o644 : 0o755, link = "", prefix = "" } =
      member;
    const content = Buffer.from(member.content ?? "");
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "latin1");
    header.write(mode.toString(8).padStart(6, "0") + " \0", 100, "latin1");
    header.write(content.length.toString(8).padStart(11, "0") + " ", 124, "latin1");
    header.write("7033241600 ", 136, "latin1");
    header.write(type, 156, "latin1");
    header.write(link, 157, 100, "latin1");
    header.write("ustar\u000000", 257, "latin1");
    header.write(prefix, 345, 155, "latin1");
    member.change?.(header);
    header.fill(" ", 148, 156);
    let sum = member.wrongChecksum === true ? 1 : 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
    blocks.push(header, content, Buffer.alloc((512 - content.length % 512) % 512));
  }
  return Buffer.concat([...blocks, end]);
}

export function packTar(members: readonly TarMember[], end?: Buffer): Buffer {
  return gzipSync(tarData(members, end));
}

export interface ZipMember {
  /** Ends with `/` for a directory. */
  readonly name: string;
  readonly content?: string | Buffer;
  /** Stores the content instead of deflating it. */
  readonly stored?: boolean;
  /** The data as it stands in the archive, instead of the deflated content. */
  readonly packed?: Buffer;
  /** Change the two headers; what `both` does to the fields of the central one is repeated in the local one. */
  readonly central?: (header: Buffer) => void;
  readonly local?: (header: Buffer) => void;
  readonly both?: (fields: Buffer) => void;
}

/** `gaps` are bytes that the end record counts but no entry describes: before the directory, and at its end. */
export function packZip(
  members: readonly ZipMember[],
  changeEnd?: (record: Buffer) => void,
  gaps: { readonly beforeDirectory?: Buffer; readonly inDirectory?: Buffer } = {},
): Buffer {
  const data: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const { name, content = "", stored = false, central, local, both } = member;
    const isDirectory = name.endsWith("/");
    const bytes = Buffer.from(content);
    const packed = member.packed ?? (isDirectory || stored ? bytes : deflateRawSync(bytes));
    // What both headers have in common: from the needed version to the length of the extra field.
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(isDirectory || stored ? 0 : 8, 4);
    fields.writeUInt32LE(0x28_21_00_00, 6);
    fields.writeUInt32LE(crc32(bytes), 10);
    fields.writeUInt32LE(packed.length, 14);
    fields.writeUInt32LE(bytes.length, 18);
    fields.writeUInt16LE(Buffer.byteLength(name, "latin1"), 22);
    both?.(fields);
    const localHeader = Buffer.concat([Buffer.from("PK\u0003\u0004", "latin1"), fields]);
    local?.(localHeader);
    const centralHeader = Buffer.alloc(46);
    centralHeader.write("PK\u0001\u0002", "latin1");
    centralHeader.writeUInt16LE(20, 4);
    fields.copy(centralHeader, 6);
    centralHeader.writeUInt32LE(isDirectory ? 0x10 : 0x20, 38);
    centralHeader.writeUInt32LE(offset, 42);
    central?.(centralHeader);
    data.push(localHeader, Buffer.from(name, "latin1"), packed);
    directory.push(centralHeader, Buffer.from(name, "latin1"));
    offset += localHeader.length + name.length + packed.length;
  }
  const { beforeDirectory = Buffer.alloc(0), inDirectory = Buffer.alloc(0) } = gaps;
  const listed = Buffer.concat([...directory, inDirectory]);
  const end = Buffer.alloc(22);
  end.write("PK\u0005\u0006", "latin1");
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(listed.length, 12);
  end.writeUInt32LE(offset + beforeDirectory.length, 16);
  changeEnd?.(end);
  return Buffer.concat([...data, beforeDirectory, listed, end]);
}

/** Packs an extracted installation in its target's format, with its entries in the order of the real packers. */
export async function packInstallation(root: string, target: Target): Promise<Buffer> {
  const paths: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = directory === "" ? entry.name : `${directory}/${entry.name}`;
      paths.push(path);
      if (entry.isDirectory()) await visit(path);
    }
  };
  await visit("");
  paths.sort();
  if (target === "windows-x64") {
    return packZip(
      await Promise.all(
        paths.map(async (path): Promise<ZipMember> =>
          (await lstat(join(root, path))).isDirectory()
            ? { name: path + "/" }
            : { name: path, content: await readFile(join(root, path)) }
        ),
      ),
    );
  }
  const members = await Promise.all(paths.map(async (path): Promise<TarMember> => {
    const facts = await lstat(join(root, path));
    if (facts.isDirectory()) return { name: `./${path}/`, type: "5" };
    return facts.isSymbolicLink()
      ? { name: "./" + path, type: "2", link: await readlink(join(root, path)) }
      : {
        name: "./" + path,
        mode: facts.mode & 0o777,
        content: await readFile(join(root, path)),
      };
  }));
  return packTar([{ name: "./", type: "5" }, ...members]);
}

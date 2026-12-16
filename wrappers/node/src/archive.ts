/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/**
 * Reads the two archive formats of a native release: gzip-compressed USTAR for Linux and macOS, and ZIP for Windows.
 * The readers accept only what the release's packers write (`binaries/artifact/archive.ts` and
 * `binaries/windows/pack-zip.py`) and refuse everything else, instead of supporting the formats in general: an archive
 * with other features is not one of ours. They check each entry's own data. Which paths and links are safe to write is
 * decided in `extract.ts`.
 */
import { crc32, createGunzip, inflateRaw } from "node:zlib";
import type { Target } from "./platform.ts";

/** An entry of an archive. The path of the archive's root is empty, and a directory's has no slash at its end. */
export type ArchiveEntry =
  | { readonly path: string; readonly kind: "directory" }
  | {
    readonly path: string;
    readonly kind: "file";
    readonly executable: boolean;
    /** The file's bytes, which a ZIP archive's reader inflates and checks only now. */
    readonly content: () => Promise<Uint8Array>;
  }
  | { readonly path: string; readonly kind: "symlink"; readonly target: string };

/**
 * The most bytes that an archive may have, about seven times as many as today's. It is in memory as a whole while it is
 * checked and extracted, whoever names its size.
 */
export const maxArchiveSize = 256 * 1024 * 1024;

/** Throws when an archive has more bytes than any may have, or not as many as its source says. */
export function checkSize(size: number, expected: number | undefined): void {
  if (size > maxArchiveSize) {
    throw new Error(`it has ${size} bytes, allowed are at most ${maxArchiveSize}`);
  }
  if (expected !== undefined && size !== expected) {
    throw new Error(`it has ${size} bytes, expected are ${expected}`);
  }
}

/** Reads the entries of a target's archive in their order. A caller that stops early leaves nothing open. */
export function readArchive(
  archive: Buffer,
  target: Target,
): AsyncIterable<ArchiveEntry> | Iterable<ArchiveEntry> {
  const zip = target === "windows-x64";
  // The archive of another platform is a likely mistake, for which the readers would only report a damaged file.
  const [own, other, otherStart] = zip
    ? [".zip", ".tar.gz", "\u001F\u008B"]
    : [".tar.gz", ".zip", "PK"];
  if (archive.toString("latin1", 0, 2) === otherStart) {
    throw new Error(`it is a ${other} archive, but ${target} needs a ${own} archive`);
  }
  return zip ? readZip(archive) : readTar(archive);
}

/** The packers write names in printable ASCII only. */
const printableAscii = /^[\u0020-\u007E]*$/;

/** The size of a tar header, and the unit to which every member's data is filled up. */
const tarBlock = 512;

async function* readTar(archive: Buffer): AsyncGenerator<ArchiveEntry, void, undefined> {
  const gunzip = createGunzip({ rejectGarbageAfterEnd: true });
  gunzip.end(archive);
  const source = new ByteReader(gunzip);
  try {
    for (;;) {
      const header = await source.take(tarBlock);
      if (isZero(header)) break;
      const { entry, size } = tarEntry(header);
      const padded = Math.ceil(size / tarBlock) * tarBlock;
      const data = (await source.take(padded)).subarray(0, size);
      yield entry.kind === "file"
        ? { ...entry, content: () => Promise.resolve(data) }
        : entry;
    }
    // The end is marked by two blocks of zeros; some writers add more. Reading to the end also lets gunzip compare
    // its checksum.
    const rest = await source.rest();
    if (rest.length < tarBlock || rest.length % tarBlock !== 0 || !isZero(rest)) {
      throw new Error("the archive has data after its end, or no complete end");
    }
  } finally {
    gunzip.destroy();
  }
}

type TarEntry =
  | Exclude<ArchiveEntry, { kind: "file" }>
  | { readonly path: string; readonly kind: "file"; readonly executable: boolean };

function tarEntry(header: Buffer): { entry: TarEntry; size: number } {
  const text = (offset: number, length: number): string =>
    header.toString("latin1", offset, offset + length).replace(/\0.*$/s, "");
  const octal = (offset: number, length: number): number => {
    const digits = /^([0-7]+)[ \0]+$/.exec(header.toString("latin1", offset, offset + length))?.[1];
    if (digits === undefined) throw new Error("a tar header has an invalid number");
    return Number.parseInt(digits, 8);
  };
  // The header's checksum counts its own field as spaces.
  let sum = 0;
  for (const [index, byte] of header.entries()) sum += index >= 148 && index < 156 ? 0x20 : byte;
  if (octal(148, 8) !== sum) throw new Error("a tar header has a wrong checksum");
  if (header.toString("latin1", 257, 265) !== "ustar\u000000") {
    throw new Error("a tar header is not plain USTAR");
  }
  // The prefix holds the start of a name that is longer than the name field.
  const prefix = text(345, 155);
  const name = (prefix === "" ? "" : prefix + "/") + text(0, 100);
  // Without this, an empty name would pass as the archive's root, which is `./`.
  if (name === "") throw new Error("a tar header has no name");
  const link = text(157, 100);
  if (!printableAscii.test(name) || !printableAscii.test(link)) {
    throw new Error("a name is not printable ASCII: " + JSON.stringify(name));
  }
  const path = name.replace(/^\.\//, "");
  const size = octal(124, 12);
  const type = header.toString("latin1", 156, 157);
  if (type === "0" && link === "") {
    return { entry: { path, kind: "file", executable: (octal(100, 8) & 0o111) !== 0 }, size };
  }
  if (type === "5" && size === 0 && link === "") {
    return { entry: { path: withoutSlash(path), kind: "directory" }, size };
  }
  if (type === "2" && size === 0) return { entry: { path, kind: "symlink", target: link }, size };
  // Among them hard links, devices, and the headers with which PAX and GNU tar extend the format.
  throw new Error(`unsupported type ${JSON.stringify(type)} of ${name}`);
}

/** Takes the slash from the end of a directory's name. That of `/` stays, so that it does not look like the root. */
function withoutSlash(name: string): string {
  return name.replace(/(?<=.)\/$/, "");
}

function isZero(bytes: Buffer): boolean {
  return bytes.every(byte => byte === 0);
}

/** Takes exact amounts from a stream of chunks. */
class ByteReader {
  readonly #chunks: AsyncIterator<Buffer>;
  #pending: Buffer[] = [];
  #length = 0;

  constructor(chunks: AsyncIterable<Buffer>) {
    this.#chunks = chunks[Symbol.asyncIterator]();
  }

  async take(length: number): Promise<Buffer> {
    while (this.#length < length) {
      if (!await this.#read()) throw new Error("the archive ends early");
    }
    const [first] = this.#pending;
    // Joined once per call, not once per chunk, so that a large file is not copied again and again.
    const bytes = this.#pending.length === 1 && first !== undefined
      ? first
      : Buffer.concat(this.#pending);
    this.#pending = [bytes.subarray(length)];
    this.#length -= length;
    return bytes.subarray(0, length);
  }

  async rest(): Promise<Buffer> {
    while (await this.#read());
    return this.take(this.#length);
  }

  async #read(): Promise<boolean> {
    const next = await this.#chunks.next();
    if (next.done === true) return false;
    this.#pending.push(next.value);
    this.#length += next.value.length;
    return true;
  }
}

/** Inflates to at most `size` bytes. Without `node:util`'s promisify, whose import opens the output pipes. */
function inflate(bytes: Uint8Array, size: number): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  // zlib accepts no limit below 1.
  const options = { maxOutputLength: Math.max(size, 1), rejectGarbageAfterEnd: true };
  inflateRaw(bytes, options, (error, content) => {
    if (error === null) resolve(content);
    else reject(error);
  });
  return promise;
}

const centralHeaderSize = 46;
const localHeaderSize = 30;
const endRecordSize = 22;

/**
 * Reads a ZIP archive through its central directory. Every entry lies right behind the one before it, its local header
 * repeats its central one, and the end record ends the file. That leaves no room for a second reading of the same
 * bytes, for which ZIP is otherwise known, nor for ZIP64, encryption, data descriptors, comments or extra fields.
 *
 * @yields {ArchiveEntry} Each entry, in the order of the directory.
 */
function* readZip(archive: Buffer): Generator<ArchiveEntry, void, undefined> {
  const end = archive.length - endRecordSize;
  const unsupported = (what: string): Error => new Error("unsupported ZIP archive: " + what);
  if (end < 0 || archive.readUInt32LE(end) !== 0x06_05_4B_50) throw unsupported("no end record");
  const count = archive.readUInt16LE(end + 10);
  const directory = archive.readUInt32LE(end + 16);
  if (
    archive.readUInt32LE(end + 4) !== 0 || archive.readUInt16LE(end + 8) !== count
    || directory + archive.readUInt32LE(end + 12) !== end || archive.readUInt16LE(end + 20) !== 0
  ) {
    throw unsupported("its end record does not describe the file");
  }
  let position = directory;
  /** Where the next entry's local header must be. */
  let expected = 0;
  for (let index = 0; index < count; index++) {
    if (
      position + centralHeaderSize > end || archive.readUInt32LE(position) !== 0x02_01_4B_50
    ) {
      throw unsupported("its directory is damaged");
    }
    const central = archive.subarray(position, end);
    const [method, checksum, packed, size] = [
      central.readUInt16LE(10),
      central.readUInt32LE(16),
      central.readUInt32LE(20),
      central.readUInt32LE(24),
    ];
    const nameLength = central.readUInt16LE(28);
    const name = central.toString("latin1", centralHeaderSize, centralHeaderSize + nameLength);
    if (!printableAscii.test(name)) {
      throw new Error("a name is not printable ASCII: " + JSON.stringify(name));
    }
    position += centralHeaderSize + nameLength;
    const isDirectory = name.endsWith("/");
    // "Made by" system 0 with the plain attribute of a file or directory: no Unix modes. Then the flags, of which bit
    // 0 is encryption and bit 3 a data descriptor, and the lengths of the extra field and the comment.
    if (
      central.readUInt8(5) !== 0 || central.readUInt32LE(38) !== (isDirectory ? 0x10 : 0x20)
      || central.readUInt16LE(8) !== 0 || central.readUInt32LE(30) !== 0
      || central.readUInt16LE(34) !== 0
    ) {
      throw unsupported(`${name} has features that release archives do not use`);
    }
    const start = expected + localHeaderSize + nameLength;
    const local = archive.subarray(expected, start);
    if (
      central.readUInt32LE(42) !== expected || start + packed > directory
      || local.readUInt32LE(0) !== 0x04_03_4B_50
      // From the needed version to the length of the extra field, both headers have the same fields.
      || !local.subarray(4, localHeaderSize).equals(central.subarray(6, 32))
      || local.toString("latin1", localHeaderSize) !== name
    ) {
      throw unsupported(`the two headers of ${name} disagree`);
    }
    const data = archive.subarray(start, start + packed);
    expected = start + packed;
    if (isDirectory) {
      if (method !== 0 || size !== 0 || packed !== 0 || checksum !== 0) {
        throw unsupported(`the directory ${name} has data`);
      }
      yield { path: withoutSlash(name), kind: "directory" };
      continue;
    }
    if (method !== 0 && method !== 8) {
      throw unsupported(`${name} uses the compression method ${method}`);
    }
    yield {
      path: name,
      kind: "file",
      // Windows has no executable permission, and its archives record none.
      executable: false,
      content: async () => {
        // The limit stops data that inflates to more than its header says.
        const content = method === 0 ? data : await inflate(data, size);
        if (content.length !== size || crc32(content) !== checksum) {
          throw new Error(`the data of ${name} does not match its size and checksum`);
        }
        return content;
      },
    };
  }
  if (position !== end || expected !== directory) {
    throw unsupported("it has data that no entry describes");
  }
}

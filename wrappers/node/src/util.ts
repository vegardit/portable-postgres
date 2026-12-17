/*
 * SPDX-FileCopyrightText: © Vegard IT GmbH (https://vegardit.com)
 * SPDX-FileContributor: Sebastian Thomschke
 * SPDX-License-Identifier: Apache-2.0
 * SPDX-ArtifactOfProjectHomePage: https://github.com/vegardit/portable-postgres
 */

/** Small helpers that several modules share. */
import { setTimeout as delay } from "node:timers/promises";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The message of an error, prefixed with its system error code when the message does not name it. */
export function describeError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  return typeof code === "string" && !message.includes(code) ? `${code}: ${message}` : message;
}

/**
 * Settles as the work does, unless the signal was aborted in the meantime, whose reason then wins over the work's result
 * and over its failure. Leave the cleanup out of the work: an abort that comes only after a failure must not replace it.
 */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  return work.finally(() => signal?.throwIfAborted());
}

/** Waits, and rejects with the signal's reason when it is aborted. */
export async function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
  await delay(milliseconds, undefined, { signal }).catch(() => {});
  signal.throwIfAborted();
}

/**
 * How long a rename or a deletion is tried again while another program is in its way, such as a virus scanner, which
 * holds files on Windows for a moment.
 */
export const otherProgramPatience = 10_000;

/** What a deletion reports while another program holds something in its way, or while too many files are open. */
const transientDeletionCodes: ReadonlySet<string> = new Set([
  "EBUSY",
  "EMFILE",
  "ENFILE",
  "ENOTEMPTY",
  "EPERM",
]);

/**
 * Runs deletions one after the other, and repeats one while another program is in its way. They share the `patience`,
 * which runs from the first failure, so that several obstacles do not add up.
 *
 * For a directory with content, `rm`'s own option `maxRetries` is no substitute: it waits again at every level of the
 * tree, so that a single file that stays locked deep in a data directory took almost a minute.
 */
export async function deletePatiently(
  deletions: Iterable<() => Promise<void>>,
  patience = otherProgramPatience,
): Promise<void> {
  let giveUp: number | undefined;
  for (const deletion of deletions) {
    for (;;) {
      try {
        await deletion();
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        giveUp ??= performance.now() + patience;
        if (!transientDeletionCodes.has(code) || performance.now() > giveUp) throw error;
      }
      await delay(100);
    }
  }
}

/** Whether `value` contains a control character, which no name, password, path or setting may contain. */
export function hasControlCharacter(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

/**
 * Keeps the last `limit` characters of a growing text, such as a program's output. It trims only when the text has
 * grown to twice the limit, so that appending a line does not copy the whole tail.
 */
export class TextTail {
  readonly #limit: number;
  #text = "";

  constructor(limit: number) {
    this.#limit = limit;
  }

  append(text: string): void {
    this.#text += text;
    if (this.#text.length > 2 * this.#limit) this.#text = this.#text.slice(-this.#limit);
  }

  toString(): string {
    return this.#text.slice(-this.#limit);
  }
}

/** The most characters of one line that a splitter passes on; it drops the rest and marks the line ` [cut]`. */
export const maxLineLength = 16 * 1024;

/** Ends a line that a splitter cut. */
export const cutMarker = " [cut]";

/**
 * Splits a byte stream into lines. Decodes UTF-8 across chunk boundaries, drops the line ends, and gives an
 * unterminated last line when the stream ends. Each chunk is scanned once and an unfinished line is kept only up to
 * `maxLineLength`, so that a line of many megabytes, such as a failed statement that the server logs in full, costs
 * neither quadratic time nor its size in memory.
 */
export class LineSplitter {
  readonly #decoder = new TextDecoder();
  readonly #onLine: (line: string) => void;
  #partial = "";
  #cut = false;

  constructor(onLine: (line: string) => void) {
    this.#onLine = onLine;
  }

  write(chunk: Uint8Array): void {
    this.#take(this.#decoder.decode(chunk, { stream: true }));
  }

  end(): void {
    this.#take(this.#decoder.decode());
    if (this.#partial !== "" || this.#cut) this.#emit();
  }

  #take(text: string): void {
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      this.#append(text.slice(start, end));
      this.#emit();
      start = end + 1;
    }
    this.#append(text.slice(start));
  }

  #append(text: string): void {
    const room = maxLineLength - this.#partial.length;
    if (text.length > room) this.#cut = true;
    if (room > 0) this.#partial += text.slice(0, room);
  }

  #emit(): void {
    const line = this.#partial.endsWith("\r") ? this.#partial.slice(0, -1) : this.#partial;
    this.#onLine(this.#cut ? line + cutMarker : line);
    this.#partial = "";
    this.#cut = false;
  }
}

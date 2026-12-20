import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  decodeTextBuffer,
  type ReadTextFileOptions,
  type TextFileEncoding,
} from "./fs-utils.js";

/**
 * Read-only Electron `.asar` archive reader for engine virtual paths.
 *
 * Virtual path syntax: `<archive>.asar/<inner posix path>` (both `/` and `\`
 * separators are accepted on Windows). Nothing is extracted to disk and no
 * temporary files are created: packed entries are read in place with
 * positioned reads, and `unpacked` entries are read from the sibling
 * `<archive>.asar.unpacked/` directory.
 */

export const ASAR_MAX_HEADER_BYTES = 64 * 1024 * 1024;
export const ASAR_MAX_ENTRIES = 200_000;
export const ASAR_MAX_TREE_DEPTH = 64;
export const ASAR_DEFAULT_MAX_ENTRY_BYTES = 10 * 1024 * 1024;

const HEADER_CACHE_LIMIT = 32;
const IS_WINDOWS = process.platform === "win32";
const ASAR_MARKER_RE = IS_WINDOWS ? /\.asar(?=$|[\\/])/i : /\.asar(?=$|\/)/;

export interface AsarVirtualPath {
  /** Path to the `.asar` archive file on disk (original separators/casing). */
  archivePath: string;
  /** POSIX-normalized path inside the archive ("" for the archive root). */
  innerPath: string;
  raw: string;
}

export interface AsarEntry {
  /** POSIX-normalized path inside the archive (no leading slash). */
  path: string;
  size: number;
  /** Offset relative to the start of the archive data section. */
  offset: number;
  unpacked: boolean;
}

export interface AsarHeader {
  archivePath: string;
  mtimeMs: number;
  size: number;
  headerSize: number;
  /** Byte offset where entry data begins (8 + headerSize). */
  dataOffset: number;
  files: AsarEntry[];
  fileMap: Map<string, AsarEntry>;
  directories: Set<string>;
  links: Map<string, string>;
  /** True when the archive has more entries than ASAR_MAX_ENTRIES. */
  truncated: boolean;
}

export interface AsarReadTextResult {
  content: string;
  size: number;
  encoding: TextFileEncoding;
}

export interface AsarArchiveHandle {
  readonly archivePath: string;
  readonly header: AsarHeader;
  entry(innerPath: string): AsarEntry | undefined;
  isDirectory(innerPath: string): boolean;
  isLink(innerPath: string): boolean;
  hasPath(innerPath: string): boolean;
  listFiles(prefix?: string): AsarEntry[];
  readEntry(entryOrPath: AsarEntry | string, maxBytes?: number): Promise<Buffer>;
  readText(
    entryOrPath: AsarEntry | string,
    maxBytes?: number,
    options?: ReadTextFileOptions,
  ): Promise<AsarReadTextResult>;
  close(): Promise<void>;
}

const headerCache = new Map<string, AsarHeader>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeInnerPath(innerPath: string): string {
  let value = innerPath.trim();
  while (value.startsWith("/")) value = value.slice(1);
  return value;
}

/**
 * Parses an `<archive>.asar/<inner path>` virtual path.
 *
 * Returns null when `inputPath` does not contain an `.asar` path segment.
 * Throws when the inner path contains `.`-escaping `..` segments or NUL bytes.
 */
export function parseAsarVirtualPath(inputPath: string): AsarVirtualPath | null {
  if (typeof inputPath !== "string" || inputPath.length === 0) return null;
  if (inputPath.includes("\0")) {
    throw new Error("Invalid asar virtual path: NUL byte is not allowed");
  }
  const match = ASAR_MARKER_RE.exec(inputPath);
  if (!match) return null;
  const markerEnd = match.index + ".asar".length;
  const archivePath = inputPath.slice(0, markerEnd);
  const remainder = inputPath.slice(markerEnd);
  if (remainder === "") {
    return { archivePath, innerPath: "", raw: inputPath };
  }
  const sepPattern = IS_WINDOWS ? /^[\\/]+/ : /^\/+/;
  if (!sepPattern.test(remainder)) return null;
  const body = remainder.replace(sepPattern, "");
  if (body === "") {
    return { archivePath, innerPath: "", raw: inputPath };
  }
  const rawSegments = body.split(IS_WINDOWS ? /[\\/]+/ : /\/+/);
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      throw new Error(
        `Invalid asar virtual path (path traversal outside the archive is not allowed): ${inputPath}`,
      );
    }
    segments.push(segment);
  }
  return { archivePath, innerPath: segments.join("/"), raw: inputPath };
}

/** Builds the on-disk/virtual path for an entry inside an archive. */
export function buildAsarVirtualPath(archivePath: string, innerPath: string): string {
  if (!innerPath) return archivePath;
  return path.join(archivePath, ...innerPath.split("/"));
}

function unpackedPathForEntry(archivePath: string, innerPath: string): string {
  const unpackedRoot = `${archivePath}.unpacked`;
  if (!innerPath) return unpackedRoot;
  return path.join(unpackedRoot, ...innerPath.split("/"));
}

async function readExact(
  fh: FileHandle,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
  archivePath: string,
  what: string,
): Promise<void> {
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(
      buffer,
      offset + done,
      length - done,
      position + done,
    );
    if (bytesRead <= 0) {
      throw new Error(`Invalid asar archive (truncated ${what}): ${archivePath}`);
    }
    done += bytesRead;
  }
}

function invalidArchive(archivePath: string, detail: string): Error {
  return new Error(`Invalid asar archive (${detail}): ${archivePath}`);
}

async function readAsarHeaderFromDisk(
  archivePath: string,
  stat: { mtimeMs: number; size: number },
): Promise<AsarHeader> {
  const fh = await fs.open(archivePath, "r");
  try {
    const sizeBuf = Buffer.alloc(8);
    await readExact(fh, sizeBuf, 0, 8, 0, archivePath, "header size");
    const sizePicklePayloadSize = sizeBuf.readUInt32LE(0);
    const headerSize = sizeBuf.readUInt32LE(4);
    if (
      sizePicklePayloadSize !== 4 ||
      headerSize < 8 ||
      headerSize > ASAR_MAX_HEADER_BYTES ||
      8 + headerSize > stat.size
    ) {
      throw invalidArchive(archivePath, `bad header size ${headerSize}`);
    }
    const headerBuf = Buffer.alloc(headerSize);
    await readExact(fh, headerBuf, 0, headerSize, 8, archivePath, "header");
    const payloadSize = headerBuf.readUInt32LE(0);
    const stringLen = headerBuf.readUInt32LE(4);
    if (payloadSize < 4 || stringLen > headerSize - 8) {
      throw invalidArchive(archivePath, "header length fields are out of range");
    }
    const jsonText = headerBuf.subarray(8, 8 + stringLen).toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      throw invalidArchive(archivePath, `header JSON parse failed: ${errorMessage(err)}`);
    }
    if (!isRecord(parsed) || !isRecord(parsed.files)) {
      throw invalidArchive(archivePath, "missing root files map");
    }

    const files: AsarEntry[] = [];
    const fileMap = new Map<string, AsarEntry>();
    const directories = new Set<string>();
    const links = new Map<string, string>();
    let truncated = false;
    let nodeCount = 0;

    const stack: Array<{ files: Record<string, unknown>; prefix: string; depth: number }> = [
      { files: parsed.files, prefix: "", depth: 0 },
    ];
    while (stack.length > 0 && !truncated) {
      const frame = stack.pop()!;
      if (frame.depth > ASAR_MAX_TREE_DEPTH) {
        throw invalidArchive(
          archivePath,
          `directory nesting exceeds ${ASAR_MAX_TREE_DEPTH} levels`,
        );
      }
      for (const name of Object.keys(frame.files)) {
        if (nodeCount >= ASAR_MAX_ENTRIES) {
          truncated = true;
          break;
        }
        if (
          !name ||
          name === "." ||
          name === ".." ||
          name.includes("/") ||
          name.includes("\\")
        ) {
          throw invalidArchive(archivePath, `invalid entry name ${JSON.stringify(name)}`);
        }
        const child = frame.files[name];
        if (!isRecord(child)) {
          throw invalidArchive(archivePath, `entry ${JSON.stringify(name)} is not an object`);
        }
        const entryPath = frame.prefix ? `${frame.prefix}/${name}` : name;
        if (isRecord(child.files)) {
          nodeCount++;
          directories.add(entryPath);
          if (frame.depth + 1 > ASAR_MAX_TREE_DEPTH) {
            throw invalidArchive(
              archivePath,
              `directory nesting exceeds ${ASAR_MAX_TREE_DEPTH} levels`,
            );
          }
          stack.push({ files: child.files, prefix: entryPath, depth: frame.depth + 1 });
          continue;
        }
        if (typeof child.link === "string") {
          nodeCount++;
          links.set(entryPath, child.link);
          continue;
        }
        nodeCount++;
        const sizeRaw = child.size === undefined ? Number.NaN : Number(child.size);
        const offsetRaw = child.offset === undefined ? 0 : Number(child.offset);
        if (
          !Number.isSafeInteger(sizeRaw) ||
          sizeRaw < 0 ||
          !Number.isSafeInteger(offsetRaw) ||
          offsetRaw < 0
        ) {
          throw invalidArchive(archivePath, `invalid file entry ${JSON.stringify(entryPath)}`);
        }
        const entry: AsarEntry = {
          path: entryPath,
          size: sizeRaw,
          offset: offsetRaw,
          unpacked: child.unpacked === true,
        };
        files.push(entry);
        fileMap.set(entryPath, entry);
      }
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return {
      archivePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      headerSize,
      dataOffset: 8 + headerSize,
      files,
      fileMap,
      directories,
      links,
      truncated,
    };
  } finally {
    await fh.close();
  }
}

function headerCacheKey(archivePath: string): string {
  const resolved = path.resolve(archivePath);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

/**
 * Loads and caches the parsed asar header (keyed by resolved archive path and
 * validated against mtime + size on every call).
 */
export async function loadAsarHeader(archivePath: string): Promise<AsarHeader> {
  const resolved = path.resolve(archivePath);
  let stat: { mtimeMs: number; size: number; isFile(): boolean };
  try {
    stat = await fs.stat(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`asar archive not found: ${archivePath}`);
    }
    throw new Error(`Cannot access asar archive ${archivePath}: ${errorMessage(err)}`);
  }
  if (!stat.isFile()) {
    throw new Error(`asar archive is not a regular file: ${archivePath}`);
  }
  const key = headerCacheKey(resolved);
  const cached = headerCache.get(key);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }
  const header = await readAsarHeaderFromDisk(resolved, stat);
  headerCache.delete(key);
  headerCache.set(key, header);
  while (headerCache.size > HEADER_CACHE_LIMIT) {
    const oldest = headerCache.keys().next().value;
    if (oldest === undefined) break;
    headerCache.delete(oldest);
  }
  return header;
}

export function clearAsarHeaderCache(): void {
  headerCache.clear();
}

/**
 * True only when the syntax-resolved archive path is an existing directory
 * (a real directory whose name ends in `.asar`), so tools can keep normal
 * filesystem behavior for it. Missing paths return false so the caller
 * reports the clearer "asar archive not found" error.
 */
export async function isAsarArchiveDirectory(archivePath: string): Promise<boolean> {
  try {
    return (await fs.stat(archivePath)).isDirectory();
  } catch {
    return false;
  }
}

export async function openAsarArchive(archivePath: string): Promise<AsarArchiveHandle> {
  const header = await loadAsarHeader(archivePath);
  const canonicalArchive = header.archivePath;
  let fh: FileHandle | null = null;
  let closed = false;

  const lookup = (innerPath: string): AsarEntry | undefined =>
    header.fileMap.get(normalizeInnerPath(innerPath));

  const isDirectory = (innerPath: string): boolean => {
    const normalized = normalizeInnerPath(innerPath);
    return normalized === "" || header.directories.has(normalized);
  };

  const readEntry = async (
    entryOrPath: AsarEntry | string,
    maxBytes: number = ASAR_DEFAULT_MAX_ENTRY_BYTES,
  ): Promise<Buffer> => {
    const inner = typeof entryOrPath === "string" ? normalizeInnerPath(entryOrPath) : entryOrPath.path;
    const entry = typeof entryOrPath === "string" ? header.fileMap.get(inner) : entryOrPath;
    const virtualPath = buildAsarVirtualPath(canonicalArchive, inner);
    if (!entry) {
      if (isDirectory(inner)) {
        throw new Error(`asar path is a directory, not a file: ${virtualPath}`);
      }
      if (header.links.has(inner)) {
        throw new Error(`asar entry is a symbolic link (unsupported): ${virtualPath}`);
      }
      throw new Error(
        `asar entry not found: '${inner}' in archive ${canonicalArchive}`,
      );
    }
    const limit =
      Number.isFinite(maxBytes) && maxBytes > 0
        ? Math.trunc(maxBytes)
        : ASAR_DEFAULT_MAX_ENTRY_BYTES;
    if (entry.size > limit) {
      throw new Error(
        `asar entry exceeds maximum size (${entry.size} bytes > ${limit} bytes): ${virtualPath}`,
      );
    }
    if (entry.unpacked) {
      const unpackedPath = unpackedPathForEntry(canonicalArchive, entry.path);
      let unpackedStat: { isFile(): boolean; size: number };
      try {
        unpackedStat = await fs.stat(unpackedPath);
      } catch {
        throw new Error(
          `Unpacked asar entry not found: ${virtualPath} (expected at ${unpackedPath})`,
        );
      }
      if (!unpackedStat.isFile()) {
        throw new Error(`Unpacked asar entry is not a regular file: ${unpackedPath}`);
      }
      if (unpackedStat.size > limit) {
        throw new Error(
          `asar entry exceeds maximum size (${unpackedStat.size} bytes > ${limit} bytes): ${virtualPath}`,
        );
      }
      return await fs.readFile(unpackedPath);
    }
    if (closed) {
      throw new Error(`asar archive handle is closed: ${canonicalArchive}`);
    }
    if (entry.offset + entry.size > header.size - header.dataOffset) {
      throw invalidArchive(
        canonicalArchive,
        `entry '${entry.path}' extends beyond archive data`,
      );
    }
    if (entry.size === 0) return Buffer.alloc(0);
    const openFh = async (): Promise<FileHandle> => {
      if (!fh) fh = await fs.open(canonicalArchive, "r");
      return fh;
    };
    const activeFh = await openFh();
    const buf = Buffer.allocUnsafe(entry.size);
    await readExact(
      activeFh,
      buf,
      0,
      entry.size,
      header.dataOffset + entry.offset,
      canonicalArchive,
      `entry '${entry.path}'`,
    );
    return buf;
  };

  const readText = async (
    entryOrPath: AsarEntry | string,
    maxBytes: number = ASAR_DEFAULT_MAX_ENTRY_BYTES,
    options: ReadTextFileOptions = {},
  ): Promise<AsarReadTextResult> => {
    const buf = await readEntry(entryOrPath, maxBytes);
    const inner = typeof entryOrPath === "string" ? normalizeInnerPath(entryOrPath) : entryOrPath.path;
    const decoded = decodeTextBuffer(buf, {
      filePath: buildAsarVirtualPath(canonicalArchive, inner),
      decodeUtf16: options.decodeUtf16,
      allowLegacyEncoding: options.allowLegacyEncoding,
    });
    return { content: decoded.content, size: buf.length, encoding: decoded.encoding };
  };

  return {
    archivePath: canonicalArchive,
    header,
    entry: lookup,
    isDirectory,
    isLink: (innerPath: string) => header.links.has(normalizeInnerPath(innerPath)),
    hasPath: (innerPath: string) => {
      const normalized = normalizeInnerPath(innerPath);
      return (
        normalized === "" ||
        header.fileMap.has(normalized) ||
        header.directories.has(normalized) ||
        header.links.has(normalized)
      );
    },
    listFiles: (prefix?: string) => {
      if (!prefix) return header.files;
      const normalized = normalizeInnerPath(prefix);
      if (!normalized) return header.files;
      const prefixSlash = `${normalized}/`;
      return header.files.filter((entry) => entry.path.startsWith(prefixSlash));
    },
    readEntry,
    readText,
    close: async () => {
      if (closed) return;
      closed = true;
      if (fh) {
        const toClose = fh;
        fh = null;
        await toClose.close();
      }
    },
  };
}

/**
 * Convenience helper for tools that already know the path is a virtual entry:
 * opens the archive, reads/decodes the entry, and closes the handle.
 */
export async function readAsarVirtualTextFile(
  virtualPath: string,
  maxBytes: number = ASAR_DEFAULT_MAX_ENTRY_BYTES,
  options: ReadTextFileOptions = {},
): Promise<AsarReadTextResult> {
  const parsed = parseAsarVirtualPath(virtualPath);
  if (!parsed) {
    throw new Error(`Not an asar virtual path: ${virtualPath}`);
  }
  if (!parsed.innerPath) {
    throw new Error(`asar path is an archive root, not a file entry: ${virtualPath}`);
  }
  const handle = await openAsarArchive(parsed.archivePath);
  try {
    return await handle.readText(parsed.innerPath, maxBytes, options);
  } finally {
    await handle.close();
  }
}

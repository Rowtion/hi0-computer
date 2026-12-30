import type { FileHandle } from 'node:fs/promises';

const READ_FILE_CHUNK_BYTES = 64 * 1024;
const MAX_RAW_TEXT_SCAN_BYTES = 16 * 1024 * 1024;
const FOOTER_RESERVE_BYTES = 192;

export interface StreamTextSliceOptions {
  handle: FileHandle;
  headerBuf: Buffer;
  totalFileBytes: number;
  virtualPath: string;
  startLine: number;
  lineCount: number;
  maxReadFileBytes: number;
  isProbablyBinary: (buf: Buffer) => boolean;
  trimUtf8HeadBuffer: (buf: Buffer, maxBytes: number) => string;
}

export type StreamTextSliceResult =
  | { kind: 'empty' }
  | { kind: 'binary' }
  | { kind: 'past_eof'; startLine: number; totalLines: number }
  | { kind: 'ok'; text: string };

async function readChunkFromHandle(
  handle: FileHandle,
  targetBuf: Buffer,
  bufOffset: number,
  length: number,
  fileOffset: number,
): Promise<number> {
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(
      targetBuf,
      bufOffset + filled,
      length - filled,
      fileOffset + filled,
    );
    if (bytesRead <= 0) break;
    filled += bytesRead;
  }
  return filled;
}

function stripTrailingCarriageReturn(parts: Buffer[], totalBytes: number): number {
  if (parts.length === 0) return totalBytes;
  const lastIdx = parts.length - 1;
  const lastPart = parts[lastIdx]!;
  if (lastPart.length > 0 && lastPart[lastPart.length - 1] === 0x0d) {
    if (lastPart.length === 1) {
      parts.pop();
    } else {
      parts[lastIdx] = lastPart.subarray(0, lastPart.length - 1);
    }
    return totalBytes - 1;
  }
  return totalBytes;
}

function assembleLineBuffer(parts: Buffer[], totalBytes: number): Buffer {
  if (parts.length === 0 || totalBytes <= 0) return Buffer.alloc(0);
  if (parts.length === 1) return parts[0]!;
  return Buffer.concat(parts, totalBytes);
}

/**
 * Stream a 1-based line slice from an open regular file handle in 64 KiB chunks.
 * Stops reading as soon as the requested line window or 128 KiB output budget is filled.
 */
export async function streamTextSliceFromHandle(
  options: StreamTextSliceOptions,
): Promise<StreamTextSliceResult> {
  const {
    handle,
    headerBuf,
    totalFileBytes,
    virtualPath,
    startLine: requestedStartLine,
    lineCount,
    maxReadFileBytes,
    isProbablyBinary,
    trimUtf8HeadBuffer,
  } = options;

  if (totalFileBytes === 0) {
    return { kind: 'empty' };
  }

  const targetScanBytes = Math.min(totalFileBytes, MAX_RAW_TEXT_SCAN_BYTES);
  const contentBudget = maxReadFileBytes - FOOTER_RESERVE_BYTES;
  const maxRequestedEndLine = requestedStartLine + lineCount - 1;

  // Build the first chunk (up to 64 KiB) reusing headerBuf bytes already read for image detection.
  const firstChunkCap = Math.min(targetScanBytes, READ_FILE_CHUNK_BYTES);
  let chunkBuf: Buffer;
  let chunkLen: number;
  let fileOffset: number;

  if (headerBuf.length >= firstChunkCap) {
    chunkBuf = headerBuf;
    chunkLen = firstChunkCap;
    fileOffset = firstChunkCap;
  } else {
    chunkBuf = Buffer.allocUnsafe(firstChunkCap);
    if (headerBuf.length > 0) {
      headerBuf.copy(chunkBuf, 0);
    }
    const extraRead = await readChunkFromHandle(
      handle,
      chunkBuf,
      headerBuf.length,
      firstChunkCap - headerBuf.length,
      headerBuf.length,
    );
    chunkLen = headerBuf.length + extraRead;
    fileOffset = chunkLen;
  }

  // Binary check inspects at most the first 8,192 bytes, which are fully contained in chunk 1.
  if (isProbablyBinary(chunkBuf.subarray(0, chunkLen))) {
    return { kind: 'binary' };
  }

  const collectedLines: string[] = [];
  let collectedMinBytes = 0;
  let currentLineNo = 1;
  let currentLineParts: Buffer[] = [];
  let currentLineBytes = 0;

  let hitByteCapInStream = false;
  let stoppedEarly = false;
  let hasUnreadBytes = false;
  let reachedEof = false;
  let knownTotalLines = 0;

  let reusableBuf: Buffer | null = null;

  const appendCurrentLineSlice = (slice: Buffer): void => {
    if (slice.length === 0) return;
    const remainingCap = maxReadFileBytes - currentLineBytes;
    if (remainingCap <= 0) return;
    const toCopy = slice.length > remainingCap ? slice.subarray(0, remainingCap) : slice;
    currentLineParts.push(Buffer.from(toCopy));
    currentLineBytes += toCopy.length;
  };

  while (true) {
    let pos = 0;

    while (pos < chunkLen) {
      const nlIdx = chunkBuf.indexOf(0x0a, pos);

      if (currentLineNo < requestedStartLine) {
        // Fast skip: no decoding or buffer copies for lines before start_line.
        if (nlIdx === -1 || nlIdx >= chunkLen) {
          pos = chunkLen;
          break;
        }
        currentLineNo += 1;
        pos = nlIdx + 1;
        continue;
      }

      if (nlIdx !== -1 && nlIdx < chunkLen) {
        // Line terminates at nlIdx within this chunk.
        let lineSegEnd = nlIdx;
        if (lineSegEnd > pos) {
          if (chunkBuf[lineSegEnd - 1] === 0x0d) {
            lineSegEnd -= 1;
          }
          if (lineSegEnd > pos) {
            appendCurrentLineSlice(chunkBuf.subarray(pos, lineSegEnd));
          }
        } else if (currentLineBytes < maxReadFileBytes) {
          // '\n' is at pos (e.g. offset 0 of a new chunk): strip trailing '\r' from previous chunk.
          currentLineBytes = stripTrailingCarriageReturn(currentLineParts, currentLineBytes);
        }

        const minPrefixAndNewline = String(currentLineNo).length + 3;
        if (
          collectedLines.length > 0 &&
          collectedMinBytes + minPrefixAndNewline + currentLineBytes > contentBudget
        ) {
          hitByteCapInStream = true;
          stoppedEarly = true;
          pos = nlIdx + 1;
          hasUnreadBytes = pos < chunkLen || fileOffset < totalFileBytes;
          knownTotalLines = hasUnreadBytes
            ? requestedStartLine + collectedLines.length - 1
            : currentLineNo + 1;
          break;
        }

        const lineBuf = assembleLineBuffer(currentLineParts, currentLineBytes);
        collectedLines.push(lineBuf.toString('utf8'));
        collectedMinBytes += minPrefixAndNewline + lineBuf.length;
        currentLineParts = [];
        currentLineBytes = 0;

        pos = nlIdx + 1;
        currentLineNo += 1;

        if (collectedLines.length >= lineCount) {
          stoppedEarly = true;
          hasUnreadBytes = pos < chunkLen || fileOffset < totalFileBytes;
          // If '\n' was the final byte of the file, one trailing empty line exists at currentLineNo.
          knownTotalLines = hasUnreadBytes
            ? requestedStartLine + collectedLines.length - 1
            : currentLineNo;
          break;
        }
        continue;
      }

      // No newline in the remainder of this chunk: append segment to the active line.
      appendCurrentLineSlice(chunkBuf.subarray(pos, chunkLen));
      pos = chunkLen;

      // Early-exit on an ultra-long line once we already exceed the 128 KiB budget.
      if (collectedLines.length === 0 && currentLineBytes >= maxReadFileBytes) {
        const lineBuf = assembleLineBuffer(currentLineParts, currentLineBytes);
        collectedLines.push(trimUtf8HeadBuffer(lineBuf, lineBuf.length));
        currentLineParts = [];
        currentLineBytes = 0;
        hitByteCapInStream = true;
        stoppedEarly = true;
        hasUnreadBytes = fileOffset < totalFileBytes;
        knownTotalLines = currentLineNo;
        break;
      }

      if (collectedLines.length > 0) {
        const minPrefixAndNewline = String(currentLineNo).length + 3;
        // Subtract 1 from currentLineBytes to allow for a potential trailing '\r' before '\n'.
        const minPossibleLineBytes = Math.max(0, currentLineBytes - 1);
        if (collectedMinBytes + minPrefixAndNewline + minPossibleLineBytes > contentBudget) {
          hitByteCapInStream = true;
          stoppedEarly = true;
          hasUnreadBytes = fileOffset < totalFileBytes;
          knownTotalLines = hasUnreadBytes
            ? requestedStartLine + collectedLines.length - 1
            : currentLineNo;
          break;
        }
      }
    }

    if (stoppedEarly) break;

    if (fileOffset >= targetScanBytes) {
      reachedEof = fileOffset >= totalFileBytes;
      hasUnreadBytes = fileOffset < totalFileBytes;
      break;
    }

    const nextReadLen = Math.min(READ_FILE_CHUNK_BYTES, targetScanBytes - fileOffset);
    if (!reusableBuf || reusableBuf.length < nextReadLen) {
      reusableBuf = Buffer.allocUnsafe(READ_FILE_CHUNK_BYTES);
    }
    const bytesRead = await readChunkFromHandle(handle, reusableBuf, 0, nextReadLen, fileOffset);
    if (bytesRead <= 0) {
      reachedEof = true;
      hasUnreadBytes = false;
      break;
    }
    chunkBuf = reusableBuf;
    chunkLen = bytesRead;
    fileOffset += bytesRead;
  }

  if (!stoppedEarly) {
    // Finalize the last line at EOF or at the 16 MiB scan cap (matching text.split(/\r?\n/)).
    if (currentLineNo >= requestedStartLine && currentLineNo <= maxRequestedEndLine) {
      const minPrefixAndNewline = String(currentLineNo).length + 3;
      if (
        collectedLines.length > 0 &&
        collectedMinBytes + minPrefixAndNewline + currentLineBytes > contentBudget
      ) {
        hitByteCapInStream = true;
      } else {
        const lineBuf = assembleLineBuffer(currentLineParts, currentLineBytes);
        const decoded =
          !reachedEof && hasUnreadBytes
            ? trimUtf8HeadBuffer(lineBuf, lineBuf.length)
            : lineBuf.toString('utf8');
        collectedLines.push(decoded);
      }
    }
    knownTotalLines = currentLineNo;
  }

  if (requestedStartLine > knownTotalLines) {
    const clampedStart = Math.min(requestedStartLine, Math.max(1, knownTotalLines + 1));
    return { kind: 'past_eof', startLine: clampedStart, totalLines: knownTotalLines };
  }

  const maxEndLine = requestedStartLine + collectedLines.length - 1;
  const padWidth = String(maxEndLine).length;
  const outputLines: string[] = [];
  let usedBytes = 0;
  let lastIncludedLine = requestedStartLine - 1;
  let hitByteCap = false;

  for (let i = 0; i < collectedLines.length; i += 1) {
    const lineNo = requestedStartLine + i;
    const rawLine = collectedLines[i] ?? '';
    const prefix = `${String(lineNo).padStart(padWidth, ' ')}| `;
    const formatted = `${prefix}${rawLine}`;
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;

    if (usedBytes + lineBytes > contentBudget) {
      if (outputLines.length === 0) {
        // Single ultra-long line (e.g. minified bundle): clip cleanly within byte budget.
        const remain = Math.max(64, contentBudget - Buffer.byteLength(prefix, 'utf8') - 32);
        const clipped = trimUtf8HeadBuffer(Buffer.from(rawLine, 'utf8'), remain);
        outputLines.push(`${prefix}${clipped} ... [line truncated at 128 KiB cap]`);
        lastIncludedLine = lineNo;
      }
      hitByteCap = true;
      break;
    }

    outputLines.push(formatted);
    usedBytes += lineBytes;
    lastIncludedLine = lineNo;
  }

  if (hitByteCapInStream) {
    hitByteCap = true;
  }

  const moreLinesRemain = lastIncludedLine < knownTotalLines || hasUnreadBytes;
  const footerParts = [
    `[${virtualPath}: lines ${requestedStartLine}-${lastIncludedLine} of ${knownTotalLines}${hasUnreadBytes ? '+' : ''}]`,
  ];
  if (hitByteCap) {
    footerParts.push(
      `[Output capped at 128 KiB; pass start_line=${lastIncludedLine + 1} to continue]`,
    );
  } else if (moreLinesRemain) {
    footerParts.push(`[Pass start_line=${lastIncludedLine + 1} to read further]`);
  }

  return { kind: 'ok', text: `${outputLines.join('\n')}\n${footerParts.join(' ')}` };
}

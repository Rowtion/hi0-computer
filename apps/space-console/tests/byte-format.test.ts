import assert from 'node:assert/strict';
import test from 'node:test';
import { formatBytes, formatTransferSpeed, type FormatBytesOptions } from '../src/lib/byte-format';
import { formatUploadLimit } from '../src/lib/space-upload';
import { formatUpdateSpeed } from '../src/lib/use-in-app-updater';
import { formatByteSize } from '../src/native-apps/activity-helpers';

test('formatBytes defaults match storage size formatting across boundaries', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-0), '0 B');
  assert.equal(formatBytes(-1), '0 B');
  assert.equal(formatBytes(-4096), '0 B');
  assert.equal(formatBytes(Number.NaN), '0 B');
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), '0 B');
  assert.equal(formatBytes(Number.NEGATIVE_INFINITY), '0 B');

  assert.equal(formatBytes(1), '1 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1023), '1023 B');

  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(10 * 1024), '10.0 KB');
  assert.equal(formatBytes(1024 * 1024 - 1), '1024.0 KB');

  assert.equal(formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatBytes(2.5 * 1024 * 1024), '2.5 MB');
  assert.equal(formatBytes(1024 * 1024 * 1024 - 1), '1024.0 MB');

  assert.equal(formatBytes(1024 ** 3), '1.00 GB');
  assert.equal(formatBytes(1.5 * 1024 ** 3), '1.50 GB');
  assert.equal(formatBytes(12.345 * 1024 ** 3), '12.35 GB');
});

test('formatBytes supports custom options', () => {
  const opts: FormatBytesOptions = {
    invalidFallback: 'n/a',
    treatZeroAsInvalid: false,
    byteUnit: 'bytes',
    maxUnit: 'GB',
    elideWholeDecimals: true,
    kbDecimals: 2,
    mbDecimals: 2,
    gbDecimals: 1,
  };
  assert.equal(formatBytes(-1, opts), 'n/a');
  assert.equal(formatBytes(0, opts), '0 bytes');
  assert.equal(formatBytes(2048, opts), '2 KB');
  assert.equal(formatBytes(1536, opts), '1.50 KB');
  assert.equal(formatBytes(2 * 1024 ** 3, opts), '2 GB');
  assert.equal(formatBytes(1.5 * 1024 ** 3, opts), '1.5 GB');
});

test('formatByteSize delegates to formatBytes with activity deliverable semantics', () => {
  assert.equal(formatByteSize(-1), '—');
  assert.equal(formatByteSize(Number.NaN), '—');
  assert.equal(formatByteSize(Number.POSITIVE_INFINITY), '—');
  assert.equal(formatByteSize(Number.NEGATIVE_INFINITY), '—');

  assert.equal(formatByteSize(0), '0 B');
  assert.equal(formatByteSize(-0), '0 B');
  assert.equal(formatByteSize(1), '1 B');
  assert.equal(formatByteSize(1023), '1023 B');

  assert.equal(formatByteSize(1024), '1.0 KB');
  assert.equal(formatByteSize(9.5 * 1024), '9.5 KB');
  assert.equal(formatByteSize(10 * 1024 - 1), '10.0 KB');
  assert.equal(formatByteSize(10 * 1024), '10 KB');
  assert.equal(formatByteSize(10.6 * 1024), '11 KB');
  assert.equal(formatByteSize(1024 * 1024 - 1), '1024 KB');

  assert.equal(formatByteSize(1024 * 1024), '1.0 MB');
  assert.equal(formatByteSize(5.25 * 1024 * 1024), '5.3 MB');
  assert.equal(formatByteSize(2 * 1024 ** 3), '2048.0 MB');
});

test('formatUploadLimit delegates to formatBytes with upload limit semantics', () => {
  assert.equal(formatUploadLimit(0), '0 bytes');
  assert.equal(formatUploadLimit(512), '512 bytes');
  assert.equal(formatUploadLimit(1023), '1023 bytes');
  assert.equal(formatUploadLimit(-5), '-5 bytes');
  assert.equal(formatUploadLimit(Number.NaN), 'NaN bytes');
  assert.equal(formatUploadLimit(Number.NEGATIVE_INFINITY), '-Infinity bytes');
  assert.equal(formatUploadLimit(Number.POSITIVE_INFINITY), 'Infinity MB');

  assert.equal(formatUploadLimit(1024), '1 KB');
  assert.equal(formatUploadLimit(1536), '1.5 KB');
  assert.equal(formatUploadLimit(2048), '2 KB');

  assert.equal(formatUploadLimit(1024 * 1024), '1 MB');
  assert.equal(formatUploadLimit(1.5 * 1024 * 1024), '1.5 MB');
  assert.equal(formatUploadLimit(50 * 1024 * 1024), '50 MB');
  assert.equal(formatUploadLimit(2 * 1024 ** 3), '2048 MB');
});

test('formatTransferSpeed and formatUpdateSpeed format throughput boundaries identically', () => {
  const cases: ReadonlyArray<[number, string]> = [
    [0, ''],
    [-0, ''],
    [-1024, ''],
    [Number.NaN, ''],
    [Number.POSITIVE_INFINITY, ''],
    [Number.NEGATIVE_INFINITY, ''],
    [1, '0 KB/s'],
    [511, '0 KB/s'],
    [512, '1 KB/s'],
    [1024, '1 KB/s'],
    [500 * 1024, '500 KB/s'],
    [1024 * 1024 - 1, '1024 KB/s'],
    [1024 * 1024, '1.0 MB/s'],
    [1.5 * 1024 * 1024, '1.5 MB/s'],
    [25.75 * 1024 * 1024, '25.8 MB/s'],
  ];

  for (const [bps, expected] of cases) {
    assert.equal(formatTransferSpeed(bps), expected);
    assert.equal(formatUpdateSpeed(bps), expected);
  }
});

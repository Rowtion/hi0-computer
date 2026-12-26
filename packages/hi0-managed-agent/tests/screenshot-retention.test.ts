import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  resolveScreenshotRetentionPolicy,
  selectRetainedToolScreenshotGroups,
  type ScreenshotRetentionMode,
  type ToolScreenshotGroup,
} from '../src/screenshot-retention.js';

const MIB = 1024 * 1024;

describe('screenshot-retention forward greedy epoch packing', () => {
  it('resolves defaults to epoch mode with 5 screenshots and 6 MiB base64 budget', () => {
    const resolved = resolveScreenshotRetentionPolicy();
    assert.equal(resolved.retentionMode, 'epoch');
    assert.equal(resolved.maxInlineToolScreenshots, 5);
    assert.equal(resolved.maxInlineToolScreenshotBase64Bytes, 6 * MIB);

    const sliding = resolveScreenshotRetentionPolicy({
      maxInlineToolScreenshots: 0,
      maxInlineToolScreenshotBase64Bytes: -50,
      retentionMode: 'sliding',
    });
    assert.equal(sliding.retentionMode, 'sliding');
    assert.equal(sliding.maxInlineToolScreenshots, 1);
    assert.equal(sliding.maxInlineToolScreenshotBase64Bytes, 6 * MIB);
  });

  it('returns an empty set for empty inputs', () => {
    const modes: ScreenshotRetentionMode[] = ['epoch', 'sliding'];
    for (const retentionMode of modes) {
      assert.deepEqual(
        [...selectRetainedToolScreenshotGroups([], { retentionMode })],
        [],
      );
    }
  });

  it('packs screenshots forward greedily by count and compacts prior epochs at boundaries', () => {
    const groups: ToolScreenshotGroup[] = Array.from({ length: 10 }, (_, idx) => ({
      id: idx + 1,
      base64Bytes: 100,
    }));

    // With maxInlineToolScreenshots = 5:
    // steps 1..5 -> epoch 1, steps 6..10 -> epoch 2
    assert.deepEqual([...selectRetainedToolScreenshotGroups(groups.slice(0, 1))], [1]);
    assert.deepEqual([...selectRetainedToolScreenshotGroups(groups.slice(0, 5))], [1, 2, 3, 4, 5]);
    assert.deepEqual([...selectRetainedToolScreenshotGroups(groups.slice(0, 6))], [6]);
    assert.deepEqual([...selectRetainedToolScreenshotGroups(groups.slice(0, 7))], [6, 7]);
    assert.deepEqual(
      [...selectRetainedToolScreenshotGroups(groups)],
      [6, 7, 8, 9, 10],
    );
  });

  it('packs screenshots forward greedily by byte budget and is strictly causal', () => {
    const screenshotBytes = Math.floor(1.2 * MIB);
    const groups: ToolScreenshotGroup[] = Array.from({ length: 10 }, (_, idx) => ({
      id: idx + 1,
      base64Bytes: screenshotBytes,
    }));

    // Under a 4 MiB byte budget: 3 * 1.2 MiB = 3.6 MiB <= 4 MiB, 4 * 1.2 MiB = 4.8 MiB > 4 MiB.
    // Epochs: [1,2,3], [4,5,6], [7,8,9], [10]
    const expectedAt4MiB: number[][] = [
      [1],
      [1, 2],
      [1, 2, 3],
      [4],
      [4, 5],
      [4, 5, 6],
      [7],
      [7, 8],
      [7, 8, 9],
      [10],
    ];

    for (let step = 1; step <= 10; step += 1) {
      const retained = [
        ...selectRetainedToolScreenshotGroups(groups.slice(0, step), {
          maxInlineToolScreenshots: 5,
          maxInlineToolScreenshotBase64Bytes: 4 * MIB,
        }),
      ];
      assert.deepEqual(retained, expectedAt4MiB[step - 1]);
    }

    // Under the default 6 MiB byte budget: 5 * 1.2 MiB <= 6 MiB.
    // Epochs: [1,2,3,4,5], [6,7,8,9,10]
    const expectedAt6MiB: number[][] = [
      [1],
      [1, 2],
      [1, 2, 3],
      [1, 2, 3, 4],
      [1, 2, 3, 4, 5],
      [6],
      [6, 7],
      [6, 7, 8],
      [6, 7, 8, 9],
      [6, 7, 8, 9, 10],
    ];

    for (let step = 1; step <= 10; step += 1) {
      const retained = [...selectRetainedToolScreenshotGroups(groups.slice(0, step))];
      assert.deepEqual(retained, expectedAt6MiB[step - 1]);
    }
  });

  it('places oversized screenshots in their own single-item epoch and never exceeds budget with >1 retained', () => {
    const policy = {
      maxInlineToolScreenshots: 5,
      maxInlineToolScreenshotBase64Bytes: 300,
    };

    // Single oversized screenshot is still retained.
    assert.deepEqual(
      [...selectRetainedToolScreenshotGroups([{ id: 1, base64Bytes: 500 }], policy)],
      [1],
    );

    // Normal followed by oversized -> oversized starts its own epoch and is retained alone.
    assert.deepEqual(
      [
        ...selectRetainedToolScreenshotGroups(
          [
            { id: 1, base64Bytes: 200 },
            { id: 2, base64Bytes: 500 },
          ],
          policy,
        ),
      ],
      [2],
    );

    // Oversized followed by small (even 0-byte) -> small starts a fresh epoch so oversized is never paired.
    assert.deepEqual(
      [
        ...selectRetainedToolScreenshotGroups(
          [
            { id: 1, base64Bytes: 500 },
            { id: 2, base64Bytes: 50 },
          ],
          policy,
        ),
      ],
      [2],
    );
    assert.deepEqual(
      [
        ...selectRetainedToolScreenshotGroups(
          [
            { id: 1, base64Bytes: 500 },
            { id: 2, base64Bytes: 0 },
          ],
          policy,
        ),
      ],
      [2],
    );

    // Mixed sizes: [100, 150] (250 <= 300) | [500] | [120, 120] (240 <= 300)
    const mixed: ToolScreenshotGroup[] = [
      { id: 1, base64Bytes: 100 },
      { id: 2, base64Bytes: 150 },
      { id: 3, base64Bytes: 500 },
      { id: 4, base64Bytes: 120 },
      { id: 5, base64Bytes: 120 },
    ];
    for (let len = 1; len <= mixed.length; len += 1) {
      const slice = mixed.slice(0, len);
      const retained = selectRetainedToolScreenshotGroups(slice, policy);
      assert.equal(retained.has(slice[slice.length - 1]!.id), true);
      if (retained.size > 1) {
        const totalBytes = slice
          .filter((g) => retained.has(g.id))
          .reduce((sum, g) => sum + g.base64Bytes, 0);
        assert.ok(totalBytes <= policy.maxInlineToolScreenshotBase64Bytes);
      }
    }
    assert.deepEqual([...selectRetainedToolScreenshotGroups(mixed, policy)], [4, 5]);
  });

  it('preserves legacy backward sliding window when retentionMode is explicitly sliding', () => {
    const groups: ToolScreenshotGroup[] = [1, 2, 3, 4, 5].map((id) => ({
      id,
      base64Bytes: 100,
    }));

    const retained = [
      ...selectRetainedToolScreenshotGroups(groups, {
        maxInlineToolScreenshots: 3,
        maxInlineToolScreenshotBase64Bytes: 1000,
        retentionMode: 'sliding',
      }),
    ].sort((a, b) => a - b);

    assert.deepEqual(retained, [3, 4, 5]);
  });
});

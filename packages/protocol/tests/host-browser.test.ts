import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HOST_BROWSER_FRAME_CODEC_JPEG,
  HOST_BROWSER_FRAME_HEADER_BYTES,
  HOST_BROWSER_FRAME_MAGIC,
  decodeHostBrowserFrame,
  encodeHostBrowserFrame,
  writeHostBrowserFrameHeader,
  type HostBrowserClientMessage,
  type HostBrowserCursorMessage,
  type HostBrowserStateEvent,
  type HostBrowserStatusWireResponse,
} from '../src/index.ts';

test('encodeHostBrowserFrame and decodeHostBrowserFrame round-trip valid binary JPEG packets', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const packet = encodeHostBrowserFrame(1280, 800, 42, jpeg);

  assert.equal(packet.byteLength, HOST_BROWSER_FRAME_HEADER_BYTES + jpeg.byteLength);
  assert.equal(packet[0], HOST_BROWSER_FRAME_MAGIC);
  assert.equal(packet[1], HOST_BROWSER_FRAME_CODEC_JPEG);

  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  assert.equal(view.getUint16(2, false), 1280);
  assert.equal(view.getUint16(4, false), 800);
  assert.equal(view.getUint32(6, false), 42);
  assert.deepEqual(Array.from(packet.subarray(HOST_BROWSER_FRAME_HEADER_BYTES)), Array.from(jpeg));

  const decodedFromUint8 = decodeHostBrowserFrame(packet);
  assert.ok(decodedFromUint8);
  assert.equal(decodedFromUint8.magic, HOST_BROWSER_FRAME_MAGIC);
  assert.equal(decodedFromUint8.codec, HOST_BROWSER_FRAME_CODEC_JPEG);
  assert.equal(decodedFromUint8.width, 1280);
  assert.equal(decodedFromUint8.height, 800);
  assert.equal(decodedFromUint8.seq, 42);
  assert.deepEqual(Array.from(decodedFromUint8.jpegBytes), Array.from(jpeg));

  const decodedFromArrayBuffer = decodeHostBrowserFrame(packet.buffer);
  assert.ok(decodedFromArrayBuffer);
  assert.equal(decodedFromArrayBuffer.width, 1280);
  assert.equal(decodedFromArrayBuffer.height, 800);
  assert.equal(decodedFromArrayBuffer.seq, 42);
  assert.deepEqual(Array.from(decodedFromArrayBuffer.jpegBytes), Array.from(jpeg));
});

test('frame codec preserves unsigned 32-bit sequence numbers above 2^31', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  for (const seq of [0x80000000, 0x8000002a, 0xf0000042, 0xffffffff]) {
    const packet = encodeHostBrowserFrame(1920, 1080, seq, jpeg);
    const decoded = decodeHostBrowserFrame(packet);
    assert.ok(decoded, `seq 0x${seq.toString(16)} should decode`);
    assert.equal(decoded.seq, seq);
  }
});

test('writeHostBrowserFrameHeader and decodeHostBrowserFrame handle non-zero byteOffset slices safely', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xaa, 0xbb, 0xcc, 0xff, 0xd9]);
  const slab = new Uint8Array(64);
  slab.fill(0xee);

  const offset = 13;
  const length = HOST_BROWSER_FRAME_HEADER_BYTES + jpeg.byteLength;
  const slice = slab.subarray(offset, offset + length);
  slice.set(jpeg, HOST_BROWSER_FRAME_HEADER_BYTES);
  writeHostBrowserFrameHeader(slice, 1440, 900, 0x90000007);

  // Prefix and suffix bytes outside the slice must remain untouched
  assert.equal(slab[offset - 1], 0xee);
  assert.equal(slab[offset + length], 0xee);

  const decoded = decodeHostBrowserFrame(slice);
  assert.ok(decoded);
  assert.equal(decoded.magic, HOST_BROWSER_FRAME_MAGIC);
  assert.equal(decoded.codec, HOST_BROWSER_FRAME_CODEC_JPEG);
  assert.equal(decoded.width, 1440);
  assert.equal(decoded.height, 900);
  assert.equal(decoded.seq, 0x90000007);
  assert.deepEqual(Array.from(decoded.jpegBytes), Array.from(jpeg));
  assert.equal(decoded.jpegBytes.buffer, slab.buffer);
  assert.equal(decoded.jpegBytes.byteOffset, offset + HOST_BROWSER_FRAME_HEADER_BYTES);
});

test('writeHostBrowserFrameHeader rejects targets smaller than 10 bytes', () => {
  assert.throws(
    () => writeHostBrowserFrameHeader(new Uint8Array(9), 1280, 800, 1),
    RangeError,
  );
});

test('decodeHostBrowserFrame rejects empty 10-byte frames, truncated packets, zero dimensions, and invalid magic/codec', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

  // Empty & truncated packets
  assert.equal(decodeHostBrowserFrame(new ArrayBuffer(0)), null);
  assert.equal(decodeHostBrowserFrame(new Uint8Array(9)), null);

  // Valid 10-byte header with empty JPEG payload (byteLength === 10)
  const emptyPayload = encodeHostBrowserFrame(1280, 800, 1, new Uint8Array(0));
  assert.equal(emptyPayload.byteLength, HOST_BROWSER_FRAME_HEADER_BYTES);
  assert.equal(decodeHostBrowserFrame(emptyPayload), null);

  // Zero dimensions
  assert.equal(decodeHostBrowserFrame(encodeHostBrowserFrame(0, 800, 1, jpeg)), null);
  assert.equal(decodeHostBrowserFrame(encodeHostBrowserFrame(1280, 0, 1, jpeg)), null);
  assert.equal(decodeHostBrowserFrame(encodeHostBrowserFrame(0, 0, 1, jpeg)), null);

  // Invalid magic byte
  const badMagic = encodeHostBrowserFrame(1280, 800, 1, jpeg);
  badMagic[0] = 0x47;
  assert.equal(decodeHostBrowserFrame(badMagic), null);

  // Invalid codec byte
  const badCodec = encodeHostBrowserFrame(1280, 800, 1, jpeg);
  badCodec[1] = 0x02;
  assert.equal(decodeHostBrowserFrame(badCodec), null);
});

test('shared host browser wire DTOs match the /api/browser/status and /ws/host-browser contracts', () => {
  const status: HostBrowserStatusWireResponse = {
    ok: true,
    backend: 'host-cdp',
    available: true,
    unavailableReason: null,
    previewOrigin: 'http://127.0.0.1:4173',
    newTabUrl: 'http://127.0.0.1:1108/new-tab/',
    running: true,
    activeTabId: 'tab-1',
    tabCount: 1,
    viewport: { width: 1280, height: 800, dpr: 2 },
    lastDownload: { id: 'dl-1', filename: 'report.pdf', completedAt: 1700000000000 },
    activeSurface: 'host-browser',
  };

  const state: HostBrowserStateEvent = {
    type: 'state',
    backend: 'host-cdp',
    running: true,
    tabs: [
      {
        id: 'tab-1',
        appId: 'chromium',
        targetId: 'target-1',
        title: 'Example',
        url: 'https://example.com',
        canGoBack: false,
        canGoForward: false,
        loading: false,
        snapshotSeq: 3,
      },
    ],
    activeTabId: 'tab-1',
    viewport: { width: 1280, height: 800, dpr: 2 },
    lastDownload: null,
    activeSurface: 'host-browser',
    hasDesktopViewer: true,
  };

  const cursor: HostBrowserCursorMessage = {
    type: 'cursor',
    x: 640,
    y: 400,
    action: 'click',
    ts: 1700000000001,
  };

  const clientMessages: HostBrowserClientMessage[] = [
    { type: 'resize', width: 1280, height: 800, dpr: 2 },
    { type: 'mouse', eventType: 'mousePressed', x: 100, y: 200, button: 'left', clickCount: 1 },
    { type: 'wheel', x: 100, y: 200, deltaX: 0, deltaY: 120 },
    { type: 'key', eventType: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
  ];

  assert.equal(status.backend, 'host-cdp');
  assert.equal(state.tabs.length, 1);
  assert.equal(cursor.type, 'cursor');
  assert.equal(clientMessages.length, 4);
});

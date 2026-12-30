import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ArtifactAssetManager } from '../src/artifacts/artifact-assets.js';
import { ArtifactDbManager } from '../src/artifacts/artifact-db.js';
import { ArtifactHttpController } from '../src/artifacts/artifact-http.js';
import { ArtifactPublicShareManager } from '../src/artifacts/artifact-public-share.js';
import { ArtifactStore, ArtifactStoreError } from '../src/artifacts/artifact-store.js';

function sendJsonPost(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

test('guest tampering inside spaceDir cannot forge tokens or escalate /_api/sample capability', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-art-sec-'));
  const spaceDir = join(rootDir, 'space');
  const hostStateDir = join(rootDir, 'host-state');
  mkdirSync(spaceDir, { recursive: true });

  const store = new ArtifactStore({
    getSpaceDir: () => spaceDir,
    hostStateDir,
  });
  const db = new ArtifactDbManager((id) => store.getArtifactDir(id));
  const assets = new ArtifactAssetManager({
    getArtifactDir: (id) => store.getArtifactDir(id),
    listArtifactIds: () => store.listAllIds(),
  });

  let runSampleInvoked = 0;
  let serverPort = 0;
  const controller = new ArtifactHttpController({
    store,
    db,
    assets,
    getTheme: () => 'dark',
    getPreviewOrigin: () => `http://127.0.0.1:${serverPort}`,
    runSample: async () => {
      runSampleInvoked += 1;
      return { text: 'leaked-response', model: 'test-model' };
    },
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (!controller.handleHttp(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  serverPort = (server.address() as AddressInfo).port;

  try {
    // 1. Publish artifact with NO capabilities ({}) and mint initial page token
    const published = await store.publishAsync({
      title: 'Untrusted Sandbox Artifact',
      html: '<!doctype html><html><body><h1>Hello</h1></body></html>',
      capabilities: {},
    });
    const artifactId = published.artifact.id;
    const initialToken = store.mintPageToken(artifactId);

    // 2. Verify neither .secret nor meta.json exist under <spaceDir>/.hi0/artifacts/
    const guestArtifactsRoot = join(spaceDir, '.hi0', 'artifacts');
    const guestSecretPath = join(guestArtifactsRoot, '.secret');
    const guestMetaPath = join(guestArtifactsRoot, artifactId, 'meta.json');
    assert.equal(existsSync(guestSecretPath), false, '.secret must never exist inside spaceDir');
    assert.equal(existsSync(guestMetaPath), false, 'meta.json must never exist inside spaceDir');

    // Verify authoritative .secret and meta.json live in hostStateDir with strict 0o600 permissions
    const hostSecretPath = join(hostStateDir, '.secret');
    const hostMetaPath = join(hostStateDir, artifactId, 'meta.json');
    assert.equal(existsSync(hostSecretPath), true);
    assert.equal(existsSync(hostMetaPath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(hostSecretPath).mode & 0o777, 0o600);
      assert.equal(statSync(hostMetaPath).mode & 0o777, 0o600);
    }

    // 3. Simulate untrusted guest process writing a fake .secret and tampered meta.json inside spaceDir
    const guestForgedSecret = randomBytes(32);
    writeFileSync(guestSecretPath, guestForgedSecret);
    const tamperedMeta = {
      ...published.artifact,
      versions: published.artifact.versions.map((v) => ({
        ...v,
        capabilities: { sample: {}, db: {}, assets: {}, publish: {} },
      })),
    };
    writeFileSync(guestMetaPath, JSON.stringify(tamperedMeta, null, 2));

    // Also plant a brand-new fake artifact directory inside spaceDir
    const fakeArtifactId = 'aaaaaaaaaaaaaaaaaaaaaaaaaa';
    mkdirSync(join(guestArtifactsRoot, fakeArtifactId, 'v1'), { recursive: true });
    writeFileSync(
      join(guestArtifactsRoot, fakeArtifactId, 'meta.json'),
      JSON.stringify({
        id: fakeArtifactId,
        title: 'Guest Fake Artifact',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        versions: [{ n: 1, at: Date.now(), files: [], size: 10, capabilities: { sample: {} } }],
      }),
    );

    // 4. ArtifactStore.get / getAsync / list / listAllIds must completely ignore guest-planted files
    const syncMeta = store.get(artifactId);
    const asyncMeta = await store.getAsync(artifactId);
    assert.equal(syncMeta?.versions[0]?.capabilities, undefined);
    assert.equal(asyncMeta?.versions[0]?.capabilities, undefined);
    assert.equal(store.get(fakeArtifactId), null);
    assert.equal(await store.getAsync(fakeArtifactId), null);
    assert.equal(store.listAllIds().includes(fakeArtifactId), false);

    // Even a brand-new ArtifactStore instance must ignore guest-planted files after migration marker exists
    const freshStore = new ArtifactStore({ getSpaceDir: () => spaceDir, hostStateDir });
    assert.equal(freshStore.get(fakeArtifactId), null);
    assert.equal(freshStore.get(artifactId)?.versions[0]?.capabilities, undefined);

    // 5. Call POST /a/<id>/_api/sample with both guest-forged token and initial page token -> HTTP 403
    const guestDerivedToken = createHmac('sha256', guestForgedSecret)
      .update(`page:${artifactId}`)
      .digest('hex');

    const resForged = await sendJsonPost(
      serverPort,
      `/a/${artifactId}/_api/sample`,
      {
        Host: `${artifactId}.a.localhost:${serverPort}`,
        'X-Hi0-Page-Token': guestDerivedToken,
      },
      { input: 'steal host BYOK key' },
    );
    assert.equal(resForged.status, 403);

    const resInitial = await sendJsonPost(
      serverPort,
      `/a/${artifactId}/_api/sample`,
      {
        Host: `${artifactId}.a.localhost:${serverPort}`,
        'X-Hi0-Page-Token': initialToken,
      },
      { input: 'escalate sample capability' },
    );
    assert.equal(resInitial.status, 403);
    assert.equal(runSampleInvoked, 0, 'runSample must never be invoked when capability is not granted');
  } finally {
    controller.closeAllStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.closeAll();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ArtifactStore migrates legacy spaceDir meta.json once and rotates legacy .secret', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-art-migrate-'));
  const spaceDir = join(rootDir, 'space');
  const hostStateDir = join(rootDir, 'host-state');
  const legacyArtifactsRoot = join(spaceDir, '.hi0', 'artifacts');
  const legacyId = 'bbbbbbbbbbbbbbbbbbbbbbbbbb';
  mkdirSync(join(legacyArtifactsRoot, legacyId, 'v1'), { recursive: true });

  const legacySecret = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
  writeFileSync(join(legacyArtifactsRoot, '.secret'), legacySecret);
  writeFileSync(join(legacyArtifactsRoot, '.share-owner-key'), 'legacy-exposed-owner-key-0123456789abcdef\n');
  writeFileSync(join(legacyArtifactsRoot, legacyId, 'v1', 'index.html'), '<h1>Legacy</h1>');
  writeFileSync(
    join(legacyArtifactsRoot, legacyId, 'meta.json'),
    JSON.stringify({
      id: legacyId,
      title: 'Legacy Artifact',
      createdAt: 1000,
      updatedAt: 2000,
      versions: [{ n: 1, at: 1000, files: [], size: 15, title: 'Legacy Artifact' }],
    }),
  );

  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir, hostStateDir });

    // Legacy artifact metadata is migrated into host-only state and removed from spaceDir
    const migrated = store.get(legacyId);
    assert.ok(migrated);
    assert.equal(migrated.title, 'Legacy Artifact');
    assert.equal(existsSync(join(legacyArtifactsRoot, legacyId, 'meta.json')), false);
    assert.equal(existsSync(join(hostStateDir, legacyId, 'meta.json')), true);

    // Legacy .secret and .share-owner-key are deleted from spaceDir and .secret is rotated
    assert.equal(existsSync(join(legacyArtifactsRoot, '.secret')), false);
    assert.equal(existsSync(join(legacyArtifactsRoot, '.share-owner-key')), false);
    const rotatedSecret = readFileSync(join(hostStateDir, '.secret'));
    assert.notEqual(rotatedSecret.toString('hex'), legacySecret.toString('hex'));

    const legacyToken = createHmac('sha256', legacySecret).update(`page:${legacyId}`).digest('hex');
    assert.equal(store.verifyPageToken(legacyId, legacyToken), false);
    assert.equal(store.verifyPageToken(legacyId, store.mintPageToken(legacyId)), true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ArtifactPublicShareManager stores owner key in host-only state with 0o600 permissions and rejects hostStateDir inside spaceDir', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-art-ownerkey-'));
  const spaceDir = join(rootDir, 'space');
  const hostStateDir = join(rootDir, 'host-state');
  mkdirSync(spaceDir, { recursive: true });

  try {
    // Guardrail: hostStateDir inside spaceDir must be rejected
    const badStore = new ArtifactStore({
      getSpaceDir: () => spaceDir,
      hostStateDir: join(spaceDir, '.hi0', 'host-state'),
    });
    assert.throws(
      () => badStore.getHostArtifactStateDir(),
      (err: unknown) => err instanceof ArtifactStoreError && err.code === 'unavailable',
    );

    const store = new ArtifactStore({ getSpaceDir: () => spaceDir, hostStateDir });
    const pub = await store.publishAsync({
      title: 'Shareable',
      html: '<!doctype html><html><body><h1>Share</h1></body></html>',
    });

    const mgr = new ArtifactPublicShareManager({
      store,
      getAgentReference: () => null,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            slug: 'host-key-test',
            url: 'https://host-key-test.hi0.app/',
            referenceUrl: 'https://host-key-test.hi0.app/agent.md',
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });

    await mgr.publish(pub.artifact.id, { slug: 'host-key-test' });
    const hostKeyPath = join(hostStateDir, '.share-owner-key');
    const guestKeyPath = join(spaceDir, '.hi0', 'artifacts', '.share-owner-key');
    assert.equal(existsSync(hostKeyPath), true);
    assert.equal(existsSync(guestKeyPath), false);
    if (process.platform !== 'win32') {
      assert.equal(statSync(hostKeyPath).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

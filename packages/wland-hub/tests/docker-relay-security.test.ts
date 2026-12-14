import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DockerRequestPathRewriter,
  HostDockerRelayManager,
  rewriteDockerCreatePayload,
  translateContainerPathToHost,
  type DockerPathMappingContext,
} from '../src/docker-relay.js';

test('P0-3: DockerRequestPathRewriter catches absolute-URI POST http://docker/.../containers/create and blocks PUT /archive & /grpc', () => {
  const tmpWs = mkdtempSync(join(tmpdir(), 'hi0-docker-uri-'));
  try {
    mkdirSync(join(tmpWs, 'data'), { recursive: true });
    const ctx: DockerPathMappingContext = {
      workspaceDir: tmpWs,
      linkedFolders: [],
    };

    // 1. Absolute-URI form `POST http://docker/v1.45/containers/create` MUST NOT bypass via `//` collapse
    const privBody = JSON.stringify({
      Image: 'alpine',
      HostConfig: { Privileged: true },
    });
    const absPrivReq = Buffer.from(
      `POST http://docker/v1.45/containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(privBody)}\r\n\r\n${privBody}`,
      'utf8',
    );
    const r1 = new DockerRequestPathRewriter(() => ctx);
    assert.equal(r1.push(absPrivReq), null);
    assert.match(r1.blockedReason ?? '', /Privileged/i);

    // Valid create in absolute-URI form still rewrites /workspace binds accurately
    const okBody = JSON.stringify({
      Image: 'alpine',
      HostConfig: { Binds: ['/workspace/data:/data'] },
    });
    const absOkReq = Buffer.from(
      `POST http://docker/v1.45/containers/create?name=ok HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(okBody)}\r\n\r\n${okBody}`,
      'utf8',
    );
    const r2 = new DockerRequestPathRewriter(() => ctx);
    const outOk = r2.push(absOkReq);
    assert.ok(outOk);
    assert.equal(outOk.toString('utf8').includes(':'), true);
    assert.equal(outOk.toString('utf8').includes('/data"'), true);
    assert.equal(outOk.toString('utf8').includes('"/workspace/data:/data"'), false);

    // 2. PUT /containers/{id}/archive and /grpc MUST be blocked
    const archiveReq = Buffer.from(
      'PUT /v1.45/containers/c123/archive?path=%2Froot HTTP/1.1\r\nHost: docker\r\nContent-Length: 4\r\n\r\ntest',
      'latin1',
    );
    const rArchive = new DockerRequestPathRewriter(() => ctx);
    assert.equal(rArchive.push(archiveReq), null);
    assert.match(rArchive.blockedReason ?? '', /archive/i);

    const grpcReq = Buffer.from(
      'POST /grpc HTTP/1.1\r\nHost: docker\r\nContent-Type: application/grpc\r\n\r\n',
      'latin1',
    );
    const rGrpc = new DockerRequestPathRewriter(() => ctx);
    assert.equal(rGrpc.push(grpcReq), null);
    assert.match(rGrpc.blockedReason ?? '', /grpc/i);
  } finally {
    rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('P0-3: Keep-Alive Transfer-Encoding: chunked request returns to inspect_head and NEVER leaves socket in permanent passthrough', () => {
  const ctx: DockerPathMappingContext = {
    workspaceDir: '/srv/hi0-space',
    linkedFolders: [],
  };

  let blockedMsg = '';
  const rewriter = new DockerRequestPathRewriter(
    () => ctx,
    undefined,
    (reason) => {
      blockedMsg = reason;
    },
  );

  // Request 1: legitimate chunked POST /v1.45/images/load
  const chunkedReq = Buffer.from(
    'POST /v1.45/images/load HTTP/1.1\r\nHost: docker\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n',
    'latin1',
  );
  const out1 = rewriter.push(chunkedReq);
  assert.ok(out1);
  assert.equal(out1.toString('latin1'), chunkedReq.toString('latin1'));
  assert.equal(blockedMsg, '');

  // Request 2 on the EXACT SAME Keep-Alive socket: privileged /containers/create MUST be inspected and blocked!
  const evilCreateBody = JSON.stringify({
    Image: 'ubuntu',
    HostConfig: { Binds: ['/:/host_root'], Privileged: true },
  });
  const evilCreateReq = Buffer.from(
    `POST /v1.45/containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(evilCreateBody)}\r\n\r\n${evilCreateBody}`,
    'utf8',
  );
  const out2 = rewriter.push(evilCreateReq);
  assert.equal(out2, null, 'Privileged create after chunked request on Keep-Alive MUST be blocked');
  assert.match(blockedMsg, /Privileged/i);

  // Conflicting Content-Length + Transfer-Encoding (CL.TE request smuggling) MUST be blocked immediately
  const smuggleRewriter = new DockerRequestPathRewriter(() => ctx);
  const clTeReq = Buffer.from(
    'POST /v1.45/images/load HTTP/1.1\r\nHost: docker\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n',
    'latin1',
  );
  assert.equal(smuggleRewriter.push(clTeReq), null);
  assert.ok(smuggleRewriter.blockedReason);
});

test('P0-3: translateContainerPathToHost & rewriteDockerCreatePayload enforce realpathSync confinement, :ro on readOnly mounts, and block VolumesFrom / MaskedPaths / ReadonlyPaths / dangerous CapAdd', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-docker-sec-'));
  const wsDir = join(tmp, 'workspace');
  const roLinkedDir = join(tmp, 'ro-linked');
  const roHarnessDir = join(tmp, 'ro-harness');
  const outsideDir = join(tmp, 'outside-secrets');
  mkdirSync(join(wsDir, 'safe-sub'), { recursive: true });
  mkdirSync(roLinkedDir, { recursive: true });
  mkdirSync(roHarnessDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'id_rsa'), 'SECRET', 'utf8');

  // Plant escaping symlinks inside workspace (both existing target and dangling target)
  symlinkSync(outsideDir, join(wsDir, 'escape_dir'), 'dir');
  symlinkSync(join(outsideDir, 'nonexistent_target'), join(wsDir, 'dangling_escape'));

  const ctx: DockerPathMappingContext = {
    workspaceDir: wsDir,
    linkedFolders: [
      {
        id: 'lf_ro',
        name: 'RO Docs',
        mountName: 'ro-docs',
        hostPath: roLinkedDir,
        readOnly: true,
        addedAt: '2026-12-12T00:00:00Z',
      },
    ],
    harnessRoots: [
      {
        mountName: 'ro-repo',
        hostPath: roHarnessDir,
        containerPath: '/host/ro-repo',
        name: 'ro-repo',
        source: 'mcp_roots',
        readOnly: true,
      },
    ],
  };

  try {
    // 1. Symlink escaping workspace (or sub-path under escaping symlink) MUST return null and block container create
    assert.equal(translateContainerPathToHost('/workspace/escape_dir', ctx), null);
    assert.equal(translateContainerPathToHost('/workspace/escape_dir/id_rsa', ctx), null);
    assert.equal(translateContainerPathToHost('/workspace/dangling_escape', ctx), null);
    assert.ok(translateContainerPathToHost('/workspace/safe-sub/new-pgdata', ctx));

    const symEscapeCreate = rewriteDockerCreatePayload(
      JSON.stringify({
        Image: 'alpine',
        HostConfig: { Binds: ['/workspace/escape_dir:/mnt'] },
      }),
      ctx,
    );
    assert.equal(symEscapeCreate.blocked, true);

    // 2. readOnly linkedFolders & harnessRoots MUST enforce `:ro` on Binds and `ReadOnly: true` on Mounts
    const roRewritten = rewriteDockerCreatePayload(
      JSON.stringify({
        Image: 'alpine',
        HostConfig: {
          Binds: [
            '/projects/ro-docs:/docs',
            '/projects/ro-docs/sub:/docs-sub:rw',
            '/workspace/safe-sub:/rw-sub:rw',
          ],
          Mounts: [
            { Type: 'bind', Source: '/host/ro-repo', Target: '/repo', ReadOnly: false },
          ],
        },
      }),
      ctx,
    );
    assert.equal(roRewritten.blocked, undefined);
    assert.equal(roRewritten.rewritten, true);
    const parsedRo = JSON.parse(roRewritten.body) as {
      HostConfig: {
        Binds: string[];
        Mounts: Array<{ Source: string; ReadOnly?: boolean }>;
      };
    };
    assert.ok(parsedRo.HostConfig.Binds[0]?.endsWith(':/docs:ro'), `Expected :ro on ${parsedRo.HostConfig.Binds[0]}`);
    assert.ok(
      parsedRo.HostConfig.Binds[1]?.endsWith(':/docs-sub:ro'),
      `Expected :rw downgraded to :ro on ${parsedRo.HostConfig.Binds[1]}`,
    );
    assert.ok(parsedRo.HostConfig.Binds[2]?.endsWith(':/rw-sub:rw'));
    assert.equal(parsedRo.HostConfig.Mounts[0]?.ReadOnly, true);

    // 3. Dangerous HostConfig fields: VolumesFrom, MaskedPaths, ReadonlyPaths, and dangerous CapAdd
    const dangerousPayloads: Array<{ label: string; hostConfig: Record<string, unknown> }> = [
      { label: 'VolumesFrom', hostConfig: { VolumesFrom: ['privileged_parent'] } },
      { label: 'MaskedPaths=[]', hostConfig: { MaskedPaths: [] } },
      { label: 'ReadonlyPaths=[]', hostConfig: { ReadonlyPaths: [] } },
      { label: 'CAP_BPF', hostConfig: { CapAdd: ['CAP_BPF'] } },
      { label: 'CAP_NET_ADMIN', hostConfig: { CapAdd: ['CAP_NET_ADMIN'] } },
      { label: 'NET_ADMIN', hostConfig: { CapAdd: ['NET_ADMIN'] } },
      { label: 'CAP_MKNOD', hostConfig: { CapAdd: ['CAP_MKNOD'] } },
      { label: 'CAP_SYS_ADMIN', hostConfig: { CapAdd: ['CAP_SYS_ADMIN'] } },
    ];
    for (const item of dangerousPayloads) {
      const res = rewriteDockerCreatePayload(
        JSON.stringify({ Image: 'alpine', HostConfig: item.hostConfig }),
        ctx,
      );
      assert.equal(res.blocked, true, `Expected ${item.label} to be blocked`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  'P1-3: HostDockerRelayManager applies proc.stdin backpressure (pausing host Docker socket and resuming on drain)',
  {
    skip: process.platform === 'win32' ? 'Unix domain socket test' : false,
  },
  async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hi0-docker-bp-'));
    const hostSockPath = join(tmp, 'docker.sock');

    let serverSideSock: net.Socket | null = null;
    const totalPayloadBytes = 512 * 1024;
    const fakeDockerServer = net.createServer((sock) => {
      serverSideSock = sock;
      sock.on('error', () => {});
      // Blast 512 KB in 32 KB chunks once guest opens connection
      for (let i = 0; i < 16; i += 1) {
        sock.write(Buffer.alloc(32 * 1024, 0x41 + (i % 26)));
      }
    });
    await new Promise<void>((r) => fakeDockerServer.listen(hostSockPath, r));

    // Controlled Python guest stub: emits ready + open, pauses reading stdin for 120ms so Hub's proc.stdin buffers up,
    // then drains stdin completely and prints total received data bytes to a marker file.
    const countFile = join(tmp, 'received.txt');
    const pyStub = `
import base64, json, sys, time
sys.stdout.write(json.dumps({"op": "ready", "socketPath": "/tmp/stub.sock"}) + "\\n")
sys.stdout.flush()
sys.stdout.write(json.dumps({"op": "open", "id": "c1"}) + "\\n")
sys.stdout.flush()
time.sleep(0.12)
total = 0
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("op") == "data":
        total += len(base64.b64decode(msg["b64"]))
        if total >= ${totalPayloadBytes}:
            with open(${JSON.stringify(countFile)}, "w") as f:
                f.write(str(total))
            break
    elif msg.get("op") == "shutdown":
        break
`;

    const relay = new HostDockerRelayManager({
      configFilePath: join(tmp, 'relay.json'),
      maxStdinBufferBytes: 32 * 1024, // Low threshold to deterministically exercise pause + drain
      getPathMapping: () => ({ workspaceDir: tmp, linkedFolders: [] }),
      detectSocket: () => ({ available: true, provider: 'custom', socketPath: hostSockPath }),
      buildRelaySpawnSpec: () => ({
        command: 'python3',
        args: ['-u', '-c', pyStub],
      }),
    });

    try {
      const started = await relay.setEnabled(true);
      assert.equal(started.running, true);

      // Observe host client socket pause while Python sleeps before reading stdin
      const internals = relay as unknown as {
        upstreamConns: Map<string, { socket: net.Socket }>;
      };
      let sawPaused = false;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const conn = internals.upstreamConns.get('c1');
        if (conn?.socket.isPaused()) {
          sawPaused = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(sawPaused, true, 'Host Docker socket must pause when proc.stdin buffer exceeds threshold');

      // Wait for Python stub to wake up, drain stdin, trigger Hub drain -> resume(), and receive all 512 KB
      let finalTotal = 0;
      const drainDeadline = Date.now() + 4_000;
      while (Date.now() < drainDeadline) {
        try {
          const { readFileSync, existsSync } = await import('node:fs');
          if (existsSync(countFile)) {
            finalTotal = Number(readFileSync(countFile, 'utf8').trim());
            if (finalTotal >= totalPayloadBytes) break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(finalTotal, totalPayloadBytes);
      const connAfter = internals.upstreamConns.get('c1');
      if (connAfter && !connAfter.socket.destroyed) {
        assert.equal(connAfter.socket.isPaused(), false, 'Host Docker socket must resume on proc.stdin drain');
      }
    } finally {
      (serverSideSock as net.Socket | null)?.destroy();
      await relay.stop();
      await new Promise<void>((r) => fakeDockerServer.close(() => r()));
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);

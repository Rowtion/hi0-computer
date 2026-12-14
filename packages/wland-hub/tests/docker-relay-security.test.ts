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
  validateDockerExecCreatePayload,
  validateDockerVolumeCreatePayload,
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

test('P0-2a: HTTP Upgrade smuggling blocked on non-hijack endpoints, missing Connection: Upgrade, pipelined bytes, and non-101 upstream responses', () => {
  const ctx: DockerPathMappingContext = {
    workspaceDir: '/srv/hi0-space',
    linkedFolders: [],
  };

  // 1. Upgrade on non-hijack endpoint (GET /_ping) MUST be blocked immediately
  const rPing = new DockerRequestPathRewriter(() => ctx);
  assert.equal(
    rPing.push(
      Buffer.from(
        'GET /_ping HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
        'latin1',
      ),
    ),
    null,
  );
  assert.match(rPing.blockedReason ?? '', /Upgrade/i);

  // 2. Upgrade header without Connection: Upgrade MUST be blocked even on /attach
  const rNoConn = new DockerRequestPathRewriter(() => ctx);
  assert.equal(
    rNoConn.push(
      Buffer.from(
        'POST /v1.45/containers/c1/attach?stream=1 HTTP/1.1\r\nHost: docker\r\nUpgrade: tcp\r\n\r\n',
        'latin1',
      ),
    ),
    null,
  );
  assert.match(rNoConn.blockedReason ?? '', /Connection: Upgrade/i);

  // 3. Pipelined bytes immediately after Upgrade request MUST be blocked
  const evilCreateBody = JSON.stringify({
    Image: 'alpine',
    HostConfig: { Privileged: true, Binds: ['/:/host'] },
  });
  const evilCreateReq = `POST /v1.45/containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(evilCreateBody)}\r\n\r\n${evilCreateBody}`;
  const rPipe = new DockerRequestPathRewriter(() => ctx);
  assert.equal(
    rPipe.push(
      Buffer.from(
        `POST /v1.45/containers/c1/attach HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n${evilCreateReq}`,
        'latin1',
      ),
    ),
    null,
  );
  assert.match(rPipe.blockedReason ?? '', /Pipelined/i);

  // 4. Subsequent chunk sent BEFORE upstream confirms 101 MUST be blocked
  const rEarlyBytes = new DockerRequestPathRewriter(() => ctx);
  const attachReq = Buffer.from(
    'POST /v1.45/containers/c1/attach HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
    'latin1',
  );
  assert.ok(rEarlyBytes.push(attachReq));
  assert.equal(rEarlyBytes.getMode(), 'awaiting_upgrade_101');
  assert.equal(rEarlyBytes.push(Buffer.from(evilCreateReq, 'latin1')), null);
  assert.match(rEarlyBytes.blockedReason ?? '', /101|Pipelined/i);

  // 5. Non-101 upstream response (e.g. 404 Not Found on /exec/nonexistent/start) MUST reject & block socket
  const rNon101 = new DockerRequestPathRewriter(() => ctx);
  const execStartBody = JSON.stringify({ Detach: false, Tty: false });
  const execStartReq = Buffer.from(
    `POST /v1.45/exec/nonexistent/start HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(execStartBody)}\r\n\r\n${execStartBody}`,
    'latin1',
  );
  assert.ok(rNon101.push(execStartReq));
  assert.equal(rNon101.getMode(), 'awaiting_upgrade_101');
  assert.equal(
    rNon101.inspectUpstreamResponse(
      Buffer.from('HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\n{}', 'latin1'),
    ),
    'reject',
  );
  assert.equal(rNon101.getMode(), 'blocked');
  assert.equal(rNon101.push(Buffer.from(evilCreateReq, 'latin1')), null);

  // 6. P0-3/D3: /session h2c BuildKit passthrough is STRICTLY BLOCKED, while valid
  // hijack endpoint (/containers/{id}/attach) enters passthrough ONLY after HTTP/1.1 101
  const rSession = new DockerRequestPathRewriter(() => ctx);
  const sessionReq = Buffer.from(
    'POST /v1.45/session HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n',
    'latin1',
  );
  assert.equal(rSession.push(sessionReq), null);
  assert.equal(rSession.getMode(), 'blocked');

  const rAttach2 = new DockerRequestPathRewriter(() => ctx);
  const attachReq2 = Buffer.from(
    'POST /v1.45/containers/abc123/attach?stream=1 HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
    'latin1',
  );
  assert.ok(rAttach2.push(attachReq2));
  assert.equal(rAttach2.getMode(), 'awaiting_upgrade_101');
  assert.equal(rAttach2.inspectUpstreamResponse(Buffer.from('HTTP/1.1 101 ', 'latin1')), 'pending');
  assert.equal(rAttach2.getMode(), 'awaiting_upgrade_101');
  assert.equal(
    rAttach2.inspectUpstreamResponse(
      Buffer.from('Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n', 'latin1'),
    ),
    'passthrough',
  );
  assert.equal(rAttach2.getMode(), 'passthrough');
  const rawFrame = Buffer.from('raw-attach-stream-bytes', 'latin1');
  assert.deepEqual(rAttach2.push(rawFrame), rawFrame);
});

test(
  'P0-2a (E2E): HostDockerRelayManager closes socket immediately when upstream returns non-101 to an Upgrade request',
  { skip: process.platform === 'win32' ? 'Unix domain socket test' : false },
  async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hi0-docker-upg-e2e-'));
    const hostSockPath = join(tmp, 'docker.sock');
    let upstreamRequests = 0;

    const fakeDockerServer = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.on('data', () => {
        upstreamRequests += 1;
        // Reply 404 Keep-Alive (simulating dockerd on nonexistent exec ID)
        const body = '{"message":"No such exec instance"}';
        sock.write(
          `HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
        );
      });
    });
    await new Promise<void>((r) => fakeDockerServer.listen(hostSockPath, r));

    const closeMarker = join(tmp, 'closed.txt');
    const execStartBody = JSON.stringify({ Detach: false, Tty: false });
    const req1 = `POST /v1.45/exec/nonexistent/start HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: ${execStartBody.length}\r\n\r\n${execStartBody}`;
    const pyStub = `
import base64, json, sys
sys.stdout.write(json.dumps({"op": "ready", "socketPath": "/tmp/stub.sock"}) + "\\n")
sys.stdout.flush()
sys.stdout.write(json.dumps({"op": "open", "id": "u1"}) + "\\n")
sys.stdout.write(json.dumps({"op": "data", "id": "u1", "b64": base64.b64encode(${JSON.stringify(req1)}.encode()).decode()}) + "\\n")
sys.stdout.flush()
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("op") == "close" and msg.get("id") == "u1":
        with open(${JSON.stringify(closeMarker)}, "w") as f:
            f.write("closed")
        break
    elif msg.get("op") == "shutdown":
        break
`;

    const relay = new HostDockerRelayManager({
      configFilePath: join(tmp, 'relay.json'),
      getPathMapping: () => ({ workspaceDir: tmp, linkedFolders: [] }),
      detectSocket: () => ({ available: true, provider: 'custom', socketPath: hostSockPath }),
      buildRelaySpawnSpec: () => ({
        command: 'python3',
        args: ['-u', '-c', pyStub],
      }),
    });

    try {
      const st = await relay.setEnabled(true);
      assert.equal(st.running, true);
      const { existsSync } = await import('node:fs');
      const deadline = Date.now() + 3_000;
      while (!existsSync(closeMarker) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(existsSync(closeMarker), true, 'Relay MUST close socket on non-101 upstream response');
      assert.equal(upstreamRequests, 1);
    } finally {
      await relay.stop();
      await new Promise<void>((r) => fakeDockerServer.close(() => r()));
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test('P0-2b: Duplicate case-variant / Go-folded JSON keys are rejected and validated payload is always re-serialized', () => {
  const ctx: DockerPathMappingContext = {
    workspaceDir: '/srv/hi0-space',
    linkedFolders: [],
  };

  // Duplicate case-variant HostConfig decoy
  const dupHostConfig = rewriteDockerCreatePayload(
    '{"Image":"alpine","hostconfig":{},"HostConfig":{"Privileged":true,"Binds":["/:/host"]}}',
    ctx,
  );
  assert.equal(dupHostConfig.blocked, true);
  assert.match(dupHostConfig.blockReason ?? '', /Duplicate/i);

  // Duplicate case-variant Privileged decoy inside HostConfig
  const dupPriv = rewriteDockerCreatePayload(
    '{"Image":"alpine","HostConfig":{"privileged":false,"Privileged":true}}',
    ctx,
  );
  assert.equal(dupPriv.blocked, true);
  assert.match(dupPriv.blockReason ?? '', /Duplicate/i);

  // Exact duplicate key inside raw JSON
  const exactDup = rewriteDockerCreatePayload(
    '{"Image":"alpine","HostConfig":{"Binds":["/:/host"],"Binds":[]}}',
    ctx,
  );
  assert.equal(exactDup.blocked, true);
  assert.match(exactDup.blockReason ?? '', /Duplicate/i);

  // Unicode-escaped duplicate key (\u0048ostConfig vs hostconfig)
  const unicodeDup = rewriteDockerCreatePayload(
    '{"Image":"alpine","hostconfig":{},"\\u0048ostConfig":{"Privileged":true}}',
    ctx,
  );
  assert.equal(unicodeDup.blocked, true);

  // Go strings.EqualFold Long-S (\u017f) key trick
  const goFoldTrick = rewriteDockerCreatePayload(
    '{"Image":"alpine","Ho\\u017ftConfig":{"Privileged":true}}',
    ctx,
  );
  assert.equal(goFoldTrick.blocked, true);

  // Valid payload with no binds MUST still be re-serialized and stamped with hi0.managed=true
  const rawWithWhitespace = '{\n  "Image" : "alpine" , "HostConfig" : { "AutoRemove" : true }\n}';
  const clean = rewriteDockerCreatePayload(rawWithWhitespace, ctx);
  assert.equal(clean.blocked, undefined);
  assert.equal(clean.rewritten, false);
  assert.notEqual(clean.body, rawWithWhitespace);
  assert.equal(
    clean.body,
    '{"Image":"alpine","HostConfig":{"AutoRemove":true},"Labels":{"hi0.managed":"true"}}',
  );
});

test('P0-2c: Windows drive binds (C:\\...:/host) and invalid volume names are blocked while valid named volumes pass', () => {
  const ctx: DockerPathMappingContext = {
    workspaceDir: '/srv/hi0-space',
    linkedFolders: [],
  };

  const blockedBinds = [
    'C:\\Users\\victim:/host',
    'c:/Users/victim:/host:rw',
    'D:\\:/host',
    'C:relative:/host',
    '\\\\server\\share:/host',
    '\\\\?\\C:\\Windows:/host',
    'x:/host', // single-letter ambiguous volume name
    './local:/host',
    '../escape:/host',
    '-badvol:/data',
    '.dotvol:/data',
    ':/data',
    'no_colon_bind',
  ];

  for (const bind of blockedBinds) {
    const res = rewriteDockerCreatePayload(
      JSON.stringify({ Image: 'alpine', HostConfig: { Binds: [bind] } }),
      ctx,
    );
    assert.equal(res.blocked, true, `Expected bind "${bind}" to be blocked`);
  }

  // Valid named volumes matching /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/ MUST be allowed
  const okRes = rewriteDockerCreatePayload(
    JSON.stringify({
      Image: 'alpine',
      HostConfig: { Binds: ['pg_data-1.0:/var/lib/postgresql/data'] },
    }),
    ctx,
  );
  assert.equal(okRes.blocked, undefined);
  assert.deepEqual(JSON.parse(okRes.body).HostConfig.Binds, ['pg_data-1.0:/var/lib/postgresql/data']);
});

test('P0-2d: Blocks /volumes/create DriverOpts, Mounts[].VolumeOptions.DriverConfig, unsafe SecurityOpt, /services, /plugins, and privileged /exec', () => {
  const ctx: DockerPathMappingContext = {
    workspaceDir: '/srv/hi0-space',
    linkedFolders: [],
  };

  // 1. POST /volumes/create with bind DriverOpts blocked (unit + stream rewriter)
  const evilVol = validateDockerVolumeCreatePayload(
    JSON.stringify({
      Name: 'host_escape',
      Driver: 'local',
      DriverOpts: { type: 'none', o: 'bind', device: '/' },
    }),
  );
  assert.equal(evilVol.blocked, true);
  assert.match(evilVol.blockReason ?? '', /DriverOpts/i);

  const okVol = validateDockerVolumeCreatePayload(
    JSON.stringify({ Name: 'app_cache', Driver: 'local', DriverOpts: {} }),
  );
  assert.equal(okVol.blocked, undefined);

  const volReqBody = JSON.stringify({
    Name: 'host_vol',
    Driver: 'local',
    DriverOpts: { o: 'bind', device: '/etc' },
  });
  const rVol = new DockerRequestPathRewriter(() => ctx);
  assert.equal(
    rVol.push(
      Buffer.from(
        `POST /v1.45/volumes/create HTTP/1.1\r\nHost: docker\r\nContent-Length: ${Buffer.byteLength(volReqBody)}\r\n\r\n${volReqBody}`,
        'utf8',
      ),
    ),
    null,
  );
  assert.match(rVol.blockedReason ?? '', /DriverOpts/i);

  // 2. HostConfig.Mounts[].VolumeOptions.DriverConfig blocked (inline bind-mount escape)
  const inlineDriverCfg = rewriteDockerCreatePayload(
    JSON.stringify({
      Image: 'alpine',
      HostConfig: {
        Mounts: [
          {
            Type: 'volume',
            Target: '/host',
            VolumeOptions: {
              DriverConfig: {
                Name: 'local',
                Options: { type: 'none', o: 'bind', device: '/' },
              },
            },
          },
        ],
      },
    }),
    ctx,
  );
  assert.equal(inlineDriverCfg.blocked, true);
  assert.match(inlineDriverCfg.blockReason ?? '', /DriverConfig/i);

  // npipe mount type also blocked
  const npipeMount = rewriteDockerCreatePayload(
    JSON.stringify({
      Image: 'alpine',
      HostConfig: {
        Mounts: [{ Type: 'npipe', Source: '\\\\.\\pipe\\docker_engine', Target: '\\\\.\\pipe\\docker_engine' }],
      },
    }),
    ctx,
  );
  assert.equal(npipeMount.blocked, true);

  // 3. SecurityOpt: systempaths=unconfined and custom seccomp= JSON blocked; no-new-privileges & seccomp=default allowed
  const badSecOpts = [
    ['systempaths=unconfined'],
    ['systempaths:unconfined'],
    ['seccomp={"defaultAction":"SCMP_ACT_ALLOW"}'],
    ['seccomp:/etc/seccomp-allow-all.json'],
    ['seccomp=unconfined'],
    ['apparmor=unconfined'],
    ['label=disable'],
  ];
  for (const secOpt of badSecOpts) {
    const res = rewriteDockerCreatePayload(
      JSON.stringify({ Image: 'alpine', HostConfig: { SecurityOpt: secOpt } }),
      ctx,
    );
    assert.equal(res.blocked, true, `Expected SecurityOpt ${JSON.stringify(secOpt)} to be blocked`);
  }
  const safeSecOpt = rewriteDockerCreatePayload(
    JSON.stringify({
      Image: 'alpine',
      HostConfig: { SecurityOpt: ['no-new-privileges:true', 'seccomp=default'] },
    }),
    ctx,
  );
  assert.equal(safeSecOpt.blocked, undefined);

  // 4. /services/* and /plugins/* endpoints blocked
  for (const path of ['/v1.45/services/create', '/services', '/v1.45/plugins/pull', '/plugins/evil/enable']) {
    const r = new DockerRequestPathRewriter(() => ctx);
    assert.equal(
      r.push(Buffer.from(`POST ${path} HTTP/1.1\r\nHost: docker\r\nContent-Length: 2\r\n\r\n{}`, 'latin1')),
      null,
      `Expected ${path} to be blocked`,
    );
    assert.match(r.blockedReason ?? '', /services|plugins/i);
  }

  // 5. POST /containers/{id}/exec with Privileged: true (and duplicate key variant) blocked; non-privileged allowed
  assert.equal(
    validateDockerExecCreatePayload(JSON.stringify({ Cmd: ['id'], Privileged: true })).blocked,
    true,
  );
  assert.equal(
    validateDockerExecCreatePayload('{"Cmd":["id"],"privileged":false,"Privileged":true}').blocked,
    true,
  );
  assert.equal(
    validateDockerExecCreatePayload(JSON.stringify({ Cmd: ['id'], Privileged: false })).blocked,
    undefined,
  );

  const privExecBody = JSON.stringify({ Cmd: ['sh'], Privileged: true });
  const rExec = new DockerRequestPathRewriter(() => ctx);
  assert.equal(
    rExec.push(
      Buffer.from(
        `POST /v1.45/containers/c123/exec HTTP/1.1\r\nHost: docker\r\nContent-Length: ${Buffer.byteLength(privExecBody)}\r\n\r\n${privExecBody}`,
        'utf8',
      ),
    ),
    null,
  );
  assert.match(rExec.blockedReason ?? '', /Privileged exec/i);

  const safeExecBody = JSON.stringify({ Cmd: ['ls'], Privileged: false });
  const rSafeExec = new DockerRequestPathRewriter(() => ctx);
  const safeExecOut = rSafeExec.push(
    Buffer.from(
      `POST /v1.45/containers/c123/exec HTTP/1.1\r\nHost: docker\r\nContent-Length: ${Buffer.byteLength(safeExecBody)}\r\n\r\n${safeExecBody}`,
      'utf8',
    ),
  );
  assert.ok(safeExecOut);
});

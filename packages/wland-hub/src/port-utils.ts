import { createServer } from 'node:net';

export function isLocalPortAvailable(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', () => {
      resolve(false);
    });
    srv.listen(port, host, () => {
      srv.close(() => resolve(true));
    });
  });
}

function pickEphemeralLocalPort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', (err) => reject(err));
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('Failed to allocate ephemeral local port'));
      });
    });
  });
}

/**
 * Pick `preferredPort` if available on `host` and not in `exclude`.
 * Otherwise scan sequentially up to `maxOffsets`, finally falling back to an OS ephemeral port.
 */
export async function findAvailableLocalPort(
  preferredPort: number,
  options?: { host?: string; exclude?: ReadonlySet<number>; maxOffsets?: number },
): Promise<number> {
  const host = options?.host ?? '127.0.0.1';
  const exclude = options?.exclude;
  const maxOffsets = options?.maxOffsets ?? 120;

  for (let offset = 0; offset <= maxOffsets; offset += 1) {
    const candidate = preferredPort + offset;
    if (candidate <= 1024 || candidate > 65535) continue;
    if (exclude?.has(candidate)) continue;
    if (await isLocalPortAvailable(candidate, host)) {
      return candidate;
    }
  }

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const port = await pickEphemeralLocalPort(host);
    if (!exclude?.has(port)) {
      return port;
    }
  }
  return pickEphemeralLocalPort(host);
}

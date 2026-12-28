# `@hi0/share-worker` — Cloudflare Public Share Edge for Hi0 Artifacts

Dual-surface public hosting for Hi0 Artifacts powered by **Cloudflare Workers + R2 + D1**:

- **Human visitors** (`https://<slug>.hi0.app/`): play interactive 3D games, tools, and dashboards on isolated wildcard origins with OpenGraph social card previews, immutable global `/__hi0_libs/*`, and a collapsible `Built with Hi0` / `Copy for Agent` badge.
- **AI Agents** (`Accept: text/markdown` or `https://<slug>.hi0.app/agent.md`): receive scrubbed Markdown reference documents with `X-Markdown-Tokens` and `Content-Signal: ai-train=no, search=yes, ai-input=yes`.
- **Zero egress bills**: R2 serves shared frontend libraries and artifact bundles with `$0` outbound bandwidth fees.

> **Security**: Public shares run on the dedicated `*.hi0.app` artifact domain, cleanly isolated from the official product website and installer distribution domain (`hi0.dev` / `dl.hi0.dev`), so untrusted user-generated pages cannot impact the main site or client downloads.

## 5-Minute Deployment with Cloudflare CLI (`cf`)

1. **Install & sign in to Cloudflare CLI (`cf`)**:
   ```bash
   npm install -g cf
   cf auth login
   ```

2. **Create R2 bucket & D1 database**:
   ```bash
   cf r2 buckets create --name hi0-artifacts
   cf d1 database create --name hi0-share-meta
   cf d1 migrations apply hi0-share-meta --remote
   ```

3. **Create `packages/share-worker/cloudflare.config.ts`** (using your dedicated share domain):
   ```ts
   import { bindings, defineConfig, triggers } from 'cf/config';
   import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

   export default defineConfig({
     worker: {
       name: 'hi0-share-worker',
       compatibilityDate: '2026-12-27',
       entrypoint,
       observability: {
         enabled: true,
         traces: { enabled: true },
       },
       env: {
         ARTIFACTS_BUCKET: bindings.r2({ bucketName: 'hi0-artifacts' }),
         SHARE_DB: bindings.d1({ name: 'hi0-share-meta' }),
         SHARE_ROOT_DOMAIN: bindings.text('hi0.app'),
         HI0_HOME_URL: bindings.text('https://hi0.dev'),
         LIBS_VERSION: bindings.text('v1'),
         ADMIN_SECRET: bindings.secret(),
       },
       triggers: [
         triggers.fetch({ pattern: 'hi0.app/*' }),
         triggers.fetch({ pattern: '*.hi0.app/*' }),
       ],
     },
   });
   ```

4. **Deploy Worker, configure secret, and upload shared libraries once**:
   ```bash
   cd packages/share-worker
   npx wrangler secret put ADMIN_SECRET --name hi0-share-worker
   cf deploy
   HI0_SHARE_ENDPOINT=https://hi0.app HI0_SHARE_ADMIN_SECRET="<your-secret>" pnpm --filter @hi0/share-worker sync-libs
   ```

5. **Configure wildcard DNS in Cloudflare**:
   - Add proxied `AAAA` record for `@` (`hi0.app`) → `100::`
   - Add proxied `AAAA` record for `*` (`*.hi0.app`) → `100::`

6. **Point Hi0 Desktop Hub to your deployed share edge**:
   - Hi0 Desktop Hub defaults to `https://hi0.app` automatically (override with `HI0_SHARE_ENDPOINT` if self-hosting).

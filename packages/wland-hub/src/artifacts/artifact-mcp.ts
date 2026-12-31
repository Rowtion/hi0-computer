import type { FxAgentHostTool, FxToolContext, FxToolResult } from '@hi0/managed-agent';
import type { McpToolName, ToolResponse } from '@hi0/protocol';
import type { McpToolSchemaDescriptor } from '../mcp-runtime.js';
import type { ArtifactService } from './artifact-service.js';
import { HI0_ARTIFACT_LIBS_PREFIX } from './artifact-libs.js';
import type { ArtifactCheckAction } from './artifact-check.js';
import type { ArtifactDbBatchOp, ArtifactDbFilter, ArtifactDbQuery } from './artifact-db.js';
import type { ArtifactFileEdit, ArtifactFileSpec, ArtifactCapabilities } from './artifact-store.js';

const ARTIFACT_MCP_TOOL_NAMES = [
  'hi0_artifact_publish',
  'hi0_artifact_read',
  'hi0_artifact_check',
  'hi0_artifact_data',
] as const;

export type ArtifactMcpToolName = (typeof ARTIFACT_MCP_TOOL_NAMES)[number];

export const ARTIFACT_MCP_TOOL_DEFINITIONS: readonly McpToolSchemaDescriptor[] = [
  {
    name: 'hi0_artifact_publish',
    description:
      'Publish or update a versioned interactive Hi0 Artifact (HTML5/React TSX/3D/charts/diagrams/micro-app) directly onto Hi0’s Spatial Canvas & Outputs Gallery — works even without starting the Linux VM. Supports offline zero-CDN libraries under `/__hi0_libs/` (react.js, react-dom.js, jsx.js, tailwind.js, lucide.js, recharts.js, chart.js, d3.js, three.js, mermaid.js, pele.js, katex.js, marked.js, papaparse.js, lodash.js, grid.js, fonts.css, importmap.json), standalone `tsx` React components, incremental `edits` patches, and runtime `capabilities` (`db`, `assets`, `sample`, `downloads`, `artifact`, `comments`, `backend`). Pass `id` to add a new immutable version (with optional `baseVersion` lock).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing artifact ID to update with a new version; omit to create a new artifact.' },
        baseVersion: { type: 'number', description: 'Optional optimistic concurrency version check.' },
        title: { type: 'string', description: 'Human-readable title in the user language.' },
        description: { type: 'string', description: 'Short description.' },
        label: { type: 'string', description: 'Version change note (e.g. "Added dark mode").' },
        icon: { type: 'string', description: 'Optional icon name (chart, document, presentation, table, cube).' },
        folder: { type: 'string', description: 'Optional folder grouping.' },
        pinned: { type: 'boolean' },
        html: { type: 'string', description: 'Complete HTML5 document for index.html.' },
        tsx: { type: 'string', description: 'Standalone React .tsx/.jsx default-exported component (auto-compiled & wrapped offline with React 18 + Tailwind v3.4 + Lucide, while retaining App.tsx for clean edits & diffs).' },
        reference: {
          type: 'string',
          description:
            'Optional Markdown reference brief for AI agents (stored as agent.md): TL;DR, structured core data/tables, verified source URLs, methodology & remix notes. Automatically served via Accept: text/markdown & /agent.md and embedded in exports (synthesized automatically if omitted).',
        },
        filePath: { type: 'string', description: 'Optional workspace/linked file path (.html or .tsx/.jsx) to publish as index.html.' },
        dirPath: { type: 'string', description: 'Optional workspace/linked directory path containing a built multi-file web/3D/WebGPU app (root index.html + JS/ESM/WGSL/GLB/WASM/audio/textures, up to 512 files).' },
        files: {
          type: 'object',
          description: 'Supporting relative files map: path -> string | {text} | {base64} | {fromPath} | {artifact, path, version?} | null (delete).',
        },
        edits: {
          type: 'array',
          description: 'Targeted search-and-replace edits against the previous version.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              oldText: { type: 'string' },
              newText: { type: 'string' },
              replaceAll: { type: 'boolean' },
            },
            required: ['oldText', 'newText'],
          },
        },
        capabilities: {
          type: 'object',
          description: 'Runtime capabilities: { db?: {}, assets?: {}, sample?: {}, downloads?: true, artifact?: {}, comments?: {}, backend?: { entry: "server.py", runtime?: "python"|"node", idleSleepSec?: 180 } }.',
        },
        openOnStage: { type: 'boolean', description: 'Showcase on Spatial Canvas immediately (defaults to true).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hi0_artifact_read',
    description:
      'Inspect Hi0 Artifacts: list artifacts, read metadata/versions/source files/open comments, or fetch the on-demand Runtime Capabilities & Offline Libraries Guide (`guide: true` or capability names).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Artifact ID to inspect. Omit with `list: true` or `guide`.' },
        version: { type: 'number', description: 'Optional specific version number.' },
        path: { type: 'string', description: 'Optional specific relative file path to read (defaults to index.html when `includeSource: true`).' },
        includeSource: { type: 'boolean', description: 'Include file source text.' },
        includeReference: { type: 'boolean', description: 'Include the Dual-Surface agent.md Markdown reference brief.' },
        includeComments: { type: 'boolean', description: 'Include owner/agent comment threads.' },
        list: { type: 'boolean', description: 'List artifacts in the current Space.' },
        query: { type: 'string', description: 'Search filter when listing.' },
        guide: {
          description: 'Pass `true` or an array of capability names (`["db","sample","assets","downloads","backend","libs"]`) to retrieve exact runtime API docs.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hi0_artifact_check',
    description:
      'Verify a published Hi0 Artifact: static HTML/ref/capability checks + live real-Chromium headless CDP rendering across viewports (`widths`), `theme` (`light`|`dark`), console/exception/network/broken-image/overflow diagnostics, optional interactive `actions` (`eval`/`click`/`type`/`wait`), and optional PNG `captureScreenshot`.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Artifact ID to verify.' },
        version: { type: 'number', description: 'Optional version number (defaults to latest).' },
        mode: { type: 'string', enum: ['verify', 'preview'], description: '"verify" = static only; "preview" (default) = static + real Chromium CDP.' },
        widths: {
          type: 'array',
          items: { type: 'number' },
          description: 'Viewport widths to test (e.g. [1280, 420]).',
        },
        theme: { type: 'string', enum: ['light', 'dark'] },
        captureScreenshot: { type: 'boolean', description: 'Attach rendered PNG screenshot(s) for visual inspection.' },
        captureFrames: { type: 'number', description: 'Optional number of sequential frames (1-4) to capture for verifying animated 3D/WebGL/WebGPU/canvas renders.' },
        frameDelayMs: { type: 'number', description: 'Milliseconds between sequential captured frames (default 250, range 60-2000).' },
        actions: {
          type: 'array',
          description: 'Optional interactive steps executed in real Chromium before final diagnostics/screenshot.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['eval', 'click', 'type', 'wait'] },
              selector: { type: 'string' },
              expression: { type: 'string' },
              text: { type: 'string' },
              ms: { type: 'number' },
            },
            required: ['type'],
          },
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'hi0_artifact_data',
    description:
      'Read, seed, query, batch-write, or delete documents in an Artifact’s persistent SQLite database (`db` capability) so real data lives outside the HTML.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Artifact ID.' },
        op: {
          type: 'string',
          enum: ['get', 'list', 'query', 'set', 'update', 'add', 'delete', 'batch', 'stats'],
          description: 'Database operation.',
        },
        path: { type: 'string', description: 'Document path (even segments, e.g. "items/a").' },
        collection: { type: 'string', description: 'Collection path (odd segments, e.g. "items").' },
        data: { type: 'object', description: 'JSON object payload for set/update/add.' },
        where: { type: 'array', description: 'Filter list [{ field, op, value }] for query.' },
        orderBy: { type: 'string' },
        desc: { type: 'boolean' },
        limit: { type: 'number' },
        startAfter: { type: 'string' },
        ifVersion: { type: 'number' },
        ops: { type: 'array', description: 'Batch operations for op="batch".' },
      },
      required: ['id', 'op'],
      additionalProperties: false,
    },
  },
];

function getArtifactCapabilityGuide(requested?: unknown): string {
  const topics = Array.isArray(requested)
    ? requested.map((x) => String(x).toLowerCase())
    : [];
  const wantAll = topics.length === 0 || topics.includes('all');
  const include = (name: string) => wantAll || topics.includes(name);

  const sections: string[] = [
    `Hi0 Artifact Runtime Guide (dual-alias: \`window.hi0.use(cap)\` and \`window.claude.use(cap)\`, Contract 0.2.110 compatible).`,
    `Declare needed capabilities in \`hi0_artifact_publish({ capabilities: { ... } })\`, then in the page: \`const db = await hi0.use("db")\` (returns null when undeclared or in read-only LAN share). Theme is mirrored to \`document.documentElement.dataset.theme\` ("light" | "dark").`,
  ];

  if (include('libs')) {
    sections.push(
      `[Offline Libraries under ${HI0_ARTIFACT_LIBS_PREFIX} — zero internet required]\n` +
        `- Dedicated Secure Context: every artifact runs on its own isolated loopback origin \`http://<id>.a.localhost:<port>/a/<id>/\` with WebGPU, WebGL2, Pointer Lock, Web Workers, AudioWorklet, WASM ('wasm-unsafe-eval'), and relative ES modules unlocked.\n` +
        `- Multi-file builds: use \`dirPath\` in \`hi0_artifact_publish\` to publish an entire built Vite/esbuild/3D directory (HTML/JS/ESM/WGSL/GLSL/GLB/GLTF/WASM/HDR/KTX2/audio/textures, up to 512 files).\n` +
        `- React + TSX: react.js (18.3), react-dom.js, jsx.js (Sucrase auto-runs <script type="text/tsx"> + window.LucideReact), tailwind.js (Twind v3.4 incl. 950 palette), lucide.js\n` +
        `- Charts & Viz: recharts.js (2.15), chart.js (4.5), d3.js (7.9), three.js (r188), three-addons.js (RoomEnvironment, EffectComposer, RenderPass, UnrealBloomPass, OutputPass, RoundedBoxGeometry, OrbitControls, PointerLockControls, GLTFLoader, mergeGeometries), mermaid.js (11.17), pele.js (1.13)\n` +
        `- Docs & Data: marked.js (15, XSS-guarded), katex.js + katex.css, papaparse.js, lodash.js, grid.js + grid.css, fonts.css (Inter / DM Sans / Space Grotesk)\n` +
        `- ESM modules: importmap.json + esm-{react,react-dom,lucide-react,recharts,chart,d3,three,three-addons,mermaid,pele,marked,katex,papaparse,lodash}.mjs\n` +
        `- High-craft 3D realism standard: NEVER deliver boxy Minecraft-style cubes when the user asks for realistic/detailed 3D. Use \`PMREMGenerator\` + \`RoomEnvironment\` (or procedural HDR sky dome) for real metallic/roughness PBR reflections, \`ACESFilmicToneMapping\` + \`EffectComposer\` (\`RenderPass\` + \`UnrealBloomPass\` + \`OutputPass\`), \`RoundedBoxGeometry\` / \`CylinderGeometry\` / \`LatheGeometry\` / \`ExtrudeGeometry\` / \`TubeGeometry\` (or GLB meshes built via Python/Blender) for detailed silhouettes, high-res procedural albedo + normal + roughness CanvasTextures, atmospheric fog + rim lighting + particle depth, and judge your \`hi0_artifact_check\` screenshots brutally (do NOT self-praise crude primitives; iterate v2 for visual polish).`,
    );
  }
  if (include('db')) {
    sections.push(
      `[db — persistent per-artifact SQLite document store]\n` +
        `Declare {"db": {}}. Even paths = docs ("notes/n1"), odd = collections ("notes").\n` +
        `  const db = await hi0.use("db");\n` +
        `  await db.doc("notes/n1").set({ title: "Hi", count: 1 });\n` +
        `  await db.doc("notes/n1").update({ count: db.FieldValue.increment(1), updatedAt: db.FieldValue.serverTimestamp() });\n` +
        `  const qs = await db.collection("notes").where("count", ">=", 1).orderBy("updatedAt", "desc").limit(50).get();\n` +
        `  const off = db.collection("notes").onSnapshot((snap) => render(snap.docs));\n` +
        `  await db.runTransaction(async (tx) => { const s = await tx.get(ref); tx.update(ref, { ... }); });`,
    );
  }
  if (include('assets')) {
    sections.push(
      `[assets — per-artifact binary blobs at /_blob/<id>]\n` +
        `Declare {"assets": {}}. Supports PNG/JPEG/WebP/GIF/SVG(sanitized)/PDF/MP4/WebM/MP3/WAV/CSV/JSON/Markdown (up to 20 MiB each).\n` +
        `  const assets = await hi0.use("assets");\n` +
        `  const { id, url } = await assets.upload(fileOrBlob, { type: "image/png" }); // url = "/_blob/" + id`,
    );
  }
  if (include('sample')) {
    sections.push(
      `[sample — embedded streaming AI inference via Hi0’s configured model provider]\n` +
        `Declare {"sample": {}}.\n` +
        `  const sample = await hi0.use("sample");\n` +
        `  const res = await sample("Summarize: " + text, { modelTier: "default", onText: ({ text }) => out.textContent = text });\n` +
        `  const obj = await sample.json("Return JSON {items:[]} for: " + text);`,
    );
  }
  if (include('downloads')) {
    sections.push(
      `[downloads — export generated files]\n` +
        `Declare {"downloads": true}.\n` +
        `  const dl = await hi0.use("downloads");\n` +
        `  await dl.save({ filename: "report.csv", data: csvTextOrBlob });`,
    );
  }
  if (include('backend')) {
    sections.push(
      `[backend — Hi0 exclusive headless Scale-to-Zero Linux VM backend (Python/Node/FFmpeg/Blender/DuckDB)]\n` +
        `Declare {"backend": {"entry": "server.py", "runtime": "python", "idleSleepSec": 180}} and include "server.py" in files.\n` +
        `Your server listens on 127.0.0.1:$PORT inside the isolated Linux VM. Frontend calls:\n` +
        `  const backend = await hi0.use("backend");\n` +
        `  const res = await backend.fetch("/process", { method: "POST", body: JSON.stringify(payload) });`,
    );
  }
  return sections.join('\n\n');
}

export async function executeArtifactMcpTool(
  service: ArtifactService,
  toolName: ArtifactMcpToolName,
  rawArgs: Record<string, unknown>,
  caller: { agentName: string; sessionId?: string },
): Promise<{ ok: boolean; data?: unknown; error?: string; images?: Array<{ mimeType: string; data: string }> }> {
  if (toolName === 'hi0_artifact_publish') {
    try {
      const result = await service.publish({
        id: typeof rawArgs.id === 'string' ? rawArgs.id : undefined,
        baseVersion: typeof rawArgs.baseVersion === 'number' ? rawArgs.baseVersion : undefined,
        title: typeof rawArgs.title === 'string' ? rawArgs.title : undefined,
        description: typeof rawArgs.description === 'string' ? rawArgs.description : undefined,
        label: typeof rawArgs.label === 'string' ? rawArgs.label : undefined,
        icon: typeof rawArgs.icon === 'string' ? rawArgs.icon : undefined,
        folder: typeof rawArgs.folder === 'string' ? rawArgs.folder : undefined,
        pinned: typeof rawArgs.pinned === 'boolean' ? rawArgs.pinned : undefined,
        html: typeof rawArgs.html === 'string' ? rawArgs.html : undefined,
        tsx: typeof rawArgs.tsx === 'string' ? rawArgs.tsx : undefined,
        reference: typeof rawArgs.reference === 'string' ? rawArgs.reference : undefined,
        pageFromPath: typeof rawArgs.filePath === 'string' ? rawArgs.filePath : undefined,
        dirPath: typeof rawArgs.dirPath === 'string' ? rawArgs.dirPath : undefined,
        files:
          rawArgs.files && typeof rawArgs.files === 'object' && !Array.isArray(rawArgs.files)
            ? (rawArgs.files as Record<string, ArtifactFileSpec>)
            : undefined,
        edits: Array.isArray(rawArgs.edits) ? (rawArgs.edits as ArtifactFileEdit[]) : undefined,
        capabilities:
          rawArgs.capabilities !== undefined
            ? (rawArgs.capabilities as ArtifactCapabilities | null)
            : undefined,
        agent: caller.agentName,
        openOnStage: rawArgs.openOnStage !== false,
        sessionId: caller.sessionId,
      });
      return {
        ok: true,
        data: {
          id: result.artifact.id,
          title: result.artifact.title,
          version: result.version.n,
          url: result.previewUrl,
          referenceUrl: service.getReferenceUrl(result.artifact.id),
          hasReference: Boolean(result.version.hasReference),
          files: ['index.html', ...result.version.files],
          capabilities: Object.keys(result.version.capabilities ?? {}),
          openOnStage: result.openedOnStage,
          ...(result.shas ? { shas: result.shas } : {}),
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (toolName === 'hi0_artifact_read') {
    if (rawArgs.guide) {
      return { ok: true, data: { guide: getArtifactCapabilityGuide(rawArgs.guide) } };
    }
    if (rawArgs.list || !rawArgs.id) {
      const items = await service.listAsync({
        query: typeof rawArgs.query === 'string' ? rawArgs.query : undefined,
      });
      return {
        ok: true,
        data: {
          count: items.length,
          artifacts: items.map((a) => ({
            id: a.id,
            title: a.title,
            latestVersion: a.versions[a.versions.length - 1]?.n ?? 0,
            updatedAt: a.updatedAt,
            pinned: Boolean(a.pinned),
            folder: a.folder,
            url: service.getPreviewUrl(a.id),
          })),
        },
      };
    }
    const id = String(rawArgs.id);
    const meta = await service.store.getAsync(id);
    if (!meta) return { ok: false, error: `Artifact "${id}" not found.` };
    const ver = service.store.getVersion(
      meta,
      typeof rawArgs.version === 'number' ? rawArgs.version : undefined,
    );
    if (!ver) return { ok: false, error: 'Artifact version not found.' };

    const [resolvedRef, assetList] = await Promise.all([
      service.getAgentReferenceAsync(id, ver.n, meta),
      service.assets.listAsync(id),
    ]);
    const out: Record<string, unknown> = {
      id: meta.id,
      title: meta.title,
      description: meta.description,
      version: ver.n,
      versions: meta.versions,
      url: service.getPreviewUrl(id, ver.n),
      referenceUrl: service.getReferenceUrl(id, ver.n),
      hasReference: Boolean(ver.hasReference),
      ...(resolvedRef ? { referenceTokens: resolvedRef.tokens } : {}),
      capabilities: ver.capabilities ?? {},
      dbStats: service.db.stats(id),
      assetsCount: assetList.usage.files,
    };

    if (rawArgs.includeReference && resolvedRef) {
      out.reference = {
        markdown: resolvedRef.markdown,
        explicit: resolvedRef.explicit,
        tokens: resolvedRef.tokens,
      };
    }

    if (rawArgs.includeSource || typeof rawArgs.path === 'string') {
      const targetPath = typeof rawArgs.path === 'string' ? rawArgs.path : 'index.html';
      if (targetPath.toLowerCase() === 'agent.md' && resolvedRef) {
        out.file = { path: 'agent.md', content: resolvedRef.markdown };
      } else {
        const read = await service.store.readVersionFileAsync(id, ver.n, targetPath, meta);
        if (!read.ok) return { ok: false, error: read.error };
        out.file = { path: targetPath, content: read.data.toString('utf8') };
      }
    }
    if (rawArgs.includeComments) {
      // Strictly exclude untrusted visitor comments from agent read path!
      out.comments = await service.comments.listAsync(id, { includeVisitors: false });
    }
    return { ok: true, data: out };
  }

  if (toolName === 'hi0_artifact_check') {
    const id = typeof rawArgs.id === 'string' ? rawArgs.id.trim() : '';
    if (!id) return { ok: false, error: 'id is required.' };
    const report = await service.check({
      id,
      version: typeof rawArgs.version === 'number' ? rawArgs.version : undefined,
      mode: rawArgs.mode === 'verify' ? 'verify' : 'preview',
      widths: Array.isArray(rawArgs.widths)
        ? rawArgs.widths.filter((n): n is number => typeof n === 'number')
        : undefined,
      theme: rawArgs.theme === 'light' || rawArgs.theme === 'dark' ? rawArgs.theme : undefined,
      captureScreenshot: Boolean(rawArgs.captureScreenshot),
      captureFrames: typeof rawArgs.captureFrames === 'number' ? rawArgs.captureFrames : undefined,
      frameDelayMs: typeof rawArgs.frameDelayMs === 'number' ? rawArgs.frameDelayMs : undefined,
      actions: Array.isArray(rawArgs.actions) ? (rawArgs.actions as ArtifactCheckAction[]) : undefined,
    });

    const images: Array<{ mimeType: string; data: string }> = [];
    const cleanedPreviews = report.previews?.map((p) => {
      const mimeType = p.screenshotMimeType ?? 'image/png';
      if (p.screenshotBase64) {
        images.push({ mimeType, data: p.screenshotBase64 });
      }
      if (Array.isArray(p.extraScreenshotsBase64)) {
        for (const frameB64 of p.extraScreenshotsBase64) {
          if (frameB64) images.push({ mimeType, data: frameB64 });
        }
      }
      const { screenshotBase64: _omit, extraScreenshotsBase64: _omitFrames, ...rest } = p;
      return rest;
    });

    return {
      ok: report.ok,
      data: {
        ...report,
        ...(cleanedPreviews ? { previews: cleanedPreviews } : {}),
        ...(images.length > 0
          ? {
              screenshotsAttached: images.length,
              visualReviewGuidance:
                'Critique the attached screenshot(s) harshly before shipping: check silhouette craft (avoid crude boxy cubes in 3D scenes), PBR lighting/reflections/atmosphere, typography contrast, HUD framing, and visual balance. If the result looks rudimentary or unfinished, iterate with a v2 polish pass instead of praising a rough draft.',
            }
          : {}),
      },
      ...(images.length > 0 ? { images } : {}),
    };
  }

  if (toolName === 'hi0_artifact_data') {
    const id = typeof rawArgs.id === 'string' ? rawArgs.id.trim() : '';
    const op = typeof rawArgs.op === 'string' ? rawArgs.op.trim() : '';
    if (!id || !service.store.get(id)) {
      return { ok: false, error: `Artifact "${id}" not found.` };
    }
    try {
      switch (op) {
        case 'stats':
          return { ok: true, data: service.db.stats(id) };
        case 'get':
          return { ok: true, data: { doc: service.db.get(id, String(rawArgs.path ?? '')) } };
        case 'list':
          return {
            ok: true,
            data: {
              docs: service.db.listAll(
                id,
                typeof rawArgs.limit === 'number' ? rawArgs.limit : 200,
              ),
            },
          };
        case 'query':
          return {
            ok: true,
            data: service.db.query(id, {
              collection: String(rawArgs.collection ?? ''),
              where: Array.isArray(rawArgs.where) ? (rawArgs.where as ArtifactDbFilter[]) : undefined,
              orderBy: typeof rawArgs.orderBy === 'string' ? rawArgs.orderBy : undefined,
              desc: Boolean(rawArgs.desc),
              limit: typeof rawArgs.limit === 'number' ? rawArgs.limit : undefined,
              startAfter: typeof rawArgs.startAfter === 'string' ? rawArgs.startAfter : undefined,
            } as ArtifactDbQuery),
          };
        case 'set':
          return {
            ok: true,
            data: {
              doc: service.db.set(
                id,
                String(rawArgs.path ?? ''),
                rawArgs.data as Record<string, unknown>,
                typeof rawArgs.ifVersion === 'number' ? rawArgs.ifVersion : undefined,
              ),
            },
          };
        case 'update':
          return {
            ok: true,
            data: {
              doc: service.db.update(
                id,
                String(rawArgs.path ?? ''),
                rawArgs.data as Record<string, unknown>,
                typeof rawArgs.ifVersion === 'number' ? rawArgs.ifVersion : undefined,
              ),
            },
          };
        case 'add':
          return {
            ok: true,
            data: {
              doc: service.db.add(
                id,
                String(rawArgs.collection ?? ''),
                rawArgs.data as Record<string, unknown>,
              ),
            },
          };
        case 'delete':
          return {
            ok: true,
            data: service.db.delete(
              id,
              String(rawArgs.path ?? ''),
              typeof rawArgs.ifVersion === 'number' ? rawArgs.ifVersion : undefined,
            ),
          };
        case 'batch':
          return {
            ok: true,
            data: service.db.batch(
              id,
              Array.isArray(rawArgs.ops) ? (rawArgs.ops as ArtifactDbBatchOp[]) : [],
            ),
          };
        default:
          return { ok: false, error: `Unknown db op "${op}".` };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  return { ok: false, error: `Unknown artifact tool "${toolName}".` };
}

export interface CreateArtifactAgentToolsDeps {
  runMcpTool: (
    tool: McpToolName,
    input: Record<string, unknown>,
    meta?: {
      client?: string;
      sessionId?: string;
      trustedInternalAdmin?: boolean;
      signal?: AbortSignal;
    },
  ) => Promise<ToolResponse<unknown>>;
  convertResult: (
    toolName: string,
    rawResult: ToolResponse<unknown>,
    options?: { workspaceDir?: string; spillId?: string },
  ) => string | FxToolResult | Promise<string | FxToolResult>;
  getWorkspaceDir: () => string | undefined;
}

const ARTIFACT_DATA_READ_OPS = new Set(['get', 'list', 'query', 'stats']);

/**
 * Exposes the 4 unified `hi0_artifact_*` tools plus the read-only `hi0_artifact_data_read`
 * host tool to the built-in `libfx` Managed Agent using the exact same `runMcpTool` pipeline
 * as external MCP clients.
 */
export function createArtifactAgentTools(
  deps: CreateArtifactAgentToolsDeps,
): FxAgentHostTool[] {
  const resolveSessionId = (context: FxToolContext): string => {
    if (
      context.context &&
      typeof context.context === 'object' &&
      !Array.isArray(context.context) &&
      typeof (context.context as Record<string, unknown>).hi0SessionId === 'string'
    ) {
      const raw = ((context.context as Record<string, unknown>).hi0SessionId as string).trim();
      if (raw) return raw;
    }
    return context.sessionId;
  };

  const baseTools = ARTIFACT_MCP_TOOL_DEFINITIONS.map((def): FxAgentHostTool => {
    const toolName = def.name as ArtifactMcpToolName;
    const isReadOnly = toolName === 'hi0_artifact_read' || toolName === 'hi0_artifact_check';
    return {
      name: toolName,
      description: def.description,
      inputSchema: def.inputSchema,
      idempotent: isReadOnly,
      writes: !isReadOnly,
      execute: async (rawInput, context) => {
        const input =
          rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
            ? (rawInput as Record<string, unknown>)
            : {};
        const hi0SessionId = resolveSessionId(context);
        const rawRes = await deps.runMcpTool(toolName, input, {
          client: 'hi0-builtin',
          sessionId: hi0SessionId,
          trustedInternalAdmin: true,
          signal: context.signal,
        });
        return await deps.convertResult(toolName, rawRes, {
          workspaceDir: deps.getWorkspaceDir(),
          spillId: `${toolName}_${context.executionId || Date.now().toString(36)}`,
        });
      },
    };
  });

  const artifactDataReadTool: FxAgentHostTool = {
    name: 'hi0_artifact_data_read',
    description:
      'Read or query documents and stats from an Artifact’s persistent SQLite database (`db` capability) in parallel (`get`, `list`, `query`, `stats`). Use hi0_artifact_data for mutating operations (`set`, `update`, `add`, `delete`, `batch`).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Artifact ID.' },
        op: {
          type: 'string',
          enum: ['get', 'list', 'query', 'stats'],
          description: 'Read-only database operation.',
        },
        path: { type: 'string', description: 'Document path (even segments, e.g. "items/a").' },
        collection: { type: 'string', description: 'Collection path (odd segments, e.g. "items").' },
        where: { type: 'array', description: 'Filter list [{ field, op, value }] for query.' },
        orderBy: { type: 'string' },
        desc: { type: 'boolean' },
        limit: { type: 'number' },
        startAfter: { type: 'string' },
      },
      required: ['id', 'op'],
      additionalProperties: false,
    },
    idempotent: true,
    writes: false,
    execute: async (rawInput, context) => {
      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
          ? (rawInput as Record<string, unknown>)
          : {};
      const op = typeof input.op === 'string' ? input.op.trim() : '';
      const spillId = `hi0_artifact_data_read_${context.executionId || Date.now().toString(36)}`;
      if (!ARTIFACT_DATA_READ_OPS.has(op)) {
        const errRes: ToolResponse<unknown> = {
          ok: false,
          epoch: 0,
          controlState: 'AGENT_CONTROL',
          error: {
            code: 'ACTION_BLOCKED',
            message: `Operation "${op || '(missing)'}" is not allowed on hi0_artifact_data_read (allowed: get, list, query, stats). Use hi0_artifact_data for mutating operations.`,
          },
          disposition: { delivery: 'not_delivered', retry: 'safe' },
        };
        return await deps.convertResult('hi0_artifact_data_read', errRes, {
          workspaceDir: deps.getWorkspaceDir(),
          spillId,
        });
      }
      const hi0SessionId = resolveSessionId(context);
      const rawRes = await deps.runMcpTool(
        'hi0_artifact_data',
        { ...input, op },
        {
          client: 'hi0-builtin',
          sessionId: hi0SessionId,
          trustedInternalAdmin: true,
          signal: context.signal,
        },
      );
      return await deps.convertResult('hi0_artifact_data_read', rawRes, {
        workspaceDir: deps.getWorkspaceDir(),
        spillId,
      });
    },
  };

  return [...baseTools, artifactDataReadTool];
}

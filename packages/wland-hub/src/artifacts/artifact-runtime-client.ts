import type { ArtifactCapabilities } from './artifact-store.js';

export interface ArtifactRuntimeInjectConfig {
  artifactId: string;
  version: number;
  apiBase: string;
  pageToken: string;
  capabilities: ArtifactCapabilities;
  theme: 'dark' | 'light';
  readOnlyShare?: boolean;
}

/**
 * Generates the self-contained `<script data-hi0-runtime>` injected into navigated Artifact HTML
 * documents right after `<head>`.
 *
 * Exposes frozen dual-alias `window.hi0` AND `window.claude` (Contract 0.2.110 compatible subset
 * + Hi0 `backend` capability + theme sync + DOM element annotation picker).
 */
function buildArtifactRuntimeInjectionHtml(config: ArtifactRuntimeInjectConfig): string {
  const safeCfg = JSON.stringify({
    id: config.artifactId,
    version: config.version,
    apiBase: config.apiBase,
    token: config.readOnlyShare ? '' : config.pageToken,
    caps: Object.keys(config.capabilities || {}),
    hasBackend: Boolean(config.capabilities && 'backend' in config.capabilities),
    theme: config.theme,
    readOnly: Boolean(config.readOnlyShare),
  }).replace(/</g, '\\u003c');

  const scriptBody = `
;(function () {
  var CFG = ${safeCfg};
  if (typeof document !== "undefined" && document.documentElement) {
    var initTheme = document.documentElement.dataset.theme || CFG.theme || "dark";
    document.documentElement.dataset.theme = initTheme;
    if (!document.documentElement.style.colorScheme) {
      document.documentElement.style.colorScheme = initTheme;
    }
  }

  function makeErr(code, message, extra) {
    var e = new Error(message || code);
    e.code = code || "unknown_error";
    if (extra && typeof extra === "object") {
      for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) e[k] = extra[k];
    }
    return e;
  }

  function hasCap(name) {
    if (CFG.readOnly) return false;
    if (name === "permissions") return true;
    if (name === "self" && CFG.caps.indexOf("artifact") >= 0) return true;
    if (name === "artifact" && CFG.caps.indexOf("self") >= 0) return true;
    return CFG.caps.indexOf(name) >= 0;
  }

  function apiPost(endpoint, payload, signal) {
    return fetch(CFG.apiBase + endpoint, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify(Object.assign({ t: CFG.token }, payload || {})),
      signal: signal
    }).then(function (res) {
      return res.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (_) {}
        if (!res.ok) {
          var code = (data && data.code) || (res.status === 429 ? "rate_limited" : res.status === 403 ? "not_granted" : res.status === 409 ? "conflict" : "upstream_error");
          throw makeErr(code, (data && (data.message || data.error)) || ("HTTP " + res.status), data || undefined);
        }
        return data;
      });
    });
  }

  // Live events stream (SSE with automatic reconnect) for db.onSnapshot + hot version reload
  var dbListeners = new Set();
  var versionListeners = new Set();
  var evtSource = null;
  function ensureEventsStream() {
    if (CFG.readOnly || evtSource || typeof EventSource === "undefined") return;
    if (!CFG.token) return;
    try {
      var es = new EventSource(CFG.apiBase + "/events?t=" + encodeURIComponent(CFG.token) + "&v=" + CFG.version);
      evtSource = es;
      es.onmessage = function (ev) {
        try {
          var msg = JSON.parse(ev.data);
          if (msg && msg.db) {
            dbListeners.forEach(function (fn) { try { fn(); } catch (_) {} });
          }
          if (msg && typeof msg.version === "number" && msg.version > CFG.version) {
            versionListeners.forEach(function (fn) { try { fn(msg.version); } catch (_) {} });
            try {
              window.parent.postMessage({ type: "hi0-artifact-version-updated", artifactId: CFG.id, version: msg.version }, "*");
            } catch (_) {}
          }
        } catch (_) {}
      };
      es.onerror = function () {
        if (evtSource === es) {
          try { es.close(); } catch (_) {}
          evtSource = null;
          setTimeout(function () {
            if (dbListeners.size > 0 || versionListeners.size > 0) ensureEventsStream();
          }, 2000);
        }
      };
    } catch (_) {}
  }

  function buildDbCap() {
    var FieldValue = Object.freeze({
      increment: function (delta) { return { __hi0Op: "increment", delta: Number(delta || 0) }; },
      arrayUnion: function () { return { __hi0Op: "arrayUnion", elements: Array.prototype.slice.call(arguments) }; },
      arrayRemove: function () { return { __hi0Op: "arrayRemove", elements: Array.prototype.slice.call(arguments) }; },
      serverTimestamp: function () { return { __hi0Op: "serverTimestamp" }; },
      deleteField: function () { return { __hi0Op: "deleteField", __delete__: true }; }
    });

    function wrapDocSnap(raw, fallbackPath) {
      var exists = Boolean(raw && raw.path);
      var path = exists ? raw.path : fallbackPath;
      var segs = String(path || "").split("/");
      return Object.freeze({
        exists: exists,
        id: exists ? raw.id : (segs[segs.length - 1] || ""),
        path: path,
        version: exists ? raw.version : 0,
        updatedAt: exists ? raw.updatedAt : 0,
        metadata: Object.freeze({ hasPendingWrites: false }),
        data: function () { return exists ? JSON.parse(JSON.stringify(raw.data)) : undefined; }
      });
    }

    function makeDocRef(docPath) {
      var clean = String(docPath || "").replace(/^\\/+|\\/+$/g, "");
      var segs = clean.split("/");
      var ref = {
        id: segs[segs.length - 1] || "",
        path: clean,
        get: function () {
          return apiPost("/db", { op: "get", path: clean }).then(function (res) {
            return wrapDocSnap(res && res.doc, clean);
          });
        },
        set: function (data, opts) {
          return apiPost("/db", { op: "set", path: clean, data: data, ifVersion: opts && opts.ifVersion }).then(function (res) {
            return wrapDocSnap(res && res.doc, clean);
          });
        },
        update: function (data, opts) {
          return apiPost("/db", { op: "update", path: clean, data: data, ifVersion: opts && opts.ifVersion }).then(function (res) {
            return wrapDocSnap(res && res.doc, clean);
          });
        },
        delete: function (opts) {
          return apiPost("/db", { op: "delete", path: clean, ifVersion: opts && opts.ifVersion }).then(function (res) {
            return { deleted: Boolean(res && res.deleted) };
          });
        },
        onSnapshot: function (onNext, onError) {
          var active = true;
          var run = function () {
            if (!active) return;
            ref.get().then(function (snap) { if (active) onNext(snap); }, function (err) { if (active && onError) onError(err); });
          };
          dbListeners.add(run);
          ensureEventsStream();
          run();
          return function () { active = false; dbListeners.delete(run); };
        }
      };
      return Object.freeze(ref);
    }

    function makeQuery(colPath, filters, orderByField, desc, limitVal, startAfterVal) {
      var q = {
        path: colPath,
        where: function (field, op, value) {
          return makeQuery(colPath, filters.concat([{ field: field, op: op, value: value }]), orderByField, desc, limitVal, startAfterVal);
        },
        orderBy: function (field, direction) {
          return makeQuery(colPath, filters, field, String(direction || "asc").toLowerCase() === "desc", limitVal, startAfterVal);
        },
        limit: function (n) {
          return makeQuery(colPath, filters, orderByField, desc, Number(n), startAfterVal);
        },
        startAfter: function (cursorOrSnap) {
          var cur = typeof cursorOrSnap === "string" ? cursorOrSnap : (cursorOrSnap && (cursorOrSnap.path || cursorOrSnap.id));
          return makeQuery(colPath, filters, orderByField, desc, limitVal, cur);
        },
        get: function () {
          return apiPost("/db", {
            op: "query",
            collection: colPath,
            where: filters,
            orderBy: orderByField,
            desc: desc,
            limit: limitVal,
            startAfter: startAfterVal
          }).then(function (res) {
            var docs = ((res && res.docs) || []).map(function (d) { return wrapDocSnap(d, d.path); });
            return Object.freeze({
              docs: docs,
              size: docs.length,
              empty: docs.length === 0,
              nextCursor: res && res.nextCursor,
              forEach: function (cb) { docs.forEach(cb); }
            });
          });
        },
        count: function () {
          return apiPost("/db", { op: "count", collection: colPath, where: filters }).then(function (res) {
            return Number((res && res.count) || 0);
          });
        },
        onSnapshot: function (onNext, onError) {
          var active = true;
          var run = function () {
            if (!active) return;
            q.get().then(function (qs) { if (active) onNext(qs); }, function (err) { if (active && onError) onError(err); });
          };
          dbListeners.add(run);
          ensureEventsStream();
          run();
          return function () { active = false; dbListeners.delete(run); };
        }
      };
      return Object.freeze(q);
    }

    function makeCollectionRef(colPath) {
      var clean = String(colPath || "").replace(/^\\/+|\\/+$/g, "");
      var baseQ = makeQuery(clean, [], undefined, false, undefined, undefined);
      return Object.freeze(Object.assign({}, baseQ, {
        doc: function (docId) {
          var id = docId || (Math.random().toString(36).slice(2) + Date.now().toString(36));
          return makeDocRef(clean + "/" + id);
        },
        add: function (data) {
          return apiPost("/db", { op: "add", collection: clean, data: data }).then(function (res) {
            return makeDocRef(res.doc.path);
          });
        }
      }));
    }

    var dbObj = {
      doc: makeDocRef,
      collection: makeCollectionRef,
      FieldValue: FieldValue,
      writeBatch: function () {
        var ops = [];
        return Object.freeze({
          set: function (ref, data) { ops.push({ op: "set", path: ref.path, data: data }); },
          update: function (ref, data) { ops.push({ op: "update", path: ref.path, data: data }); },
          delete: function (ref) { ops.push({ op: "delete", path: ref.path }); },
          commit: function () { return apiPost("/db", { op: "batch", ops: ops }); }
        });
      },
      runTransaction: function (fn) {
        var attempt = function (n) {
          var checks = [];
          var ops = [];
          var tx = {
            get: function (ref) {
              return ref.get().then(function (snap) {
                checks.push({ path: ref.path, exists: snap.exists, version: snap.version });
                return snap;
              });
            },
            set: function (ref, data) { ops.push({ op: "set", path: ref.path, data: data }); },
            update: function (ref, data) { ops.push({ op: "update", path: ref.path, data: data }); },
            delete: function (ref) { ops.push({ op: "delete", path: ref.path }); }
          };
          return Promise.resolve().then(function () { return fn(tx); }).then(function (result) {
            if (ops.length === 0) return result;
            return apiPost("/db", { op: "batch", ops: ops, readChecks: checks }).then(function () { return result; });
          }).catch(function (err) {
            if (err && err.code === "aborted" && n < 4) return attempt(n + 1);
            throw err;
          });
        };
        return attempt(0);
      }
    };
    return Object.freeze(dbObj);
  }

  function buildAssetsCap() {
    return Object.freeze({
      upload: function (blob, opts) {
        var type = (opts && opts.type) || (blob && blob.type) || "application/octet-stream";
        var url = CFG.apiBase + "/upload?t=" + encodeURIComponent(CFG.token) + "&type=" + encodeURIComponent(type);
        return fetch(url, {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: blob
        }).then(function (res) {
          return res.json().then(function (body) {
            if (!res.ok) throw makeErr((body && body.code) || "invalid_request", (body && body.error) || ("HTTP " + res.status));
            return body;
          });
        });
      },
      list: function () { return apiPost("/assets", { op: "list" }); },
      delete: function (idOrUrl) { return apiPost("/assets", { op: "delete", id: idOrUrl }); }
    });
  }

  function buildSampleCap() {
    var cache = new Map();
    function callSample(input, opts) {
      var o = opts || {};
      var cacheKey = o.cache === false ? null : JSON.stringify({ input: input, tier: o.modelTier || "default", json: Boolean(o.__json) });
      if (cacheKey && cache.has(cacheKey)) {
        var hit = cache.get(cacheKey);
        if (Date.now() - hit.at < 300000) return Promise.resolve(hit.val);
        cache.delete(cacheKey);
      }
      return fetch(CFG.apiBase + "/sample", {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({
          t: CFG.token,
          input: input,
          modelTier: o.modelTier || "default",
          system: o.system,
          json: Boolean(o.__json)
        }),
        signal: o.signal
      }).then(function (res) {
        if (!res.ok) {
          return res.json().catch(function () { return {}; }).then(function (err) {
            throw makeErr(err.code || "upstream_error", err.message || err.error || ("HTTP " + res.status));
          });
        }
        if (!res.body || typeof res.body.getReader !== "function") {
          return res.json();
        }
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buf = "";
        var fullText = "";
        var finalMeta = {};
        function pump() {
          return reader.read().then(function (chunk) {
            if (chunk.done) {
              var val = Object.assign({ text: fullText, truncated: false }, finalMeta);
              if (cacheKey && !val.truncated && fullText) cache.set(cacheKey, { at: Date.now(), val: val });
              return val;
            }
            buf += decoder.decode(chunk.value, { stream: true });
            var lines = buf.split("\\n");
            buf = lines.pop() || "";
            for (var i = 0; i < lines.length; i++) {
              var line = lines[i].trim();
              if (!line) continue;
              var ev = null;
              try { ev = JSON.parse(line); } catch (_) {}
              if (!ev) continue;
              if (typeof ev.delta === "string") {
                fullText += ev.delta;
                if (typeof o.onText === "function") o.onText({ text: fullText, delta: ev.delta });
              } else if (ev.end) {
                finalMeta = ev.end;
              } else if (ev.error) {
                throw makeErr(ev.error.code || "upstream_error", ev.error.message || "Sample failed");
              }
            }
            return pump();
          });
        }
        return pump();
      });
    }
    var fn = function (input, opts) { return callSample(input, opts); };
    fn.sample = fn;
    fn.json = function (input, opts) {
      return callSample(input, Object.assign({}, opts, { __json: true })).then(function (res) {
        var raw = String((res && res.text) || "").trim();
        var stripped = raw.replace(/^\\\`\\\`\\\`(?:json)?\\s*/i, "").replace(/\\\`\\\`\\\`\\s*$/, "").trim();
        try {
          return JSON.parse(stripped);
        } catch (err) {
          throw makeErr("invalid_json", "Model did not return valid JSON", { text: raw });
        }
      });
    };
    fn.limits = function () {
      return Promise.resolve({ maxPromptBytes: 256 * 1024, modelTiers: ["quick", "default", "complex"] });
    };
    return Object.freeze(fn);
  }

  function buildDownloadsCap() {
    return Object.freeze({
      save: function (opts) {
        var filename = String((opts && opts.filename) || "download.txt").replace(/[\\\\/\\x00-\\x1f]+/g, "_").slice(0, 200);
        var data = opts && opts.data;
        if (data === undefined || data === null) return Promise.reject(makeErr("bad_request", "Missing download data"));
        var blob = data instanceof Blob ? data : new Blob([data], { type: "application/octet-stream" });
        if (blob.size > 64 * 1024 * 1024) return Promise.reject(makeErr("too_large", "Download exceeds 64 MiB"));
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { a.remove(); URL.revokeObjectURL(url); }, 1000);
        return Promise.resolve({ status: "saved", filename: filename, sizeBytes: blob.size });
      }
    });
  }

  function buildArtifactCap() {
    return Object.freeze({
      publish: function (htmlOrFiles) {
        if (typeof htmlOrFiles === "string") {
          return apiPost("/publish", { html: htmlOrFiles, baseVersion: CFG.version });
        }
        return apiPost("/publish", { files: htmlOrFiles, baseVersion: CFG.version });
      }
    });
  }

  function buildBackendCap() {
    return Object.freeze({
      fetch: function (relPath, init) {
        var p = String(relPath || "/");
        if (p.charAt(0) !== "/") p = "/" + p;
        var opt = Object.assign({}, init || {});
        var headers = new Headers(opt.headers || {});
        headers.set("X-Hi0-Page-Token", CFG.token);
        opt.headers = headers;
        var sep = p.indexOf("?") >= 0 ? "&" : "?";
        return fetch(CFG.apiBase + "/backend" + p + sep + "t=" + encodeURIComponent(CFG.token), opt);
      }
    });
  }

  function buildPermissionsCap() {
    return Object.freeze({
      state: function (name) {
        return Promise.resolve(hasCap(name) ? "granted" : "unavailable");
      },
      request: function (names) {
        var out = {};
        (Array.isArray(names) ? names : [names]).forEach(function (n) {
          out[n] = hasCap(n) ? "granted" : "unavailable";
        });
        return Promise.resolve(out);
      }
    });
  }

  var memo = Object.create(null);
  function useCap(name) {
    var key = String(name || "").trim().toLowerCase();
    if (key === "self") key = "artifact";
    if (!hasCap(key)) return Promise.resolve(null);
    if (memo[key]) return Promise.resolve(memo[key]);
    var impl = null;
    if (key === "db") impl = buildDbCap();
    else if (key === "assets") impl = buildAssetsCap();
    else if (key === "sample") impl = buildSampleCap();
    else if (key === "downloads") impl = buildDownloadsCap();
    else if (key === "artifact") impl = buildArtifactCap();
    else if (key === "backend") impl = buildBackendCap();
    else if (key === "permissions") impl = buildPermissionsCap();
    if (impl) memo[key] = impl;
    return Promise.resolve(impl);
  }

  var hotObj = Object.freeze({
    data: null,
    version: CFG.version,
    onUpdate: function (fn) {
      versionListeners.add(fn);
      ensureEventsStream();
      return function () { versionListeners.delete(fn); };
    }
  });

  var apiRoot = {};
  Object.defineProperty(apiRoot, "use", { value: useCap, enumerable: true });
  Object.defineProperty(apiRoot, "hot", { value: hotObj, enumerable: false });
  Object.freeze(apiRoot);
  window.hi0 = apiRoot;
  window.claude = apiRoot;
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "hi0-artifact-ready", artifactId: CFG.id, version: CFG.version }, "*");
    }
  } catch (_) {}

  // Shell bridge: theme sync, QuickLook Escape, and DOM element annotation picker
  var annotateActive = false;
  var hoverBox = null;
  var cornerMarker = null;
  var statusRegion = null;
  var annotateToolbar = null;
  var regionToggleBtn = null;
  var annotateStyleEl = null;
  var dragStart = null;
  var regionMode = false;
  var regionFirstCorner = null;
  var kbTargets = [];
  var kbIndex = -1;
  var kbCursor = { x: 0, y: 0 };

  function ensureAnnotateStyles() {
    if (annotateStyleEl) return annotateStyleEl;
    var st = document.createElement("style");
    st.setAttribute("data-hi0-annotate-ui", "1");
    st.textContent = [
      "@media (forced-colors: active) {",
      "  [data-hi0-annotate-highlight='1'] { border-color: Highlight !important; outline-color: Canvas !important; box-shadow: none !important; }",
      "  [data-hi0-annotate-corner='1'] { border-color: Highlight !important; background: Highlight !important; }",
      "  [data-hi0-annotate-control='1'] button:focus-visible { outline: 2px solid Highlight !important; outline-offset: 2px !important; }",
      "}",
      "[data-hi0-annotate-control='1'] button:focus-visible { outline: 2px solid #ffffff; outline-offset: 2px; box-shadow: 0 0 0 4px #2563eb; }"
    ].join("\\n");
    (document.head || document.documentElement).appendChild(st);
    annotateStyleEl = st;
    return st;
  }

  function ensureHoverBox() {
    ensureAnnotateStyles();
    if (hoverBox) return hoverBox;
    var el = document.createElement("div");
    el.setAttribute("data-hi0-annotate-ui", "1");
    el.setAttribute("data-hi0-annotate-highlight", "1");
    el.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #2563eb;outline:2px solid #ffffff;outline-offset:1px;box-shadow:0 0 0 3px rgba(15,23,42,0.55);background:rgba(37,99,235,0.14);border-radius:6px;display:none;transition:all 60ms ease;box-sizing:border-box;";
    document.documentElement.appendChild(el);
    hoverBox = el;
    return el;
  }

  function ensureCornerMarker() {
    if (cornerMarker) return cornerMarker;
    var el = document.createElement("div");
    el.setAttribute("data-hi0-annotate-ui", "1");
    el.setAttribute("data-hi0-annotate-corner", "1");
    el.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;width:12px;height:12px;margin-left:-6px;margin-top:-6px;border-radius:999px;border:2px solid #ffffff;background:#2563eb;box-shadow:0 0 0 2px rgba(15,23,42,0.7);display:none;";
    document.documentElement.appendChild(el);
    cornerMarker = el;
    return el;
  }

  function hideCornerMarker() {
    if (cornerMarker) {
      cornerMarker.style.display = "none";
    }
  }

  function showCornerMarker(x, y) {
    var m = ensureCornerMarker();
    m.style.left = Math.round(x) + "px";
    m.style.top = Math.round(y) + "px";
    m.style.display = "block";
  }

  function ensureStatusRegion() {
    if (statusRegion) return statusRegion;
    var el = document.createElement("div");
    el.setAttribute("data-hi0-annotate-ui", "1");
    el.setAttribute("data-hi0-annotate-status", "1");
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.setAttribute("aria-atomic", "true");
    el.style.cssText = "position:fixed;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;pointer-events:none;";
    document.documentElement.appendChild(el);
    statusRegion = el;
    return el;
  }

  function announceStatus(message) {
    var text = String(message || "").trim();
    if (!text) return;
    var el = ensureStatusRegion();
    if (el.textContent === text) {
      el.textContent = "";
    }
    el.textContent = text;
  }

  function isAnnotateUiNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.getAttribute("data-hi0-annotate-ui")) return true;
    return Boolean(node.closest && node.closest("[data-hi0-annotate-ui='1']"));
  }

  function isAnnotateControlNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return Boolean(node.closest && node.closest("[data-hi0-annotate-control='1']"));
  }

  function updateRegionToggleUi() {
    if (!regionToggleBtn) return;
    regionToggleBtn.setAttribute("aria-pressed", regionMode ? "true" : "false");
    regionToggleBtn.textContent = regionMode ? "Region mode: ON (R)" : "Region box (R)";
    regionToggleBtn.style.background = regionMode ? "#2563eb" : "rgba(15,23,42,0.88)";
    regionToggleBtn.style.color = "#ffffff";
  }

  function ensureAnnotateToolbar() {
    ensureAnnotateStyles();
    if (annotateToolbar) return annotateToolbar;
    var bar = document.createElement("div");
    bar.setAttribute("data-hi0-annotate-ui", "1");
    bar.setAttribute("data-hi0-annotate-control", "1");
    bar.style.cssText = "position:fixed;top:10px;right:10px;z-index:2147483647;display:none;align-items:center;gap:6px;padding:4px 6px;border-radius:8px;background:rgba(15,23,42,0.86);color:#ffffff;border:1px solid rgba(255,255,255,0.24);box-shadow:0 4px 16px rgba(0,0,0,0.32);font:500 12px/1.2 system-ui,-apple-system,sans-serif;";
    var btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("data-hi0-annotate-ui", "1");
    btn.setAttribute("data-hi0-annotate-region-toggle", "1");
    btn.setAttribute("aria-pressed", "false");
    btn.style.cssText = "appearance:none;border:1px solid rgba(255,255,255,0.32);border-radius:6px;padding:4px 8px;background:rgba(15,23,42,0.88);color:#ffffff;font:inherit;cursor:pointer;";
    btn.textContent = "Region box (R)";
    btn.addEventListener("click", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      toggleRegionMode();
    });
    bar.appendChild(btn);
    document.documentElement.appendChild(bar);
    annotateToolbar = bar;
    regionToggleBtn = btn;
    return bar;
  }

  function computeSelector(el) {
    if (!el || el === document.body || el === document.documentElement) return "body";
    if (el.id && document.querySelectorAll("#" + CSS.escape(el.id)).length === 1) {
      return "#" + el.id;
    }
    var parts = [];
    var cur = el;
    for (var depth = 0; cur && cur.nodeType === 1 && cur !== document.body && depth < 6; depth++) {
      var tag = cur.tagName.toLowerCase();
      var siblings = cur.parentElement ? Array.prototype.filter.call(cur.parentElement.children, function (c) { return c.tagName === cur.tagName; }) : [];
      if (siblings.length > 1) {
        tag += ":nth-of-type(" + (siblings.indexOf(cur) + 1) + ")";
      }
      parts.unshift(tag);
      cur = cur.parentElement;
    }
    return parts.join(" > ") || "body";
  }

  var SKIP_TAGS = {
    SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, META: 1, LINK: 1, HEAD: 1, TITLE: 1,
    BR: 1, WBR: 1, TEMPLATE: 1, SLOT: 1, PARAM: 1, SOURCE: 1, TRACK: 1
  };
  var MEANINGFUL_TAGS = {
    A: 1, BUTTON: 1, INPUT: 1, TEXTAREA: 1, SELECT: 1, SUMMARY: 1, DETAILS: 1,
    LABEL: 1, IMG: 1, SVG: 1, CANVAS: 1, VIDEO: 1, AUDIO: 1, IFRAME: 1,
    H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, P: 1, LI: 1, TABLE: 1, TH: 1, TD: 1,
    BLOCKQUOTE: 1, PRE: 1, CODE: 1, FIGURE: 1, FIGCAPTION: 1, FORM: 1,
    NAV: 1, HEADER: 1, FOOTER: 1, MAIN: 1, SECTION: 1, ARTICLE: 1, ASIDE: 1
  };
  var MEANINGFUL_ROLES = {
    button: 1, link: 1, tab: 1, tabpanel: 1, menuitem: 1, checkbox: 1, radio: 1,
    switch: 1, slider: 1, combobox: 1, listbox: 1, option: 1, textbox: 1,
    searchbox: 1, dialog: 1, region: 1, heading: 1, img: 1, gridcell: 1
  };

  function hasDirectText(el) {
    if (!el || !el.childNodes) return false;
    for (var i = 0; i < el.childNodes.length; i++) {
      var n = el.childNodes[i];
      if (n.nodeType === 3 && String(n.nodeValue || "").trim().length > 0) {
        return true;
      }
    }
    return false;
  }

  function isElementVisible(el, vw, vh) {
    if (!el || el.nodeType !== 1 || SKIP_TAGS[el.tagName] || isAnnotateUiNode(el)) return false;
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
    var st = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (st) {
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
    }
    var r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    if (vw > 0 && vh > 0 && (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw)) return false;
    return true;
  }

  function isMeaningfulTarget(el) {
    if (MEANINGFUL_TAGS[el.tagName]) return true;
    var role = (el.getAttribute("role") || "").trim().toLowerCase();
    if (role && MEANINGFUL_ROLES[role]) return true;
    if (el.getAttribute("aria-label")) return true;
    var tabIdx = el.getAttribute("tabindex");
    if (tabIdx !== null && parseInt(tabIdx, 10) >= 0) return true;
    if (hasDirectText(el)) return true;
    if (!el.children || el.children.length === 0) return true;
    return false;
  }

  function collectAnnotatableTargets() {
    var root = document.body || document.documentElement;
    if (!root) return [];
    var vw = window.innerWidth || 0;
    var vh = window.innerHeight || 0;
    var all = root.querySelectorAll("*");
    var raw = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!isElementVisible(el, vw, vh)) continue;
      if (!isMeaningfulTarget(el)) continue;
      raw.push({ el: el, rect: el.getBoundingClientRect() });
    }
    var out = [];
    for (var j = 0; j < raw.length; j++) {
      var item = raw[j];
      var next = j + 1 < raw.length ? raw[j + 1] : null;
      if (
        next &&
        item.el.contains(next.el) &&
        Math.abs(item.rect.left - next.rect.left) < 2 &&
        Math.abs(item.rect.top - next.rect.top) < 2 &&
        Math.abs(item.rect.width - next.rect.width) < 2 &&
        Math.abs(item.rect.height - next.rect.height) < 2 &&
        !MEANINGFUL_TAGS[item.el.tagName]
      ) {
        continue;
      }
      out.push(item.el);
    }
    if (out.length === 0 && document.body && isElementVisible(document.body, vw, vh)) {
      out.push(document.body);
    }
    return out;
  }

  function describeTarget(el) {
    if (!el) return "region";
    var role = (el.getAttribute("role") || "").trim();
    var tag = el.tagName ? el.tagName.toLowerCase() : "element";
    var ariaLabel = (el.getAttribute("aria-label") || "").trim();
    var text = String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);
    var head = role || tag;
    var detail = ariaLabel || text || computeSelector(el);
    return detail ? (head + ": " + detail) : head;
  }

  function showBoxRect(left, top, width, height) {
    var box = ensureHoverBox();
    box.style.left = Math.round(left) + "px";
    box.style.top = Math.round(top) + "px";
    box.style.width = Math.max(2, Math.round(width)) + "px";
    box.style.height = Math.max(2, Math.round(height)) + "px";
    box.style.display = "block";
  }

  function highlightKeyboardTarget(index, announceHint) {
    if (!kbTargets.length) {
      kbTargets = collectAnnotatableTargets();
    }
    if (!kbTargets.length) return;
    var len = kbTargets.length;
    kbIndex = ((index % len) + len) % len;
    var el = kbTargets[kbIndex];
    if (!el || !el.isConnected) {
      kbTargets = collectAnnotatableTargets();
      if (!kbTargets.length) return;
      kbIndex = Math.min(kbIndex, kbTargets.length - 1);
      el = kbTargets[kbIndex];
    }
    if (el.scrollIntoView) {
      try { el.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (_) {}
    }
    var r = el.getBoundingClientRect();
    showBoxRect(r.left, r.top, r.width, r.height);
    kbCursor = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    var summary = describeTarget(el) + " (" + (kbIndex + 1) + " of " + kbTargets.length + ")";
    if (announceHint) {
      summary += ". Use Tab or arrow keys to move, Enter to pin, R for region box, Escape to exit.";
    }
    announceStatus(summary);
  }

  function updateRegionPreview(x, y) {
    if (!regionFirstCorner) {
      showCornerMarker(x, y);
      showBoxRect(x - 6, y - 6, 12, 12);
      return;
    }
    var bx = Math.min(regionFirstCorner.x, x);
    var by = Math.min(regionFirstCorner.y, y);
    var bw = Math.abs(x - regionFirstCorner.x);
    var bh = Math.abs(y - regionFirstCorner.y);
    showCornerMarker(regionFirstCorner.x, regionFirstCorner.y);
    showBoxRect(bx, by, Math.max(2, bw), Math.max(2, bh));
  }

  function placeRegionCorner(x, y) {
    var cx = Math.round(x);
    var cy = Math.round(y);
    if (!regionFirstCorner) {
      var target = document.elementFromPoint ? document.elementFromPoint(cx, cy) : null;
      if (isAnnotateUiNode(target)) target = null;
      regionFirstCorner = { x: cx, y: cy, target: target };
      kbCursor = { x: cx, y: cy };
      updateRegionPreview(cx, cy);
      announceStatus("First corner set at " + cx + ", " + cy + ". Click or move with arrow keys and press Enter for the opposite corner.");
      return;
    }
    var first = regionFirstCorner;
    regionFirstCorner = null;
    hideCornerMarker();
    var bx = Math.min(first.x, cx);
    var by = Math.min(first.y, cy);
    var bw = Math.max(1, Math.abs(cx - first.x));
    var bh = Math.max(1, Math.abs(cy - first.y));
    var midTarget = document.elementFromPoint ? document.elementFromPoint(bx + bw / 2, by + bh / 2) : null;
    if (isAnnotateUiNode(midTarget)) midTarget = null;
    var pickTarget = first.target || midTarget;
    finishAnnotatePick(pickTarget, cx, cy, { x: bx, y: by, w: bw, h: bh });
  }

  function toggleRegionMode(forceState) {
    regionMode = typeof forceState === "boolean" ? forceState : !regionMode;
    regionFirstCorner = null;
    hideCornerMarker();
    updateRegionToggleUi();
    if (regionMode) {
      var vw = window.innerWidth || 800;
      var vh = window.innerHeight || 600;
      if (!kbCursor.x && !kbCursor.y) {
        kbCursor = { x: Math.round(vw / 2), y: Math.round(vh / 2) };
      }
      updateRegionPreview(kbCursor.x, kbCursor.y);
      announceStatus("Region box mode enabled. Click once or press Enter to place the first corner, then click or press Enter for the opposite corner.");
    } else {
      if (kbTargets.length && kbIndex >= 0) {
        highlightKeyboardTarget(kbIndex, false);
      } else {
        hideHoverBox();
        announceStatus("Element selection mode enabled.");
      }
    }
  }

  function hideHoverBox() {
    if (hoverBox) {
      hoverBox.style.display = "none";
    }
  }

  function setAnnotateMode(on) {
    annotateActive = Boolean(on);
    document.documentElement.style.cursor = annotateActive ? "crosshair" : "";
    dragStart = null;
    regionMode = false;
    regionFirstCorner = null;
    hideCornerMarker();
    if (!annotateActive) {
      hideHoverBox();
      kbTargets = [];
      kbIndex = -1;
      if (annotateToolbar) {
        annotateToolbar.style.display = "none";
      }
      updateRegionToggleUi();
      return;
    }
    var bar = ensureAnnotateToolbar();
    bar.style.display = "flex";
    updateRegionToggleUi();
    ensureStatusRegion();
    kbTargets = collectAnnotatableTargets();
    kbIndex = -1;
    if (kbTargets.length > 0) {
      highlightKeyboardTarget(0, true);
    } else {
      announceStatus("Annotation mode active. Press R for region box mode or Escape to exit.");
    }
  }

  window.addEventListener("resize", hideHoverBox, { passive: true });
  window.addEventListener("scroll", hideHoverBox, { capture: true, passive: true });

  window.addEventListener("pointermove", function (e) {
    if (!annotateActive) return;
    if (isAnnotateControlNode(e.target)) return;
    if (dragStart) {
      var x = Math.min(dragStart.x, e.clientX);
      var y = Math.min(dragStart.y, e.clientY);
      var w = Math.abs(e.clientX - dragStart.x);
      var h = Math.abs(e.clientY - dragStart.y);
      showBoxRect(x, y, w, h);
      return;
    }
    if (regionMode) {
      kbCursor = { x: Math.round(e.clientX), y: Math.round(e.clientY) };
      updateRegionPreview(e.clientX, e.clientY);
      return;
    }
    var t = document.elementFromPoint(e.clientX, e.clientY);
    if (!t || isAnnotateUiNode(t)) return;
    var r = t.getBoundingClientRect();
    showBoxRect(r.left, r.top, r.width, r.height);
    var idx = kbTargets.indexOf(t);
    if (idx >= 0) kbIndex = idx;
  }, true);

  function finishAnnotatePick(target, x, y, box) {
    hideHoverBox();
    hideCornerMarker();
    var selector = computeSelector(target);
    var label = target ? (target.getAttribute("aria-label") || target.tagName.toLowerCase()) : "region";
    var quote = target ? String(target.innerText || target.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 220) : "";
    var anchor = box
      ? { selector: selector, x: box.x, y: box.y, w: box.w, h: box.h, label: label, quote: quote }
      : { selector: selector, x: x, y: y, label: label, quote: quote };
    announceStatus("Pinned annotation on " + (label || selector) + ".");
    setAnnotateMode(false);
    try {
      window.parent.postMessage({ type: "hi0-artifact-anchor-picked", artifactId: CFG.id, version: CFG.version, anchor: anchor }, "*");
    } catch (_) {}
  }

  window.addEventListener("mousedown", function (e) {
    if (!annotateActive || e.button !== 0) return;
    if (isAnnotateControlNode(e.target)) {
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }, true);

  var suppressNextClick = false;
  window.addEventListener("click", function (e) {
    if (isAnnotateControlNode(e.target)) {
      return;
    }
    if (suppressNextClick) {
      suppressNextClick = false;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      return;
    }
    if (!annotateActive) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    dragStart = null;
    if (regionMode) {
      placeRegionCorner(e.clientX || 0, e.clientY || 0);
      return;
    }
    var target = (e.target && e.target.nodeType === 1 && !isAnnotateUiNode(e.target))
      ? e.target
      : document.elementFromPoint(e.clientX, e.clientY);
    finishAnnotatePick(target, e.clientX || 0, e.clientY || 0, null);
  }, true);

  window.addEventListener("pointerdown", function (e) {
    if (!annotateActive || e.button !== 0) return;
    if (isAnnotateControlNode(e.target)) {
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    var target = document.elementFromPoint(e.clientX, e.clientY);
    if (isAnnotateUiNode(target)) target = null;
    dragStart = { x: e.clientX, y: e.clientY, target: target };
  }, true);

  window.addEventListener("pointerup", function (e) {
    if (!annotateActive || !dragStart) return;
    if (isAnnotateControlNode(e.target)) {
      dragStart = null;
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    suppressNextClick = true;
    window.setTimeout(function () { suppressNextClick = false; }, 120);
    var start = dragStart;
    dragStart = null;
    var dx = Math.abs(e.clientX - start.x);
    var dy = Math.abs(e.clientY - start.y);
    if (regionMode && dx < 12 && dy < 12) {
      placeRegionCorner(e.clientX, e.clientY);
      return;
    }
    var target = start.target || document.elementFromPoint(e.clientX, e.clientY);
    if (isAnnotateUiNode(target)) target = null;
    var box = dx >= 12 || dy >= 12
      ? { x: Math.min(start.x, e.clientX), y: Math.min(start.y, e.clientY), w: dx, h: dy }
      : null;
    finishAnnotatePick(target, e.clientX, e.clientY, box);
  }, true);

  window.addEventListener("keydown", function (e) {
    if (!annotateActive) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      setAnnotateMode(false);
      try { window.parent.postMessage({ type: "hi0-artifact-annotate-exited", artifactId: CFG.id }, "*"); } catch (_) {}
      return;
    }
    if ((e.key === "r" || e.key === "R") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      toggleRegionMode();
      return;
    }
    if (regionMode) {
      var step = e.shiftKey ? 40 : 12;
      var vw = window.innerWidth || 800;
      var vh = window.innerHeight || 600;
      if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (e.key === "ArrowUp") kbCursor.y = Math.max(0, kbCursor.y - step);
        else if (e.key === "ArrowDown") kbCursor.y = Math.min(vh, kbCursor.y + step);
        else if (e.key === "ArrowLeft") kbCursor.x = Math.max(0, kbCursor.x - step);
        else if (e.key === "ArrowRight") kbCursor.x = Math.min(vw, kbCursor.x + step);
        updateRegionPreview(kbCursor.x, kbCursor.y);
        if (regionFirstCorner) {
          var rw = Math.abs(kbCursor.x - regionFirstCorner.x);
          var rh = Math.abs(kbCursor.y - regionFirstCorner.y);
          announceStatus("Second corner " + kbCursor.x + ", " + kbCursor.y + ", region " + rw + " by " + rh + " pixels.");
        } else {
          announceStatus("First corner position " + kbCursor.x + ", " + kbCursor.y + ".");
        }
        return;
      }
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        placeRegionCorner(kbCursor.x, kbCursor.y);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }
      return;
    }
    if (e.key === "Tab" || e.key === "ArrowDown" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      var delta = (e.key === "ArrowUp" || e.key === "ArrowLeft" || (e.key === "Tab" && e.shiftKey)) ? -1 : 1;
      if (kbIndex < 0) {
        highlightKeyboardTarget(delta > 0 ? 0 : -1, false);
      } else {
        highlightKeyboardTarget(kbIndex + delta, false);
      }
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (!kbTargets.length) {
        kbTargets = collectAnnotatableTargets();
      }
      var picked = (kbIndex >= 0 && kbIndex < kbTargets.length) ? kbTargets[kbIndex] : kbTargets[0];
      if (picked) {
        var pr = picked.getBoundingClientRect();
        finishAnnotatePick(picked, Math.round(pr.left + pr.width / 2), Math.round(pr.top + pr.height / 2), null);
      }
      return;
    }
  }, true);

  window.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      if (annotateActive) {
        setAnnotateMode(false);
        try { window.parent.postMessage({ type: "hi0-artifact-annotate-exited", artifactId: CFG.id }, "*"); } catch (_) {}
        return;
      }
      if (!e.defaultPrevented && window.parent && window.parent !== window) {
        try { window.parent.postMessage({ type: "hi0-quicklook-escape" }, "*"); } catch (_) {}
      }
    }
  }, false);

  window.addEventListener("message", function (ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "hi0-theme" && (msg.theme === "light" || msg.theme === "dark")) {
      document.documentElement.dataset.theme = msg.theme;
      document.documentElement.style.colorScheme = msg.theme;
    } else if (msg.type === "hi0-annotate-mode") {
      setAnnotateMode(Boolean(msg.active));
    }
  });

  // Measure whether this Artifact is a compact single-card utility widget (e.g. Pomodoro timer,
  // calculator, mini-card) so the Workbench can size itself cleanly without huge black sidebars.
  var lastLayoutSig = "";
  function reportPreferredLayout() {
    if (!window.parent || window.parent === window || !document.body) return;
    try {
      var vw = window.innerWidth || 0;
      var vh = window.innerHeight || 0;
      if (vw < 620) return;
      var canvases = document.querySelectorAll("canvas");
      for (var c = 0; c < canvases.length; c++) {
        var cr = canvases[c].getBoundingClientRect();
        if (cr.width > 560 && cr.height > 260) {
          if (lastLayoutSig !== "wide") {
            lastLayoutSig = "wide";
            window.parent.postMessage({ type: "hi0-artifact-layout", artifactId: CFG.id, compact: false }, "*");
          }
          return;
        }
      }
      var root = document.body;
      var depth = 0;
      while (root && depth < 4) {
        var visKids = [];
        for (var i = 0; i < root.children.length; i++) {
          var child = root.children[i];
          if (!child || child.tagName === "SCRIPT" || child.tagName === "STYLE" || child.getAttribute("data-hi0-annotate-ui")) continue;
          var st = window.getComputedStyle(child);
          if (st.display === "none" || st.visibility === "hidden" || st.position === "fixed") continue;
          var r = child.getBoundingClientRect();
          if (r.width > 8 && r.height > 8) visKids.push({ el: child, rect: r });
        }
        if (visKids.length === 1 && visKids[0].rect.width >= vw * 0.85) {
          root = visKids[0].el;
          depth++;
          continue;
        }
        if (visKids.length === 0) return;
        var minL = Infinity, maxR = -Infinity, minT = Infinity, maxB = -Infinity;
        for (var k = 0; k < visKids.length; k++) {
          var kr = visKids[k].rect;
          if (kr.left < minL) minL = kr.left;
          if (kr.right > maxR) maxR = kr.right;
          if (kr.top < minT) minT = kr.top;
          if (kr.bottom > maxB) maxB = kr.bottom;
        }
        var cw = Math.round(maxR - minL);
        var ch = Math.round(maxB - minT);
        var isCompact = cw >= 240 && cw <= 560 && ch >= 140 && ch <= Math.max(820, vh);
        var sig = isCompact ? ("compact:" + Math.round(cw / 16) + "x" + Math.round(ch / 16)) : "wide";
        if (sig !== lastLayoutSig) {
          lastLayoutSig = sig;
          window.parent.postMessage(
            isCompact
              ? { type: "hi0-artifact-layout", artifactId: CFG.id, compact: true, contentWidth: cw, contentHeight: ch }
              : { type: "hi0-artifact-layout", artifactId: CFG.id, compact: false },
            "*",
          );
        }
        return;
      }
    } catch (_) {}
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      requestAnimationFrame(reportPreferredLayout);
      setTimeout(reportPreferredLayout, 320);
    }, { once: true });
  } else {
    requestAnimationFrame(reportPreferredLayout);
    setTimeout(reportPreferredLayout, 320);
  }
  window.addEventListener("load", function () {
    requestAnimationFrame(reportPreferredLayout);
  }, { once: true });
})();
`;

  return `<script data-hi0-runtime="1">${scriptBody}</script>`;
}

/**
 * Injects the runtime script right after `<head>` (falling back to `<html>` or document start).
 */
export function injectArtifactRuntime(html: string, config: ArtifactRuntimeInjectConfig): string {
  const tag = buildArtifactRuntimeInjectionHtml(config);
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${tag}`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${tag}</head>`);
  }
  return `${tag}\n${html}`;
}

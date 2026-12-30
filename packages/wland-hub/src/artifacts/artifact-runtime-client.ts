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
  var dragStart = null;

  function ensureHoverBox() {
    if (hoverBox) return hoverBox;
    var el = document.createElement("div");
    el.setAttribute("data-hi0-annotate-ui", "1");
    el.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #529bff;background:rgba(82,155,255,0.12);border-radius:6px;display:none;transition:all 60ms ease;";
    document.documentElement.appendChild(el);
    hoverBox = el;
    return el;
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

  function hideHoverBox() {
    if (hoverBox) {
      hoverBox.style.display = "none";
    }
  }

  function setAnnotateMode(on) {
    annotateActive = Boolean(on);
    document.documentElement.style.cursor = annotateActive ? "crosshair" : "";
    if (!annotateActive) {
      hideHoverBox();
      dragStart = null;
    }
  }

  window.addEventListener("resize", hideHoverBox, { passive: true });
  window.addEventListener("scroll", hideHoverBox, { capture: true, passive: true });

  window.addEventListener("pointermove", function (e) {
    if (!annotateActive) return;
    var box = ensureHoverBox();
    if (dragStart) {
      var x = Math.min(dragStart.x, e.clientX);
      var y = Math.min(dragStart.y, e.clientY);
      var w = Math.abs(e.clientX - dragStart.x);
      var h = Math.abs(e.clientY - dragStart.y);
      box.style.left = x + "px"; box.style.top = y + "px";
      box.style.width = w + "px"; box.style.height = h + "px";
      box.style.display = "block";
      return;
    }
    var t = document.elementFromPoint(e.clientX, e.clientY);
    if (!t || t.getAttribute("data-hi0-annotate-ui")) return;
    var r = t.getBoundingClientRect();
    box.style.left = r.left + "px"; box.style.top = r.top + "px";
    box.style.width = r.width + "px"; box.style.height = r.height + "px";
    box.style.display = "block";
  }, true);

  function finishAnnotatePick(target, x, y, box) {
    hideHoverBox();
    var selector = computeSelector(target);
    var label = target ? (target.getAttribute("aria-label") || target.tagName.toLowerCase()) : "region";
    var quote = target ? String(target.innerText || target.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 220) : "";
    var anchor = box
      ? { selector: selector, x: box.x, y: box.y, w: box.w, h: box.h, label: label, quote: quote }
      : { selector: selector, x: x, y: y, label: label, quote: quote };
    setAnnotateMode(false);
    try {
      window.parent.postMessage({ type: "hi0-artifact-anchor-picked", artifactId: CFG.id, version: CFG.version, anchor: anchor }, "*");
    } catch (_) {}
  }

  window.addEventListener("mousedown", function (e) {
    if (!annotateActive || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }, true);

  var suppressNextClick = false;
  window.addEventListener("click", function (e) {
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
    var target = (e.target && e.target.nodeType === 1 && !e.target.getAttribute("data-hi0-annotate-ui"))
      ? e.target
      : document.elementFromPoint(e.clientX, e.clientY);
    finishAnnotatePick(target, e.clientX || 0, e.clientY || 0, null);
  }, true);

  window.addEventListener("pointerdown", function (e) {
    if (!annotateActive || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    dragStart = { x: e.clientX, y: e.clientY, target: document.elementFromPoint(e.clientX, e.clientY) };
  }, true);

  window.addEventListener("pointerup", function (e) {
    if (!annotateActive || !dragStart) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    suppressNextClick = true;
    window.setTimeout(function () { suppressNextClick = false; }, 120);
    var start = dragStart;
    dragStart = null;
    var dx = Math.abs(e.clientX - start.x);
    var dy = Math.abs(e.clientY - start.y);
    var target = start.target || document.elementFromPoint(e.clientX, e.clientY);
    var box = dx >= 12 || dy >= 12
      ? { x: Math.min(start.x, e.clientX), y: Math.min(start.y, e.clientY), w: dx, h: dy }
      : null;
    finishAnnotatePick(target, e.clientX, e.clientY, box);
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
      document.documentElement.style.scrollbarWidth = "thin";
      document.documentElement.style.scrollbarColor =
        msg.theme === "dark"
          ? "rgba(255, 255, 255, 0.22) transparent"
          : "rgba(17, 19, 24, 0.22) transparent";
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

/**
 * Shell bridge snippet injected inside the Hi0 Artifact runtime IIFE.
 * Handles theme sync, QuickLook Escape, DOM element annotation picker, and compact layout detection,
 * always communicating with the parent frame via strict-origin `postToParent(...)` (never `"*"`).
 */
export const ARTIFACT_SHELL_BRIDGE_SCRIPT = `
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
    postToParent({ type: "hi0-artifact-anchor-picked", artifactId: CFG.id, version: lastSeenVersion, anchor: anchor });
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
        postToParent({ type: "hi0-artifact-annotate-exited", artifactId: CFG.id });
        return;
      }
      if (!e.defaultPrevented) postToParent({ type: "hi0-quicklook-escape" });
    }
  }, false);

  window.addEventListener("message", function (ev) {
    if (ev.source && window.parent && window.parent !== window && ev.source !== window.parent) return;
    if (ev.origin && !isAllowedParentOrigin(ev.origin)) return;
    if (ev.origin && isAllowedParentOrigin(ev.origin)) learnedParentOrigin = ev.origin;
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
            postToParent({ type: "hi0-artifact-layout", artifactId: CFG.id, compact: false });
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
          postToParent(
            isCompact
              ? { type: "hi0-artifact-layout", artifactId: CFG.id, compact: true, contentWidth: cw, contentHeight: ch }
              : { type: "hi0-artifact-layout", artifactId: CFG.id, compact: false },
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
`;

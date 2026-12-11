/**
 * ChameleonBG v2.0.9 — 3-Mode Background Rendering Engine, Conflict-Aware Style Registry,
 * Explicit Video State Machine & Ref-Counted Object URL Lifecycle (`renderer-engine.js`)
 *
 * Hardening improvements in v2.0.1:
 * 1. Conflict-Aware `OriginalStyleRegistry`:
 *    - Records `{ hadProperty, originalValue, originalPriority, appliedValue, appliedPriority }`
 *      for every modified inline property.
 *    - On reset/teardown, verifies whether the property is still in the state applied by ChameleonBG.
 *    - If the host website subsequently mutated that inline property, ChameleonBG preserves the
 *      website's new style rather than overwriting it, and records a diagnostic in `restorationConflicts`.
 * 2. Deterministic Per-Video State Machine & Operation Lock:
 *    - Tracks explicit states: `"unloaded" | "loading" | "active" | "paused" | "failed" | "disposed"`.
 *    - Coalesces concurrent restore requests via `inFlightLoadPromise` and guards against stale async
 *      completions reviving disposed layers via monotonic `opToken` checks.
 * 3. Owner-Tracked Object URL Registry:
 *    - Associates every `blob:` Object URL with explicit owner keys (`layer:<compId>`), revoking only
 *      when no active consumer references it, and making cleanup idempotent.
 * 4. Same-Origin Frame Layer Mounting:
 *    - Injects layer stylesheet into accessible same-origin iframe documents when mounting frame-scoped layers.
 */

(function (globalScope) {
  "use strict";

  const INJECTED_FRAME_CSS = `
    .chameleon-bg-layer-wrap {
      position: absolute !important;
      top: 0 !important; left: 0 !important; right: 0 !important; bottom: 0 !important;
      width: 100% !important; height: 100% !important;
      pointer-events: none !important; z-index: -1 !important;
      overflow: clip !important; border-radius: inherit !important;
      margin: 0 !important; padding: 0 !important; border: none !important; box-sizing: border-box !important;
    }
    .chameleon-bg-sticky-stage {
      position: sticky !important; top: 0 !important; left: 0 !important;
      width: 100% !important; height: 100% !important;
      pointer-events: none !important; overflow: hidden !important; border-radius: inherit !important;
      margin: 0 !important; padding: 0 !important; border: none !important; box-sizing: border-box !important;
    }
    .chameleon-bg-scroll-stage {
      position: absolute !important; top: 0 !important; left: 0 !important;
      width: 100% !important; height: 100% !important;
      pointer-events: none !important; overflow: hidden !important; border-radius: inherit !important;
      margin: 0 !important; padding: 0 !important; border: none !important; box-sizing: border-box !important;
    }
    .chameleon-bg-scroll-wrap {
      position: absolute !important; top: 0 !important; left: 0 !important;
      width: 100% !important; height: 100% !important;
      pointer-events: none !important; z-index: -1 !important; overflow: clip !important;
      margin: 0 !important; padding: 0 !important; border: none !important; box-sizing: border-box !important;
    }
    .chameleon-bg-layer-wrap[data-chameleon-mode="mode-a"] {
      position: fixed !important; top: 0 !important; left: 0 !important;
      width: 100vw !important; height: 100vh !important; border-radius: 0 !important;
    }
    .chameleon-bg-media, .chameleon-bg-tint {
      position: absolute !important; top: 0 !important; left: 0 !important;
      width: 100% !important; height: 100% !important;
      pointer-events: none !important; margin: 0 !important; padding: 0 !important; border: none !important;
    }
    html[data-chameleon-capturing="true"] [data-chameleon-owned="true"] {
      opacity: 0 !important; visibility: hidden !important;
    }
    [data-chameleon-text-contrast="dynamic-invert"] :is(h1, h2, h3, h4, h5, h6, p, span, li, label, dt, dd, blockquote, td, th, strong, em, small, figcaption, summary, button):not([data-chameleon-owned="true"]):not([data-chameleon-owned="true"] *):not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *):not(input):not(textarea):not(select):not(option):not(kbd):not(code):not(pre):not(pre *):not([contenteditable]:not([contenteditable="false"])):not([contenteditable]:not([contenteditable="false"]) *),
    [data-chameleon-text-contrast="dynamic-invert"] div:not([data-chameleon-owned="true"]):not([data-chameleon-owned="true"] *):not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *):not(:has([data-chameleon-opaque-surface])):not([contenteditable]:not([contenteditable="false"])):not([contenteditable]:not([contenteditable="false"]) *) {
      color: var(--chameleon-fg-primary, #f8fafc) !important;
      text-shadow: var(--chameleon-fg-shadow, 0 1px 2px rgba(2, 6, 23, 0.9), 0 0 8px rgba(2, 6, 23, 0.55)) !important;
    }
    [data-chameleon-text-contrast="dynamic-invert"] a:not([data-chameleon-owned="true"]):not([data-chameleon-owned="true"] *):not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *):not([role="button"]):not([role="button"] *) {
      color: var(--chameleon-fg-link, #93c5fd) !important;
      text-shadow: var(--chameleon-fg-shadow, 0 1px 2px rgba(2, 6, 23, 0.9), 0 0 8px rgba(2, 6, 23, 0.55)) !important;
    }
    [data-chameleon-text-contrast="dynamic-invert"] [data-chameleon-local-polarity="dark"]:not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *) {
      color: #0f172a !important;
      text-shadow: 0 1px 2px rgba(255, 255, 255, 0.92), 0 0 8px rgba(255, 255, 255, 0.65) !important;
    }
    [data-chameleon-text-contrast="dynamic-invert"] [data-chameleon-local-polarity="dark"][data-chameleon-local-busy="true"]:not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *) {
      text-shadow: 0 1px 2px rgba(255, 255, 255, 0.98), 0 0 6px rgba(255, 255, 255, 0.9), 0 0 14px rgba(255, 255, 255, 0.78) !important;
    }
    [data-chameleon-text-contrast="dynamic-invert"] a[data-chameleon-local-polarity="dark"]:not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *) {
      color: #1d4ed8 !important;
    }
    [data-chameleon-text-contrast="dynamic-invert"] [data-chameleon-local-polarity="light"]:not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *) {
      color: #f8fafc !important;
      text-shadow: 0 1px 3px rgba(2, 6, 23, 0.94), 0 0 9px rgba(2, 6, 23, 0.72) !important;
    }
    [data-chameleon-text-contrast="dynamic-invert"] [data-chameleon-local-polarity="light"][data-chameleon-local-busy="true"]:not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *) {
      text-shadow: 0 1px 3px rgba(2, 6, 23, 0.98), 0 0 8px rgba(2, 6, 23, 0.88), 0 0 16px rgba(2, 6, 23, 0.78) !important;
    }
    [data-chameleon-text-contrast="dynamic-invert"] a[data-chameleon-local-polarity="light"]:not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *) {
      color: #93c5fd !important;
    }
    [data-chameleon-text-contrast="pixel-invert"] :is(h1, h2, h3, h4, h5, h6, p, span, a, li, label, dt, dd, blockquote, td, th, strong, em, small, figcaption, summary, button):not([data-chameleon-owned="true"]):not([data-chameleon-owned="true"] *):not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *):not(input):not(textarea):not(select):not(option):not(kbd):not(code):not(pre):not(pre *):not([contenteditable]:not([contenteditable="false"])):not([contenteditable]:not([contenteditable="false"]) *) {
      color: #ffffff !important;
      mix-blend-mode: difference !important;
      text-shadow: none !important;
    }
    [data-chameleon-text-contrast="force-light"] :is(h1, h2, h3, h4, h5, h6, p, span, li, label, dt, dd, blockquote, td, th, strong, em, small, figcaption, summary, button):not([data-chameleon-owned="true"]):not([data-chameleon-owned="true"] *):not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *):not(input):not(textarea):not(select):not(option):not(kbd):not(code):not(pre):not(pre *):not([contenteditable]:not([contenteditable="false"])):not([contenteditable]:not([contenteditable="false"]) *),
    [data-chameleon-text-contrast="force-light"] div:not([data-chameleon-owned="true"]):not([data-chameleon-owned="true"] *):not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *):not(:has([data-chameleon-opaque-surface])):not([contenteditable]:not([contenteditable="false"])):not([contenteditable]:not([contenteditable="false"]) *) {
      color: #f8fafc !important;
      text-shadow: 0 1px 3px rgba(2, 6, 23, 0.92), 0 0 10px rgba(2, 6, 23, 0.62) !important;
    }
    [data-chameleon-text-contrast="force-light"] a:not([data-chameleon-owned="true"]):not([data-chameleon-owned="true"] *):not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *):not([role="button"]):not([role="button"] *) {
      color: #93c5fd !important;
      text-shadow: 0 1px 3px rgba(2, 6, 23, 0.92), 0 0 10px rgba(2, 6, 23, 0.62) !important;
    }
    [data-chameleon-text-contrast="auto-shadow"] :is(h1, h2, h3, h4, h5, h6, p, a, span, li, label, dt, dd, blockquote, td, th, strong, em, small, figcaption, summary):not([data-chameleon-owned="true"]):not([data-chameleon-owned="true"] *):not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *):not(input):not(textarea):not(select) {
      text-shadow: 0 1px 3px rgba(2, 6, 23, 0.88), 0 0 10px rgba(2, 6, 23, 0.55) !important;
    }
    [data-chameleon-text-contrast="light-halo"] :is(h1, h2, h3, h4, h5, h6, p, a, span, li, label, dt, dd, blockquote, td, th, strong, em, small, figcaption, summary):not([data-chameleon-owned="true"]):not([data-chameleon-owned="true"] *):not([data-chameleon-opaque-surface]):not([data-chameleon-opaque-surface] *):not(input):not(textarea):not(select) {
      text-shadow: 0 1px 3px rgba(255, 255, 255, 0.95), 0 0 10px rgba(255, 255, 255, 0.72) !important;
    }
    [data-chameleon-text-contrast] [data-chameleon-opaque-surface],
    [data-chameleon-text-contrast] [data-chameleon-opaque-surface] * {
      text-shadow: none !important;
    }
  `;

  // =========================================================================
  // WCAG 2.1 LUMINANCE, COMPOSITING & ADAPTIVE FOREGROUND PALETTE HELPERS
  // =========================================================================
  let colorProbeCtx = null;
  const cssColorParseCache = new Map();

  function parseCssColorViaCanvas(raw) {
    if (cssColorParseCache.has(raw)) {
      return cssColorParseCache.get(raw);
    }
    let parsed = null;
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      try {
        if (!colorProbeCtx) {
          const canvas = document.createElement("canvas");
          canvas.width = 1;
          canvas.height = 1;
          colorProbeCtx = canvas.getContext("2d", { willReadFrequently: true });
        }
        if (colorProbeCtx) {
          colorProbeCtx.fillStyle = "rgb(1, 2, 3)";
          colorProbeCtx.fillStyle = raw;
          const norm1 = colorProbeCtx.fillStyle;
          colorProbeCtx.fillStyle = "rgb(4, 5, 6)";
          colorProbeCtx.fillStyle = raw;
          const norm2 = colorProbeCtx.fillStyle;
          if (norm1 === norm2) {
            colorProbeCtx.clearRect(0, 0, 1, 1);
            colorProbeCtx.fillStyle = raw;
            colorProbeCtx.fillRect(0, 0, 1, 1);
            const px = colorProbeCtx.getImageData(0, 0, 1, 1).data;
            parsed = { r: px[0], g: px[1], b: px[2], a: px[3] / 255 };
          }
        }
      } catch (_) {
        parsed = null;
      }
    }
    if (cssColorParseCache.size >= 512) {
      const oldest = cssColorParseCache.keys().next().value;
      cssColorParseCache.delete(oldest);
    }
    cssColorParseCache.set(raw, parsed);
    return parsed;
  }

  function parseCssColorToRgba(colorStr) {
    if (!colorStr || typeof colorStr !== "string") return null;
    const raw = colorStr.trim().toLowerCase();
    if (!raw || raw === "transparent" || raw === "none" || raw === "inherit") return null;

    if (raw.startsWith("#")) {
      const hex = raw.slice(1);
      if (hex.length === 3 || hex.length === 4) {
        const r = parseInt(hex[0] + hex[0], 16);
        const g = parseInt(hex[1] + hex[1], 16);
        const b = parseInt(hex[2] + hex[2], 16);
        const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          return { r, g, b, a: Number.isFinite(a) ? a : 1 };
        }
      } else if (hex.length === 6 || hex.length === 8) {
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          return { r, g, b, a: Number.isFinite(a) ? a : 1 };
        }
      }
      return null;
    }

    const rgbMatch = raw.match(/^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:[\s,/]+([0-9.]+)(%?))?\s*\)$/);
    if (rgbMatch) {
      const r = Math.max(0, Math.min(255, parseFloat(rgbMatch[1])));
      const g = Math.max(0, Math.min(255, parseFloat(rgbMatch[2])));
      const b = Math.max(0, Math.min(255, parseFloat(rgbMatch[3])));
      let a = 1;
      if (rgbMatch[4] !== undefined) {
        a = parseFloat(rgbMatch[4]);
        if (rgbMatch[5] === "%") a /= 100;
        a = Math.max(0, Math.min(1, a));
      }
      return { r, g, b, a };
    }

    return parseCssColorViaCanvas(raw);
  }

  function computeRelativeLuminance(r, g, b) {
    const toLinear = (c) => {
      const s = Math.max(0, Math.min(255, Number(c) || 0)) / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
  }

  function computeContrastRatio(lumA, lumB) {
    const lighter = Math.max(Number(lumA) || 0, Number(lumB) || 0);
    const darker = Math.min(Number(lumA) || 0, Number(lumB) || 0);
    return (lighter + 0.05) / (darker + 0.05);
  }

  const LIGHT_FG_LUM = computeRelativeLuminance(248, 250, 252);
  const DARK_FG_LUM = computeRelativeLuminance(15, 23, 42);

  function extractGradientAverageRgb(gradientStr) {
    if (!gradientStr || typeof gradientStr !== "string") return null;
    const tokens = gradientStr.match(/#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)/g);
    if (!tokens || tokens.length === 0) return null;

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    const lums = [];
    for (const token of tokens) {
      const parsed = parseCssColorToRgba(token);
      if (!parsed) continue;
      sumR += parsed.r;
      sumG += parsed.g;
      sumB += parsed.b;
      lums.push(computeRelativeLuminance(parsed.r, parsed.g, parsed.b));
    }
    if (lums.length === 0) return null;

    const avgLum = lums.reduce((acc, v) => acc + v, 0) / lums.length;
    const meanSq = lums.reduce((acc, v) => acc + Math.pow(v - avgLum, 2), 0) / lums.length;
    return {
      r: sumR / lums.length,
      g: sumG / lums.length,
      b: sumB / lums.length,
      variance: Math.sqrt(meanSq)
    };
  }

  function compositeLayerEffectiveLuminance(rawSample, cfg = {}, baseRgb = null) {
    const sample = rawSample || { r: 96, g: 96, b: 112, variance: 0.12 };
    const base = baseRgb || { r: 248, g: 250, b: 252 };

    const bFactor = Math.max(0, Number(cfg.brightness ?? 100)) / 100;
    const cFactor = Math.max(0, Number(cfg.contrast ?? 100)) / 100;
    const adjustChannel = (v) => {
      let x = (Number(v) || 0) * bFactor;
      x = (x - 128) * cFactor + 128;
      return Math.max(0, Math.min(255, x));
    };

    const mR = adjustChannel(sample.r);
    const mG = adjustChannel(sample.g);
    const mB = adjustChannel(sample.b);

    const mediaOpacity = Math.min(100, Math.max(0, Number(cfg.opacity ?? 85))) / 100;
    let r = mR * mediaOpacity + base.r * (1 - mediaOpacity);
    let g = mG * mediaOpacity + base.g * (1 - mediaOpacity);
    let b = mB * mediaOpacity + base.b * (1 - mediaOpacity);

    const tintOpacity = Math.min(95, Math.max(0, Number(cfg.tintOpacity ?? 20))) / 100;
    const tint = parseCssColorToRgba(cfg.tintColor || "#0f172a") || { r: 15, g: 23, b: 42, a: 1 };
    const effectiveTintAlpha = tintOpacity * (tint.a ?? 1);
    r = tint.r * effectiveTintAlpha + r * (1 - effectiveTintAlpha);
    g = tint.g * effectiveTintAlpha + g * (1 - effectiveTintAlpha);
    b = tint.b * effectiveTintAlpha + b * (1 - effectiveTintAlpha);

    const effectiveVariance = Math.max(0, Number(sample.variance || 0)) * mediaOpacity * (1 - effectiveTintAlpha);
    return {
      r,
      g,
      b,
      luminance: computeRelativeLuminance(r, g, b),
      variance: effectiveVariance
    };
  }

  function selectAdaptiveForegroundPalette(effectiveLuminance, variance = 0, previousPolarity = null) {
    const lum = Math.max(0, Math.min(1, Number(effectiveLuminance) || 0));
    const busy = Number(variance) >= 0.08;

    let polarity;
    if (previousPolarity === "dark") {
      polarity = lum < 0.16 ? "light" : "dark";
    } else if (previousPolarity === "light") {
      polarity = lum > 0.23 ? "dark" : "light";
    } else {
      const lightContrast = computeContrastRatio(lum, LIGHT_FG_LUM);
      const darkContrast = computeContrastRatio(lum, DARK_FG_LUM);
      polarity = darkContrast >= lightContrast ? "dark" : "light";
    }

    if (polarity === "dark") {
      return {
        polarity: "dark",
        primary: "#0f172a",
        secondary: "#1e293b",
        link: "#1d4ed8",
        shadow: busy
          ? "0 1px 2px rgba(255, 255, 255, 0.96), 0 0 6px rgba(255, 255, 255, 0.85), 0 0 12px rgba(255, 255, 255, 0.68)"
          : "0 1px 2px rgba(255, 255, 255, 0.88), 0 0 8px rgba(255, 255, 255, 0.58)"
      };
    }

    return {
      polarity: "light",
      primary: "#f8fafc",
      secondary: "#e2e8f0",
      link: "#93c5fd",
      shadow: busy
        ? "0 1px 2px rgba(2, 6, 23, 0.94), 0 0 6px rgba(2, 6, 23, 0.78), 0 2px 12px rgba(2, 6, 23, 0.62)"
        : "0 1px 3px rgba(2, 6, 23, 0.82), 0 0 8px rgba(2, 6, 23, 0.45)"
    };
  }

  function createBackgroundRenderer(options = {}) {
    const doc = options.document || document;
    const win = options.window || window;
    const fetchMediaRecord = options.fetchMediaRecord;
    const onStatusChange = options.onStatusChange || (() => {});

    const originalStylesMap = new Map();
    const restorationConflicts = [];
    const activeLayers = new Map();
    const hostContainers = new Map();
    const urlToConsumers = new Map();
    const ownerToUrl = new Map();
    const componentResolutionStatus = new Map();
    const injectedFrameStyleDocs = new Set();

    let globalSettings = {
      extensionEnabled: true,
      ecoMode: true,
      maxConcurrentVideos: 2,
      respectReducedMotion: true,
      pauseAllBackgroundVideos: false
    };

    let audibleOwnerCompId = null;
    let unifiedSchedulerTimer = null;
    let sharedIntersectionObserver = null;
    let sharedResizeObserver = null;
    let visibilityListenerBound = false;
    let rebalancePromise = null;
    let rebalanceQueued = false;
    let applyRunToken = 0;

    const ALLOWED_FIT_MODES = new Set(["cover", "contain", "fill", "repeat", "none", "scale-down"]);

    function finiteNum(val, fallback) {
      const n = Number(val);
      return Number.isFinite(n) ? n : fallback;
    }

    function isReducedMotionPaused() {
      try {
        return Boolean(
          globalSettings.respectReducedMotion &&
          win &&
          typeof win.matchMedia === "function" &&
          win.matchMedia("(prefers-reduced-motion: reduce)")?.matches
        );
      } catch (_) {
        return false;
      }
    }

    function isSafeCssGradient(val) {
      if (typeof val !== "string") return false;
      const trimmed = val.trim();
      if (!trimmed || trimmed.length > 1000) return false;
      if (!/^(?:repeating-)?(?:linear|radial|conic)-gradient\(/i.test(trimmed)) return false;
      if (/(?:url\s*\(|expression\s*\(|javascript:|data:|@import|[;{}<>\\])/i.test(trimmed)) return false;
      return true;
    }

    const videoManagerApi = (typeof ChameleonVideoManager !== "undefined" ? ChameleonVideoManager : globalScope.ChameleonVideoManager);
    const videoPlaybackManager = videoManagerApi && typeof videoManagerApi.createVideoPlaybackManager === "function"
      ? videoManagerApi.createVideoPlaybackManager({
          document: doc,
          window: win,
          onStateChange: () => {
            try { onStatusChange(getDiagnostics()); } catch (_) {}
          }
        })
      : null;

    if (videoPlaybackManager) {
      const origYield = videoPlaybackManager.yieldAudioFocus.bind(videoPlaybackManager);
      videoPlaybackManager.yieldAudioFocus = (compId) => {
        if (!compId || audibleOwnerCompId === compId) {
          audibleOwnerCompId = null;
        }
        for (const [id, layer] of activeLayers.entries()) {
          if (layer.videoEl && (!compId || id === compId)) {
            layer.videoEl.muted = true;
          }
        }
        return origYield(compId);
      };
    }

    // =======================================================================
    // 1. CONFLICT-AWARE INLINE STYLE REGISTRY
    // =======================================================================
    function setRecordedInlineStyle(el, prop, value, priority = "", ownerCompId = "chameleon") {
      if (!el || !el.style) return;
      let propMap = originalStylesMap.get(el);
      if (!propMap) {
        propMap = new Map();
        originalStylesMap.set(el, propMap);
      }

      const currentVal = el.style.getPropertyValue(prop);
      const currentPrio = el.style.getPropertyPriority(prop);

      if (!propMap.has(prop)) {
        el.style.setProperty(prop, value, priority);
        const readBackVal = el.style.getPropertyValue(prop);
        const readBackPrio = el.style.getPropertyPriority(prop);

        propMap.set(prop, {
          hadProperty: currentVal !== "",
          originalValue: currentVal,
          originalPriority: currentPrio,
          appliedValue: readBackVal,
          appliedPriority: readBackPrio,
          ownerCompId
        });
      } else {
        const entry = propMap.get(prop);
        const wasMutatedByWebsite =
          currentVal !== entry.appliedValue || currentPrio !== entry.appliedPriority;

        if (wasMutatedByWebsite) {
          entry.hadProperty = currentVal !== "";
          entry.originalValue = currentVal;
          entry.originalPriority = currentPrio;
        }

        el.style.setProperty(prop, value, priority);
        entry.appliedValue = el.style.getPropertyValue(prop);
        entry.appliedPriority = el.style.getPropertyPriority(prop);
        entry.ownerCompId = ownerCompId;
      }
    }

    function restoreElementInlineStyles(el, filterOwnerCompId = null) {
      if (!el || !el.style) return;
      const propMap = originalStylesMap.get(el);
      if (!propMap) return;

      for (const [prop, entry] of Array.from(propMap.entries())) {
        if (filterOwnerCompId && entry.ownerCompId && entry.ownerCompId !== filterOwnerCompId) {
          continue;
        }

        const currentVal = el.style.getPropertyValue(prop);
        const currentPrio = el.style.getPropertyPriority(prop);
        const isStillOwnedByChameleon =
          currentVal === entry.appliedValue && currentPrio === entry.appliedPriority;

        if (isStillOwnedByChameleon) {
          if (!entry.hadProperty || entry.originalValue === "" || entry.originalValue === null || entry.originalValue === undefined) {
            el.style.removeProperty(prop);
          } else {
            el.style.setProperty(prop, entry.originalValue, entry.originalPriority || "");
          }
        } else {
          restorationConflicts.push({
            compId: entry.ownerCompId || "unknown",
            elementTag: (el.tagName || "element").toLowerCase(),
            elementId: el.id || null,
            property: prop,
            originalValue: entry.originalValue,
            chameleonAppliedValue: entry.appliedValue,
            websiteCurrentValue: currentVal,
            action: "preserved-website-mutation"
          });
        }

        propMap.delete(prop);
      }

      if (propMap.size === 0) {
        originalStylesMap.delete(el);
      }
    }

    function restoreElementInlineStyleProperty(el, prop, filterOwnerCompId = null) {
      if (!el || !el.style || !prop) return;
      const propMap = originalStylesMap.get(el);
      if (!propMap || !propMap.has(prop)) return;

      const entry = propMap.get(prop);
      if (filterOwnerCompId && entry.ownerCompId && entry.ownerCompId !== filterOwnerCompId) {
        return;
      }

      const currentVal = el.style.getPropertyValue(prop);
      const currentPrio = el.style.getPropertyPriority(prop);
      const isStillOwnedByChameleon =
        currentVal === entry.appliedValue && currentPrio === entry.appliedPriority;

      if (isStillOwnedByChameleon) {
        if (!entry.hadProperty || entry.originalValue === "" || entry.originalValue === null || entry.originalValue === undefined) {
          el.style.removeProperty(prop);
        } else {
          el.style.setProperty(prop, entry.originalValue, entry.originalPriority || "");
        }
      } else {
        restorationConflicts.push({
          compId: entry.ownerCompId || "unknown",
          elementTag: (el.tagName || "element").toLowerCase(),
          elementId: el.id || null,
          property: prop,
          originalValue: entry.originalValue,
          chameleonAppliedValue: entry.appliedValue,
          websiteCurrentValue: currentVal,
          action: "preserved-website-mutation"
        });
      }

      propMap.delete(prop);
      if (propMap.size === 0) {
        originalStylesMap.delete(el);
      }
    }

    // =======================================================================
    // 2. OWNER-TRACKED OBJECT URL REGISTRY (IDEMPOTENT CLEANUP)
    // =======================================================================
    function acquireObjectUrlForOwner(blob, ownerKey) {
      if (!blob || !ownerKey || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        return null;
      }
      releaseObjectUrlForOwner(ownerKey);

      const url = URL.createObjectURL(blob);
      ownerToUrl.set(ownerKey, url);
      let consumers = urlToConsumers.get(url);
      if (!consumers) {
        consumers = new Set();
        urlToConsumers.set(url, consumers);
      }
      consumers.add(ownerKey);
      return url;
    }

    function releaseObjectUrlForOwner(ownerKey) {
      if (!ownerKey) return;
      const url = ownerToUrl.get(ownerKey);
      if (!url) return;
      ownerToUrl.delete(ownerKey);

      const consumers = urlToConsumers.get(url);
      if (consumers) {
        consumers.delete(ownerKey);
        if (consumers.size === 0) {
          urlToConsumers.delete(url);
          try {
            URL.revokeObjectURL(url);
          } catch (_) {}
        }
      } else {
        try {
          URL.revokeObjectURL(url);
        } catch (_) {}
      }
    }

    function revokeAllObjectUrls() {
      for (const url of Array.from(urlToConsumers.keys())) {
        try {
          URL.revokeObjectURL(url);
        } catch (_) {}
      }
      urlToConsumers.clear();
      ownerToUrl.clear();
    }

    // =======================================================================
    // 3. SHARED OBSERVERS (INTERSECTION + RESIZE + VISIBILITY)
    // =======================================================================
    function ensureSharedObservers() {
      if (!sharedIntersectionObserver && typeof win.IntersectionObserver === "function") {
        sharedIntersectionObserver = new win.IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              for (const layer of activeLayers.values()) {
                if (layer.targetEl === entry.target && layer.videoState !== "disposed") {
                  layer.isIntersecting = entry.isIntersecting;
                }
              }
            }
            rebalanceActiveVideos();
          },
          { threshold: 0.02 }
        );
      }

      if (!sharedResizeObserver && typeof win.ResizeObserver === "function") {
        sharedResizeObserver = new win.ResizeObserver((entries) => {
          for (const entry of entries) {
            for (const layer of activeLayers.values()) {
              if (layer.targetEl === entry.target && layer.wrapEl && layer.mode === "mode-b" && layer.videoState !== "disposed") {
                syncLayerGeometry(layer);
              }
            }
          }
        });
      }

      if (!visibilityListenerBound && doc.addEventListener) {
        doc.addEventListener("visibilitychange", onDocumentVisibilityChange);
        visibilityListenerBound = true;
      }
    }

    function onDocumentVisibilityChange() {
      if (videoPlaybackManager) {
        videoPlaybackManager.setVisibilityPause(doc.hidden);
      }
      if (doc.hidden) {
        for (const layer of activeLayers.values()) {
          if (layer.videoEl && layer.videoState !== "disposed") {
            layer.videoEl.pause();
            if (layer.videoState === "active") {
              layer.videoState = "paused";
            }
          }
        }
      } else {
        rebalanceActiveVideos();
        tickUnifiedPlaylistScheduler();
      }
    }

    function syncLayerGeometry(layer) {
      if (!layer || !layer.targetEl) return;
      const ownerWin = layer.ownerWin || win;
      const ownerDoc = layer.ownerDoc || doc;
      const viewportH = Math.max(120, Number(ownerWin?.innerHeight) || 900);

      if (layer.mode === "mode-a") {
        if (layer.scrollWrapEl && ownerDoc?.body) {
          layer.scrollWrapEl.style.setProperty("height", "0px", "important");
          const docScrollH = Math.max(
            Number(ownerDoc.documentElement?.scrollHeight) || 0,
            Number(ownerDoc.body?.scrollHeight) || 0,
            viewportH
          );
          layer.scrollWrapEl.style.setProperty("height", `${docScrollH}px`, "important");
        }
        return;
      }

      if (!layer.wrapEl || layer.mode !== "mode-b") return;

      // Collapse wrapEl height before reading scrollHeight so our own layer never inflates scrollHeight
      layer.wrapEl.style.setProperty("height", "0px", "important");

      let overflowY = "";
      try {
        overflowY = ownerWin && typeof ownerWin.getComputedStyle === "function"
          ? String(ownerWin.getComputedStyle(layer.targetEl).overflowY || "").toLowerCase()
          : "";
      } catch (_) {}
      const isScrollContainer = overflowY === "auto" || overflowY === "scroll";

      const clientH = Math.max(0, Number(layer.targetEl.clientHeight) || 0);
      const scrollH = Math.max(0, Number(layer.targetEl.scrollHeight) || 0);
      const sh = Math.max(scrollH, clientH);

      if (isScrollContainer && sh > 0 && scrollH > clientH * 1.05) {
        layer.wrapEl.style.setProperty("height", `${sh}px`, "important");
      } else {
        layer.wrapEl.style.setProperty("height", "100%", "important");
      }

      // Pin the inner sticky stage to the visible panel/viewport height so background
      // images and videos never zoom in progressively as long pages or chat threads grow.
      if (layer.stageEl) {
        if (isScrollContainer && clientH > 0 && scrollH > clientH * 1.05) {
          const visibleH = Math.max(120, Math.round(Math.min(clientH, viewportH)));
          layer.stageEl.style.setProperty("height", `${visibleH}px`, "important");
        } else if (clientH > viewportH * 1.05) {
          const visibleH = Math.max(120, Math.round(viewportH));
          layer.stageEl.style.setProperty("height", `${visibleH}px`, "important");
        } else {
          layer.stageEl.style.setProperty("height", "100%", "important");
        }
      }
    }

    // =======================================================================
    // 4. DETERMINISTIC PER-VIDEO LIFECYCLE STATE MACHINE
    // =======================================================================
    function rebalanceActiveVideos() {
      rebalanceQueued = true;
      if (rebalancePromise) return rebalancePromise;

      const task = (async () => {
        await Promise.resolve();
        try {
          while (rebalanceQueued) {
            rebalanceQueued = false;
            const maxVideos = Math.max(1, Number(globalSettings.maxConcurrentVideos) || 2);
            const globallyPaused = Boolean(
              doc.hidden ||
              globalSettings.pauseAllBackgroundVideos === true ||
              isReducedMotionPaused()
            );
            const allVideoLayers = Array.from(activeLayers.values()).filter((layer) =>
              layer.videoState !== "disposed" && layer.videoEl && layer.mediaType === "video"
            );
            for (const layer of allVideoLayers) {
              const shouldPlayOnce = layer.config?.rotationWaitForVideoEnd === true && Number(layer.config?.rotationIntervalSec || 0) > 0 && Array.isArray(layer.config?.playlist) && layer.config.playlist.length > 1;
              layer.videoEl.loop = !shouldPlayOnce;
            }
            const eligibleLayers = globallyPaused ? [] : allVideoLayers.filter((layer) =>
              layer.isIntersecting !== false && layer.config?.videoPaused !== true && !layer.waitingAtEndForRotation
            ).slice(0, maxVideos);
            const eligibleSet = new Set(eligibleLayers);
            // Pick primary audible owner for cross-tab focus arbitration; within the same tab, mixed audio is enabled by default.
            const mixedAudio = globalSettings.mixedAudio !== false;
            const audibleCandidates = eligibleLayers.filter((layer) =>
              layer.config?.videoMuted === false && Number(layer.config?.videoVolume ?? 35) > 0 && !layer.audioPlaybackBlocked
            );
            audibleCandidates.sort((a, b) => Number(b.config?.videoAudioRequestedAt || 0) - Number(a.config?.videoAudioRequestedAt || 0));
            const audibleOwner = audibleCandidates[0] || null;
            const prevAudibleOwnerCompId = audibleOwnerCompId;
            audibleOwnerCompId = audibleOwner ? audibleOwner.compId : null;
            if (audibleOwnerCompId && audibleOwnerCompId !== prevAudibleOwnerCompId && videoPlaybackManager) {
              videoPlaybackManager.requestGlobalAudioFocus(audibleOwnerCompId);
            } else if (!audibleOwnerCompId && prevAudibleOwnerCompId && videoPlaybackManager) {
              videoPlaybackManager.releaseGlobalAudioFocus(prevAudibleOwnerCompId);
            }

            for (const layer of allVideoLayers) {
              const eligibleToPlay = eligibleSet.has(layer);
              if (videoPlaybackManager && typeof videoPlaybackManager.setVideoEligibility === "function") {
                videoPlaybackManager.setVideoEligibility(layer.compId, eligibleToPlay, { apply: false });
              }
              const wantsAudio = layer.config?.videoMuted === false && Number(layer.config?.videoVolume ?? 35) > 0;
              const isAudible = mixedAudio
                ? (wantsAudio && !layer.audioPlaybackBlocked)
                : (layer.compId === audibleOwnerCompId && wantsAudio);
              const volume = Math.max(0, Math.min(1, finiteNum(layer.config?.videoVolume, 35) / 100));

              if (!eligibleToPlay) {
                layer.videoEl.muted = true;
                layer.videoEl.volume = volume;
                if (!layer.videoEl.paused) layer.videoEl.pause();
                if (layer.videoState === "active") layer.videoState = "paused";
                const shouldUnload = globalSettings.ecoMode && !layer.videoUnloaded && (
                  globallyPaused || layer.config?.videoPaused === true || allVideoLayers.indexOf(layer) >= maxVideos
                );
                if (shouldUnload) unloadVideoSource(layer);
                continue;
              }

              if (layer.videoState === "unloaded" || layer.videoUnloaded) {
                await restoreUnloadedVideoSource(layer);
              }
              if (rebalanceQueued) break;
              if (layer.videoState === "disposed" || !layer.videoEl || layer.videoState === "failed" || layer.videoUnloaded) {
                continue;
              }
              if (
                doc.hidden ||
                globalSettings.pauseAllBackgroundVideos === true ||
                isReducedMotionPaused() ||
                layer.isIntersecting === false ||
                layer.config?.videoPaused === true ||
                layer.waitingAtEndForRotation
              ) {
                if (!layer.videoEl.paused) layer.videoEl.pause();
                layer.videoState = "paused";
                continue;
              }

              layer.videoEl.volume = volume;
              layer.videoEl.muted = !isAudible;
              layer.videoState = "active";

              if (layer.videoEl.paused) {
                try {
                  await layer.videoEl.play();
                  if (rebalanceQueued) break;
                  if (layer.videoState === "disposed" || !layer.videoEl || layer.videoUnloaded) continue;
                  if (
                    doc.hidden ||
                    globalSettings.pauseAllBackgroundVideos === true ||
                    isReducedMotionPaused() ||
                    layer.isIntersecting === false ||
                    layer.config?.videoPaused === true ||
                    layer.waitingAtEndForRotation
                  ) {
                    layer.videoEl.pause();
                    layer.videoState = "paused";
                    continue;
                  }
                  layer.audioPlaybackBlocked = false;
                } catch (_) {
                  if (rebalanceQueued) break;
                  if (layer.videoState === "disposed" || !layer.videoEl || layer.videoUnloaded) continue;
                  // Never bypass autoplay policy. If audible playback is rejected,
                  // fall back to muted playback and suppress repeated attempts until
                  // the user changes the audio preference.
                  if (isAudible) {
                    layer.audioPlaybackBlocked = true;
                    layer.videoEl.muted = true;
                    if (videoPlaybackManager) {
                      videoPlaybackManager.showInPageAudioPrompt(layer.compId);
                    }
                  }
                  try {
                    layer.videoEl.muted = true;
                    await layer.videoEl.play();
                    if (rebalanceQueued) break;
                    if (layer.videoState === "disposed" || !layer.videoEl || layer.videoUnloaded) continue;
                    if (
                      doc.hidden ||
                      globalSettings.pauseAllBackgroundVideos === true ||
                      isReducedMotionPaused() ||
                      layer.isIntersecting === false ||
                      layer.config?.videoPaused === true ||
                      layer.waitingAtEndForRotation
                    ) {
                      layer.videoEl.pause();
                      layer.videoState = "paused";
                    } else {
                      layer.videoState = "active";
                    }
                  } catch (_) {
                    if (layer.videoState !== "disposed") layer.videoState = "paused";
                  }
                }
              } else if (!isAudible) {
                layer.videoEl.muted = true;
              }
            }
          }
        } finally {
          rebalancePromise = null;
        }
      })();
      rebalancePromise = task;
      return task;
    }

    function unloadVideoSource(layer) {
      if (!layer || layer.videoState === "disposed" || !layer.videoEl || layer.videoUnloaded) return;
      layer.opToken++;
      if (layer.abortController) {
        try { layer.abortController.abort(); } catch (_) {}
        layer.abortController = null;
      }
      layer.inFlightLoadPromise = null;
      const prevTime = Number(layer.videoEl.currentTime);
      if (Number.isFinite(prevTime) && prevTime > 0) {
        layer.savedCurrentTime = prevTime;
      }
      layer.videoEl.pause();
      releaseObjectUrlForOwner(layer.ownerKey);
      layer.objectUrl = null;
      layer.videoEl.removeAttribute("src");
      try {
        layer.videoEl.load();
      } catch (_) {}
      layer.videoUnloaded = true;
      layer.videoState = "unloaded";
    }

    async function restoreUnloadedVideoSource(layer) {
      if (!layer || layer.videoState === "disposed" || !layer.videoEl || !layer.activeMediaId) return;
      if (layer.inFlightLoadPromise) {
        return layer.inFlightLoadPromise;
      }
      if (!layer.videoUnloaded && layer.videoState !== "unloaded") return;
      if (typeof fetchMediaRecord !== "function") return;

      const token = ++layer.opToken;
      layer.videoState = "loading";
      const abortCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      layer.abortController = abortCtrl;

      const loadTask = (async () => {
        try {
          const res = await fetchMediaRecord(layer.activeMediaId, abortCtrl ? abortCtrl.signal : null);
          if (layer.videoState === "disposed" || layer.opToken !== token || !layer.videoEl) {
            return;
          }
          if (!res || !res.found || !res.blob) {
            layer.videoState = "failed";
            return;
          }
          const newUrl = acquireObjectUrlForOwner(res.blob, layer.ownerKey);
          if (layer.videoState === "disposed" || layer.opToken !== token || !layer.videoEl) {
            releaseObjectUrlForOwner(layer.ownerKey);
            return;
          }
          layer.objectUrl = newUrl;
          layer.videoEl.src = newUrl;
          if (Number.isFinite(layer.savedCurrentTime) && layer.savedCurrentTime > 0) {
            const resumeTime = layer.savedCurrentTime;
            const applyResumeTime = () => {
              try {
                if (layer.videoEl && resumeTime > 0 && (!Number.isFinite(layer.videoEl.duration) || resumeTime < layer.videoEl.duration)) {
                  layer.videoEl.currentTime = resumeTime;
                }
              } catch (_) {}
            };
            applyResumeTime();
            if (typeof layer.videoEl.addEventListener === "function") {
              layer.videoEl.addEventListener("loadedmetadata", applyResumeTime, { once: true });
            }
          }
          layer.videoUnloaded = false;
          layer.videoState = "paused";
        } catch (_) {
          if (layer.videoState !== "disposed" && layer.opToken === token) {
            layer.videoState = "failed";
          }
        } finally {
          if (layer.opToken === token) {
            layer.inFlightLoadPromise = null;
            layer.abortController = null;
          }
        }
      })();

      layer.inFlightLoadPromise = loadTask;
      return loadTask;
    }

    // =======================================================================
    // 5. UNIFIED PLAYLIST SCHEDULER
    // =======================================================================
    function ensureUnifiedScheduler() {
      let hasRotatingComponent = false;
      for (const layer of activeLayers.values()) {
        const intervalSec = Number(layer.config?.rotationIntervalSec || 0);
        if (intervalSec > 0 && Array.isArray(layer.config?.playlist) && layer.config.playlist.length > 1) {
          hasRotatingComponent = true;
          break;
        }
      }

      if (!hasRotatingComponent) {
        if (unifiedSchedulerTimer) {
          clearInterval(unifiedSchedulerTimer);
          unifiedSchedulerTimer = null;
        }
        return;
      }

      if (!unifiedSchedulerTimer) {
        unifiedSchedulerTimer = setInterval(() => {
          if (doc.hidden) return;
          tickUnifiedPlaylistScheduler();
        }, 1000);
      }
    }

    async function advancePlaylistLayer(layer) {
      if (!layer || layer.videoState === "disposed") return;
      const cfg = layer.config;
      if (!cfg || !Array.isArray(cfg.playlist) || cfg.playlist.length <= 1) return;
      if (cfg.shuffle) {
        const current = layer.playlistIndex;
        let next = Math.floor(Math.random() * cfg.playlist.length);
        if (next === current) next = (next + 1) % cfg.playlist.length;
        layer.playlistIndex = next;
      } else layer.playlistIndex = (layer.playlistIndex + 1) % cfg.playlist.length;
      const nextMediaId = cfg.playlist[layer.playlistIndex];
      cfg.activeMediaId = nextMediaId;
      layer.rotationPendingUntilVideoEnds = false;
      layer.waitingAtEndForRotation = false;
      const intervalSec = Number(cfg.rotationIntervalSec || 0);
      layer.nextRotationAt = intervalSec > 0 ? Date.now() + intervalSec * 1000 : null;
      await mountOrUpdateMediaOnLayer(layer, nextMediaId);
      if (layer.videoState !== "disposed") {
        applyVisualAdjustments(layer);
      }
    }

    async function tickUnifiedPlaylistScheduler(forceAdvanceAll = false) {
      if (doc.hidden && !forceAdvanceAll) return;
      const now = Date.now();
      for (const layer of activeLayers.values()) {
        if (layer.videoState === "disposed") continue;
        const cfg = layer.config;
        if (!cfg || !Array.isArray(cfg.playlist) || cfg.playlist.length <= 1) continue;
        const intervalSec = Number(cfg.rotationIntervalSec || 0);
        if (intervalSec <= 0) continue;
        // Once the interval has elapsed while a clip is still running, leave the
        // rotation pending until that clip's `ended` event advances the playlist.
        // Do not restart the timer simply because nextRotationAt was cleared.
        if (!forceAdvanceAll && layer.rotationPendingUntilVideoEnds) continue;
        if (!forceAdvanceAll && !layer.nextRotationAt) { layer.nextRotationAt = now + intervalSec * 1000; continue; }
        if (forceAdvanceAll || now >= layer.nextRotationAt) {
          const waitForVideoEnd = cfg.rotationWaitForVideoEnd === true && layer.mediaType === "video" && layer.videoEl;
          if (!forceAdvanceAll && waitForVideoEnd && !layer.videoEl.ended) {
            layer.rotationPendingUntilVideoEnds = true;
            layer.waitingAtEndForRotation = false;
            layer.nextRotationAt = null;
            continue;
          }
          layer.rotationPendingUntilVideoEnds = false;
          layer.waitingAtEndForRotation = false;
          await advancePlaylistLayer(layer);
        }
      }
      await rebalanceActiveVideos();
    }

    // =======================================================================
    // 6. LAYER CREATION, STYLING & 3-MODE RENDERING
    // =======================================================================
    function classifyGroupRole(group) {
      if (typeof globalScope.ChameleonStorageService?.classifyLayerRole === "function") {
        return globalScope.ChameleonStorageService.classifyLayerRole(group);
      }
      if (!group || typeof group !== "object") return "background";
      if (group.layerRole === "sticker") return "sticker";
      const zoom = Number(group.mediaZoom ?? 100);
      return (Number.isFinite(zoom) && zoom < 100) ? "sticker" : "background";
    }

    function getEffectiveGroups(compCfg) {
      if (!compCfg || typeof compCfg !== "object") return [];
      if (typeof globalScope.ChameleonStorageService?.getComponentGroups === "function") {
        return globalScope.ChameleonStorageService.getComponentGroups(compCfg);
      }
      if (Array.isArray(compCfg.groups) && compCfg.groups.length > 0) {
        return compCfg.groups.filter((g) => g && typeof g === "object");
      }
      const pl = getEffectivePlaylist(compCfg);
      if (pl.length === 0) return [];
      const zoom = Number(compCfg.mediaZoom ?? 100);
      const role = classifyGroupRole({ ...compCfg, mediaZoom: zoom });
      return [{
        ...compCfg,
        id: "grp_primary",
        name: role === "sticker" ? "Sticker 1" : "Background",
        layerRole: role,
        enabled: true,
        playlist: pl,
        stickyPosition: typeof compCfg.stickyPosition === "boolean"
          ? compCfg.stickyPosition
          : true
      }];
    }

    async function applySiteCustomizations(siteConfig, settings = {}, selectionEngine = null) {
      const runToken = ++applyRunToken;
      globalSettings = { ...globalSettings, ...settings };
      componentResolutionStatus.clear();

      if (videoPlaybackManager && typeof videoPlaybackManager.setGlobalPause === "function") {
        videoPlaybackManager.setGlobalPause(globalSettings.pauseAllBackgroundVideos === true || isReducedMotionPaused());
      }

      if (!globalSettings.extensionEnabled || !siteConfig || siteConfig.enabled === false) {
        teardownAllLayers();
        onStatusChange(getDiagnostics());
        return getDiagnostics();
      }

      ensureSharedObservers();

      const componentsMap = siteConfig.components || {};
      const desiredLayerKeys = new Set();
      const plannedEntries = [];

      for (const [compId, compCfg] of Object.entries(componentsMap)) {
        if (!compCfg || compCfg.enabled === false) continue;
        const groups = getEffectiveGroups(compCfg).filter((g) => g.enabled !== false && getEffectivePlaylist(g).length > 0);
        if (groups.length === 0) continue;
        const hostHasBackground = groups.some((g) => classifyGroupRole(g) === "background");
        const primaryBgIdx = hostHasBackground
          ? Math.max(0, groups.findIndex((g) => classifyGroupRole(g) === "background"))
          : 0;
        let bgOrder = 0;
        let stickerOrder = 0;
        groups.forEach((grp, idx) => {
          const layerKey = idx === 0 ? compId : `${compId}::${grp.id || idx}`;
          const role = classifyGroupRole(grp);
          const stackZ = role === "background" ? (bgOrder++) : (200 + (stickerOrder++));
          desiredLayerKeys.add(layerKey);
          plannedEntries.push({
            compId,
            compCfg,
            grp,
            idx,
            layerKey,
            role,
            stackZ,
            hostHasBackground,
            isPrimaryGroup: idx === primaryBgIdx
          });
        });
      }

      for (const existingKey of Array.from(activeLayers.keys())) {
        if (!desiredLayerKeys.has(existingKey)) {
          removeLayer(existingKey);
        }
      }

      const resolvedByComp = new Map();
      for (const entry of plannedEntries) {
        if (runToken !== applyRunToken) return getDiagnostics();
        const { compId, compCfg, grp, idx, layerKey, role, stackZ, hostHasBackground, isPrimaryGroup } = entry;

        let resolution = resolvedByComp.get(compId);
        if (!resolution) {
          const locator = compCfg.locator || {
            id: compId,
            isWholePage: compId === "root_page" || compId === "body",
            label: compCfg.friendlyName || (compId === "root_page" ? "Entire Website" : "Page Area"),
            fallbackSelector: compId === "root_page" ? "body" : compId
          };

          if (selectionEngine && typeof selectionEngine.resolveComponentLocator === "function") {
            resolution = selectionEngine.resolveComponentLocator(locator, doc, win);
          } else {
            let matchedEl = null;
            if (compId === "root_page" || compId === "body" || locator.isWholePage) {
              matchedEl = doc.body;
            } else {
              try {
                matchedEl = doc.querySelector(locator.fallbackSelector || compId);
              } catch (_) {
                matchedEl = null;
              }
            }
            resolution = matchedEl
              ? { status: "matched", element: matchedEl, score: 100, reason: "Direct match" }
              : { status: "missing", element: null, score: 0, reason: "Could not locate element." };
          }
          resolvedByComp.set(compId, resolution);

          componentResolutionStatus.set(compId, {
            id: compId,
            label: compCfg.friendlyName || locator.label || compId,
            status: resolution.status,
            score: resolution.score,
            reason: resolution.reason
          });
        }

        if (resolution.status !== "matched" || !resolution.element) {
          removeLayer(layerKey);
          continue;
        }

        const mergedGroupCfg = {
          ...compCfg,
          ...grp,
          _hostCompId: compId,
          _groupId: grp.id || `grp_${idx + 1}`,
          _groupIndex: idx,
          _layerKey: layerKey,
          _layerRole: role || classifyGroupRole(grp),
          _stackZ: Number.isFinite(stackZ) ? stackZ : idx,
          _hostHasBackground: Boolean(hostHasBackground),
          _isPrimaryGroup: isPrimaryGroup !== undefined ? isPrimaryGroup : (idx === 0)
        };
        await renderComponentLayer(layerKey, resolution.element, mergedGroupCfg, selectionEngine, runToken);
        if (runToken !== applyRunToken) return getDiagnostics();
      }

      if (runToken !== applyRunToken) return getDiagnostics();
      ensureUnifiedScheduler();
      await rebalanceActiveVideos();
      if (runToken !== applyRunToken) return getDiagnostics();
      onStatusChange(getDiagnostics());
      return getDiagnostics();
    }

    function getEffectivePlaylist(compCfg) {
      if (!compCfg) return [];
      if (Array.isArray(compCfg.playlist) && compCfg.playlist.length > 0) {
        return compCfg.playlist.filter(Boolean);
      }
      if (compCfg.activeMediaId) {
        return [compCfg.activeMediaId];
      }
      return [];
    }

    function ensureFrameStylesheet(targetDoc) {
      if (!targetDoc || targetDoc === doc || !targetDoc.head) return;
      injectedFrameStyleDocs.add(targetDoc);
      if (targetDoc.getElementById("chameleon-frame-layer-styles")) return;
      const style = targetDoc.createElement("style");
      style.id = "chameleon-frame-layer-styles";
      style.setAttribute("data-chameleon-owned", "true");
      style.textContent = INJECTED_FRAME_CSS;
      targetDoc.head.appendChild(style);
    }

    function removeUnusedFrameStylesheet(targetDoc) {
      if (!targetDoc || targetDoc === doc) return;
      for (const layer of activeLayers.values()) {
        if (layer.ownerDoc === targetDoc && layer.videoState !== "disposed") return;
      }
      injectedFrameStyleDocs.delete(targetDoc);
      try {
        targetDoc.getElementById("chameleon-frame-layer-styles")?.remove();
      } catch (_) {}
    }

    async function renderComponentLayer(compId, targetEl, compCfg, selectionEngine, expectedRunToken = null) {
      const hostCompId = compCfg._hostCompId || compId;
      const ownerDoc = targetEl.ownerDocument || doc;
      const ownerWin = ownerDoc.defaultView || win;
      ensureFrameStylesheet(ownerDoc);

      const suitability = selectionEngine && typeof selectionEngine.assessElementSuitability === "function"
        ? selectionEngine.assessElementSuitability(targetEl, ownerWin)
        : { suitable: true, recommendedMode: targetEl === doc.body ? "mode-a" : "mode-b" };

      if (!suitability.suitable) {
        componentResolutionStatus.set(hostCompId, {
          id: hostCompId,
          label: compCfg.friendlyName || hostCompId,
          status: "unsupported",
          reason: suitability.reason || "Element cannot safely host a background."
        });
        removeLayer(compId);
        return;
      }

      const mode = compCfg.renderModeOverride || suitability.recommendedMode || (targetEl === doc.body ? "mode-a" : "mode-b");
      let layer = activeLayers.get(compId);

      const stickyChanged = layer && Boolean(layer.config?.stickyPosition === true) !== Boolean(compCfg.stickyPosition === true);
      if (layer && (layer.targetEl !== targetEl || layer.requestedMode !== mode || (layer.wrapEl && !targetEl.contains(layer.wrapEl)) || stickyChanged)) {
        removeLayer(compId);
        layer = null;
      }

      if (!layer) {
        layer = createLayerStructure(compId, targetEl, ownerDoc, ownerWin, mode, compCfg);
        activeLayers.set(compId, layer);
      } else {
        const audioPreferenceChanged = layer.config?.videoMuted !== compCfg.videoMuted ||
          Number(layer.config?.videoVolume ?? 35) !== Number(compCfg.videoVolume ?? 35) ||
          Number(layer.config?.videoAudioRequestedAt || 0) !== Number(compCfg.videoAudioRequestedAt || 0);
        if (audioPreferenceChanged) layer.audioPlaybackBlocked = false;
        layer.config = compCfg;
        layer.groupIndex = Number(compCfg._groupIndex || 0);
        layer.layerRole = compCfg._layerRole || classifyGroupRole(compCfg);
        layer.stackZ = Number.isFinite(compCfg._stackZ) ? compCfg._stackZ : layer.groupIndex;
        layer.isPrimaryGroup = compCfg._isPrimaryGroup !== false;
        if (layer.videoEl && videoPlaybackManager) {
          videoPlaybackManager.registerVideo(compId, layer.videoEl, {
            ...compCfg,
            rendererControlledLoop: true,
            isEligibleForPlayback: Boolean(
              layer.isIntersecting !== false &&
              !layer.waitingAtEndForRotation &&
              !doc.hidden &&
              !globalSettings.pauseAllBackgroundVideos &&
              !isReducedMotionPaused()
            )
          });
        }
      }

      configureHostElementForMode(layer);

      const playlist = getEffectivePlaylist(compCfg);
      let desiredMediaId = compCfg.activeMediaId && playlist.includes(compCfg.activeMediaId)
        ? compCfg.activeMediaId
        : playlist[layer.playlistIndex % playlist.length];

      if (Number(compCfg.rotationIntervalSec) === -1 && !layer.selectedOnRefresh) {
        layer.selectedOnRefresh = true;
        if (compCfg.shuffle) {
          layer.playlistIndex = Math.floor(Math.random() * playlist.length);
        } else {
          const prevIdx = Math.max(0, playlist.indexOf(compCfg.activeMediaId));
          layer.playlistIndex = (prevIdx + 1) % playlist.length;
        }
        desiredMediaId = playlist[layer.playlistIndex];
        compCfg.activeMediaId = desiredMediaId;
      } else {
        const currentIdx = playlist.indexOf(desiredMediaId);
        if (currentIdx >= 0) {
          layer.playlistIndex = currentIdx;
        }
      }

      const intervalSec = Number(compCfg.rotationIntervalSec || 0);
      if (intervalSec <= 0 || playlist.length <= 1) {
        layer.nextRotationAt = null;
        layer.rotationPendingUntilVideoEnds = false;
        layer.waitingAtEndForRotation = false;
      } else if (!layer.nextRotationAt || layer.lastRotationIntervalSec !== intervalSec) {
        layer.nextRotationAt = Date.now() + intervalSec * 1000;
      }
      layer.lastRotationIntervalSec = intervalSec;

      if (compCfg.rotationWaitForVideoEnd !== true) {
        layer.rotationPendingUntilVideoEnds = false;
        layer.waitingAtEndForRotation = false;
      }

      await mountOrUpdateMediaOnLayer(layer, desiredMediaId);
      if (expectedRunToken !== null && expectedRunToken !== applyRunToken) return;
      if (layer.videoState === "disposed") return;

      if (layer.videoEl) {
        const userLoopStartSec = Math.max(0, finiteNum(compCfg.videoLoopStartSec, 0));
        const userLoopEndSec = Math.max(0, finiteNum(compCfg.videoLoopEndSec, 0));
        if (userLoopEndSec > 0.25 && userLoopEndSec > userLoopStartSec + 0.2) {
          layer.effectiveVideoEndSec = userLoopEndSec;
          layer._userLoopEndActive = true;
        } else if (layer._userLoopEndActive) {
          layer._userLoopEndActive = false;
          layer.effectiveVideoEndSec = null;
          const vDur = Number(layer._parsedVideoTrackDuration || 0);
          if (vDur > 0.25 && Number.isFinite(layer.videoEl.duration) && layer.videoEl.duration > vDur + 0.08) {
            layer.effectiveVideoEndSec = Math.max(0.25, vDur - 0.06);
          }
        }
      }

      applyVisualAdjustments(layer);
    }

    function getOrCreateHostContainer(hostCompId, targetEl, ownerDoc, ownerWin, mode) {
      let host = hostContainers.get(hostCompId);
      if (host && (host.targetEl !== targetEl || host.mode !== mode || (host.wrapEl && !targetEl.contains(host.wrapEl)))) {
        host = null;
      }
      if (host) return host;

      host = {
        hostCompId,
        targetEl,
        ownerDoc,
        ownerWin,
        mode,
        wrapEl: null,
        stageEl: null,
        scrollStageEl: null,
        scrollWrapEl: null,
        tintEl: null,
        childLayerKeys: new Set()
      };

      if (mode === "mode-a" || mode === "mode-b") {
        const wrapEl = ownerDoc.createElement("div");
        wrapEl.className = "chameleon-bg-layer-wrap";
        wrapEl.setAttribute("data-chameleon-owned", "true");
        wrapEl.setAttribute("data-chameleon-mode", mode);
        wrapEl.setAttribute("data-chameleon-comp-id", hostCompId);

        const scrollStageEl = ownerDoc.createElement("div");
        scrollStageEl.className = "chameleon-bg-scroll-stage";
        scrollStageEl.setAttribute("data-chameleon-owned", "true");
        wrapEl.appendChild(scrollStageEl);

        const stageEl = ownerDoc.createElement("div");
        stageEl.className = "chameleon-bg-sticky-stage";
        stageEl.setAttribute("data-chameleon-owned", "true");

        const tintEl = ownerDoc.createElement("div");
        tintEl.className = "chameleon-bg-tint";
        tintEl.setAttribute("data-chameleon-owned", "true");
        stageEl.appendChild(tintEl);
        wrapEl.appendChild(stageEl);

        if (mode === "mode-b") {
          targetEl.appendChild(wrapEl);
        } else {
          targetEl.insertBefore(wrapEl, targetEl.firstChild);
        }
        host.wrapEl = wrapEl;
        host.stageEl = stageEl;
        host.scrollStageEl = scrollStageEl;
        host.tintEl = tintEl;

        if (sharedIntersectionObserver) {
          try { sharedIntersectionObserver.observe(targetEl); } catch (_) {}
        }
        if (sharedResizeObserver && mode === "mode-b") {
          try { sharedResizeObserver.observe(targetEl); } catch (_) {}
        }
      }

      hostContainers.set(hostCompId, host);
      return host;
    }

    function ensureModeAScrollWrap(layer) {
      const host = layer?.host;
      if (!host || host.mode !== "mode-a" || !host.targetEl) return null;
      if (host.scrollWrapEl && host.targetEl.contains(host.scrollWrapEl)) {
        return host.scrollWrapEl;
      }
      const ownerDoc = host.ownerDoc || doc;
      const scrollWrapEl = ownerDoc.createElement("div");
      scrollWrapEl.className = "chameleon-bg-scroll-wrap";
      scrollWrapEl.setAttribute("data-chameleon-owned", "true");
      scrollWrapEl.setAttribute("data-chameleon-comp-id", host.hostCompId);
      if (host.wrapEl && host.wrapEl.nextSibling) {
        host.targetEl.insertBefore(scrollWrapEl, host.wrapEl.nextSibling);
      } else {
        host.targetEl.insertBefore(scrollWrapEl, host.targetEl.firstChild);
      }
      host.scrollWrapEl = scrollWrapEl;
      layer.scrollWrapEl = scrollWrapEl;
      syncLayerGeometry(layer);
      return scrollWrapEl;
    }

    function mountMediaElementToStage(layer, mediaEl) {
      const isSticky = layer?.config?.stickyPosition === true;
      if (!isSticky) {
        if (layer.mode === "mode-a") {
          const scrollWrap = ensureModeAScrollWrap(layer);
          if (scrollWrap) {
            scrollWrap.appendChild(mediaEl);
            return;
          }
        } else if (layer.scrollStageEl) {
          layer.scrollStageEl.appendChild(mediaEl);
          return;
        }
      }
      (layer.stageEl || layer.wrapEl).insertBefore(mediaEl, layer.tintEl);
    }

    function createLayerStructure(compId, targetEl, ownerDoc, ownerWin, mode, compCfg) {
      const hostCompId = compCfg?._hostCompId || compId;
      const host = getOrCreateHostContainer(hostCompId, targetEl, ownerDoc, ownerWin, mode);
      host.childLayerKeys.add(compId);

      const layer = {
        compId,
        hostCompId,
        host,
        groupId: compCfg?._groupId || "grp_primary",
        groupIndex: Number(compCfg?._groupIndex || 0),
        layerRole: compCfg?._layerRole || classifyGroupRole(compCfg),
        stackZ: Number.isFinite(compCfg?._stackZ) ? compCfg._stackZ : Number(compCfg?._groupIndex || 0),
        isPrimaryGroup: compCfg?._isPrimaryGroup !== false,
        ownerKey: `layer:${compId}`,
        targetEl,
        ownerDoc,
        ownerWin,
        requestedMode: mode,
        mode,
        config: compCfg,
        wrapEl: host.wrapEl,
        stageEl: host.stageEl,
        scrollStageEl: host.scrollStageEl,
        scrollWrapEl: host.scrollWrapEl,
        mediaEl: null,
        videoEl: null,
        tintEl: host.tintEl,
        activeMediaId: null,
        mediaType: null,
        objectUrl: null,
        videoUnloaded: false,
        videoState: "unloaded",
        audioPlaybackBlocked: false,
        opToken: 0,
        inFlightLoadPromise: null,
        abortController: null,
        isIntersecting: true,
        playlistIndex: 0,
        nextRotationAt: null,
        lastRotationIntervalSec: Number(compCfg?.rotationIntervalSec || 0),
        selectedOnRefresh: false,
        rotationPendingUntilVideoEnds: false,
        waitingAtEndForRotation: false,
        hasCompletedCleanLoop: false,
        _userLoopEndActive: false,
        softenedAncestors: [],
        opaqueSurfaceEls: new Set(),
        hoverOpaqueEls: new Set(),
        opaqueSurfaceObserver: null,
        opaqueSurfaceScanTimer: null,
        hydrationSoftenTimer: null,
        opaqueSurfaceFirstPendingAt: 0,
        opaqueSurfacePointerOverHandler: null,
        opaqueSurfacePointerOutHandler: null,
        adaptiveContrastTimer: null,
        adaptiveScrollTimer: null,
        adaptiveViewportHandler: null,
        localContrastEls: null,
        contrastProbeCanvas: null,
        contrastProbeCtx: null,
        cachedMediaRgb: null,
        cachedPixelGrid: null,
        lastAdaptivePolarity: null,
        lastAppliedPaletteKey: null,
        baseSurfaceRgb: null,
        activeGradientStr: null,
        winResizeHandler: null
      };

      return layer;
    }

    function hasFixedDescendant(el, ownerWin, maxCheck = 120) {
      if (!el || typeof el.querySelectorAll !== "function" || !ownerWin || typeof ownerWin.getComputedStyle !== "function") {
        return false;
      }
      try {
        const nodes = el.querySelectorAll("*");
        const limit = Math.min(nodes.length, maxCheck);
        for (let i = 0; i < limit; i++) {
          const cs = ownerWin.getComputedStyle(nodes[i]);
          if (cs && cs.position === "fixed") return true;
        }
      } catch (_) {}
      return false;
    }

    const SKIP_SHELL_TAGS = new Set([
      "HEADER", "FOOTER", "NAV", "ASIDE", "DIALOG", "FORM", "BUTTON", "A",
      "TABLE", "INPUT", "TEXTAREA", "SELECT", "IMG", "SVG", "VIDEO", "CANVAS", "IFRAME"
    ]);
    const SKIP_SHELL_ROLES = new Set([
      "dialog", "alertdialog", "navigation", "banner", "contentinfo", "menu", "listbox"
    ]);

    function applySoftenedShellStyles(el, meta, backdropBlurPx, ownerWin, compId, hostHasBackground = true) {
      if (!hostHasBackground) {
        if (meta.isFullViewport) {
          setRecordedInlineStyle(el, "background-color", "transparent", "important", compId);
        } else {
          restoreElementInlineStyles(el, compId);
        }
        restoreElementInlineStyleProperty(el, "backdrop-filter", compId);
        return;
      }
      const bgVal = meta.isFullViewport
        ? (backdropBlurPx > 0 ? `rgba(${meta.r}, ${meta.g}, ${meta.b}, 0.18)` : "transparent")
        : `rgba(${meta.r}, ${meta.g}, ${meta.b}, ${backdropBlurPx > 0 ? 0.4 : 0.26})`;
      setRecordedInlineStyle(el, "background-color", bgVal, "important", compId);
      if (backdropBlurPx > 0 && !hasFixedDescendant(el, ownerWin)) {
        setRecordedInlineStyle(el, "backdrop-filter", `blur(${backdropBlurPx}px)`, "important", compId);
      } else {
        restoreElementInlineStyleProperty(el, "backdrop-filter", compId);
      }
    }

    function softenLayoutShellWrappers(layer) {
      const { compId, hostCompId, targetEl, ownerDoc, ownerWin, mode, config } = layer;
      const styleOwnerId = hostCompId || compId;
      if (!targetEl || !ownerWin || typeof ownerWin.getComputedStyle !== "function") return;
      if (!layer.softenedShellMeta) layer.softenedShellMeta = new Map();

      const hostHasBackground = config?._hostHasBackground !== false;
      if (config.softenOpaqueWrappers === false) {
        clearHydrationSoftenTimer(layer);
        for (const anc of layer.softenedAncestors || []) {
          restoreElementInlineStyles(anc, styleOwnerId);
          restoreElementInlineStyles(anc, compId);
        }
        layer.softenedAncestors = [];
        layer.softenedShellMeta.clear();
        return;
      }

      const backdropBlurPx = hostHasBackground
        ? Math.max(0, Math.min(24, finiteNum(config.backdropBlurPx, 0)))
        : 0;
      const vw = Math.max(ownerWin.innerWidth || 1024, 1);
      const vh = Math.max(ownerWin.innerHeight || 768, 1);
      const rootContainer = mode === "mode-a" ? (ownerDoc.body || targetEl) : targetEl;
      const rootRect = typeof rootContainer.getBoundingClientRect === "function" ? rootContainer.getBoundingClientRect() : null;
      const containerW = Math.max(rootRect && rootRect.width > 0 ? rootRect.width : vw, 1);

      // Refresh already-softened shells first so live backdropBlurPx or sticker-only updates apply immediately
      const retained = [];
      let fullViewportFallbackMeta = null;
      for (const el of layer.softenedAncestors || []) {
        if (!el || el.isConnected === false) {
          layer.softenedShellMeta.delete(el);
          continue;
        }
        const meta = layer.softenedShellMeta.get(el);
        if (meta) {
          applySoftenedShellStyles(el, meta, backdropBlurPx, ownerWin, styleOwnerId, hostHasBackground);
          if (!hostHasBackground && !meta.isFullViewport) {
            layer.softenedShellMeta.delete(el);
            continue;
          }
          if (meta.isFullViewport && !fullViewportFallbackMeta) fullViewportFallbackMeta = meta;
        }
        retained.push(el);
      }
      layer.softenedAncestors = retained;

      if (layer.softenedAncestors.length >= 12) return;

      // Breadth-first traversal across layout containers up to depth 12
      const queue = [];
      for (const child of rootContainer.children || []) {
        queue.push({ el: child, depth: 1 });
      }
      let visited = 0;
      while (queue.length > 0 && visited < 150 && layer.softenedAncestors.length < 12) {
        const { el, depth } = queue.shift();
        if (!el || el.nodeType !== 1 || depth > 12) continue;
        visited++;

        if (el.hasAttribute && el.hasAttribute("data-chameleon-owned")) continue;
        const tag = (el.tagName || "").toUpperCase();
        if (SKIP_SHELL_TAGS.has(tag)) continue;
        const role = typeof el.getAttribute === "function" ? String(el.getAttribute("role") || "").toLowerCase() : "";
        if (role && SKIP_SHELL_ROLES.has(role)) continue;

        let cs = null;
        try { cs = ownerWin.getComputedStyle(el); } catch (_) {}
        if (!cs) continue;
        const isDisplayContents = cs.display === "contents";
        if (!isDisplayContents) {
          const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
          if (!rect || rect.width < containerW * 0.78 || rect.height < 200) continue;
          if (cs.position === "fixed" || cs.position === "sticky") continue;

          const isFullViewport = rect.height >= vh * 0.75;
          if (!layer.softenedShellMeta.has(el) && (hostHasBackground || isFullViewport)) {
            const parsedBg = parseCssColorToRgba(cs.backgroundColor);
            const hasBgImg = Boolean(cs.backgroundImage && cs.backgroundImage !== "none");
            if (parsedBg && parsedBg.a > 0.88 && !hasBgImg) {
              const meta = {
                r: Math.round(parsedBg.r),
                g: Math.round(parsedBg.g),
                b: Math.round(parsedBg.b),
                isFullViewport
              };
              layer.softenedShellMeta.set(el, meta);
              layer.softenedAncestors.push(el);
              applySoftenedShellStyles(el, meta, backdropBlurPx, ownerWin, styleOwnerId, hostHasBackground);
              if (isFullViewport && !fullViewportFallbackMeta) fullViewportFallbackMeta = meta;
            }
          }
        }

        if (depth < 12) {
          for (const child of el.children || []) {
            queue.push({ el: child, depth: depth + 1 });
          }
        }
      }

      if (!hostHasBackground && mode === "mode-a" && fullViewportFallbackMeta && ownerDoc.body) {
        const bodyBg = parseCssColorToRgba(ownerWin.getComputedStyle(ownerDoc.body).backgroundColor);
        const docBg = ownerDoc.documentElement ? parseCssColorToRgba(ownerWin.getComputedStyle(ownerDoc.documentElement).backgroundColor) : null;
        if ((!bodyBg || bodyBg.a <= 0.05) && (!docBg || docBg.a <= 0.05)) {
          setRecordedInlineStyle(
            ownerDoc.body,
            "background-color",
            `rgb(${fullViewportFallbackMeta.r}, ${fullViewportFallbackMeta.g}, ${fullViewportFallbackMeta.b})`,
            "important",
            styleOwnerId
          );
        }
      }
    }

    function clearHydrationSoftenTimer(layer) {
      if (layer && layer.hydrationSoftenTimer) {
        clearTimeout(layer.hydrationSoftenTimer);
        layer.hydrationSoftenTimer = null;
      }
    }

    function scheduleHydrationSoftenPass(layer) {
      if (!layer || layer.videoState === "disposed") return;
      if (layer.config && layer.config.softenOpaqueWrappers === false) return;
      if (layer.hydrationSoftenTimer) return;
      layer.hydrationSoftenTimer = setTimeout(() => {
        layer.hydrationSoftenTimer = null;
        if (!layer || layer.videoState === "disposed") return;
        softenLayoutShellWrappers(layer);
        if (layer.opaqueSurfaceObserver) {
          scanOpaqueSurfaces(layer);
        }
      }, 650);
    }

    function configureHostElementForMode(layer) {
      const { compId, hostCompId, targetEl, ownerDoc, ownerWin, mode, config } = layer;
      const styleOwnerId = hostCompId || compId;
      if (!targetEl) return;
      const hostHasBackground = config?._hostHasBackground !== false;

      if (!layer.baseSurfaceRgb && ownerWin && typeof ownerWin.getComputedStyle === "function") {
        try {
          const targetBg = parseCssColorToRgba(ownerWin.getComputedStyle(targetEl).backgroundColor);
          const bodyBg = ownerDoc.body ? parseCssColorToRgba(ownerWin.getComputedStyle(ownerDoc.body).backgroundColor) : null;
          const docBg = ownerDoc.documentElement ? parseCssColorToRgba(ownerWin.getComputedStyle(ownerDoc.documentElement).backgroundColor) : null;
          const picked = (targetBg && targetBg.a > 0.15) ? targetBg : ((bodyBg && bodyBg.a > 0.15) ? bodyBg : ((docBg && docBg.a > 0.15) ? docBg : null));
          layer.baseSurfaceRgb = picked ? { r: picked.r, g: picked.g, b: picked.b } : { r: 248, g: 250, b: 252 };
        } catch (_) {
          layer.baseSurfaceRgb = { r: 248, g: 250, b: 252 };
        }
      }

      if (mode === "mode-a") {
        if (hostHasBackground) {
          setRecordedInlineStyle(ownerDoc.documentElement, "background-color", "transparent", "important", styleOwnerId);
          setRecordedInlineStyle(ownerDoc.body, "background-color", "transparent", "important", styleOwnerId);
        } else {
          restoreElementInlineStyleProperty(ownerDoc.documentElement, "background-color", styleOwnerId);
          restoreElementInlineStyleProperty(ownerDoc.body, "background-color", styleOwnerId);
          restoreElementInlineStyleProperty(ownerDoc.documentElement, "background-color", compId);
          restoreElementInlineStyleProperty(ownerDoc.body, "background-color", compId);
        }
        setRecordedInlineStyle(ownerDoc.body, "isolation", "isolate", "important", styleOwnerId);
        if (layer.isPrimaryGroup !== false) {
          softenLayoutShellWrappers(layer);
          scheduleHydrationSoftenPass(layer);
        }
      } else if (mode === "mode-b") {
        const computed = ownerWin.getComputedStyle(targetEl);
        if (computed.position === "static") {
          setRecordedInlineStyle(targetEl, "position", "relative", "important", styleOwnerId);
        }
        if (computed.isolation !== "isolate") {
          setRecordedInlineStyle(targetEl, "isolation", "isolate", "important", styleOwnerId);
        }
        if (layer.isPrimaryGroup !== false) {
          softenLayoutShellWrappers(layer);
          scheduleHydrationSoftenPass(layer);
        }
        syncLayerGeometry(layer);
        if (!layer.scrollSyncHandler && typeof targetEl.addEventListener === "function") {
          layer.scrollSyncHandler = () => {
            if (layer.videoState === "disposed" || !layer.targetEl) return;
            const curScrollH = Number(layer.targetEl.scrollHeight) || 0;
            if (curScrollH !== layer.lastSyncedScrollHeight) {
              layer.lastSyncedScrollHeight = curScrollH;
              syncLayerGeometry(layer);
            }
          };
          targetEl.addEventListener("scroll", layer.scrollSyncHandler, { passive: true });
        }
        if (!layer.winResizeHandler && ownerWin && typeof ownerWin.addEventListener === "function") {
          layer.winResizeHandler = () => {
            if (layer.videoState === "disposed" || layer.mode !== "mode-b") return;
            syncLayerGeometry(layer);
          };
          ownerWin.addEventListener("resize", layer.winResizeHandler, { passive: true });
        }
      }
    }

    async function mountOrUpdateMediaOnLayer(layer, requestedMediaId) {
      if (!layer || layer.videoState === "disposed") return;
      const playlist = getEffectivePlaylist(layer.config);
      if (playlist.length === 0) return;

      if (layer.activeMediaId === requestedMediaId && (layer.mediaEl || layer.mode === "mode-c") && !layer.videoUnloaded) {
        return;
      }

      const token = ++layer.opToken;
      if (layer.abortController) {
        try { layer.abortController.abort(); } catch (_) {}
        layer.abortController = null;
      }
      layer.inFlightLoadPromise = null;

      const abortCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      layer.abortController = abortCtrl;
      layer.videoState = "loading";

      let recordBundle = null;
      let resolvedId = requestedMediaId;

      const candidateIds = [
        requestedMediaId,
        ...playlist.filter((id) => id !== requestedMediaId)
      ].filter(Boolean);

      for (const candidateId of candidateIds) {
        if (typeof fetchMediaRecord === "function") {
          try {
            const res = await fetchMediaRecord(candidateId, abortCtrl ? abortCtrl.signal : null);
            if (layer.videoState === "disposed" || layer.opToken !== token) return;
            if (res && res.found && (res.record || res.blob)) {
              recordBundle = res;
              resolvedId = candidateId;
              break;
            }
          } catch (_) {
            if (layer.videoState === "disposed" || layer.opToken !== token) return;
          }
        }
      }

      if (layer.videoState === "disposed" || layer.opToken !== token) return;

      if (!recordBundle) {
        layer.videoState = "failed";
        componentResolutionStatus.set(layer.compId, {
          id: layer.compId,
          label: layer.config?.friendlyName || layer.compId,
          status: "missing-media",
          reason: "Assigned media item was deleted or could not be loaded."
        });
        return;
      }

      releaseObjectUrlForOwner(layer.ownerKey);
      layer.objectUrl = null;

      if (layer.mediaEl) {
        if (layer.videoEl) {
          if (videoPlaybackManager) videoPlaybackManager.unregisterVideo(layer.compId);
          layer.videoEl.pause();
          layer.videoEl.removeAttribute("src");
        }
        layer.mediaEl.remove();
        layer.mediaEl = null;
        layer.videoEl = null;
      }

      const rec = recordBundle.record || {};
      const blob = recordBundle.blob || null;
      layer.rotationPendingUntilVideoEnds = false;
      layer.waitingAtEndForRotation = false;
      layer.hasCompletedCleanLoop = false;
      layer._userLoopEndActive = false;
      layer.effectiveVideoEndSec = null;
      layer._parsedVideoTrackDuration = null;
      layer._lastLoopRestartAt = 0;
      layer.cachedMediaRgb = null;
      layer.cachedPixelGrid = null;
      layer.activeGradientStr = null;
      layer.activeMediaId = resolvedId;
      layer.mediaType = rec.mediaType || (blob && blob.type.startsWith("video/") ? "video" : "image");
      layer.videoUnloaded = false;

      if (layer.mode === "mode-c" && layer.mediaType === "video") {
        // Promote mode-c container to mode-b so <video> can be mounted
        const tag = (layer.targetEl?.tagName || "").toUpperCase();
        if (!["IMG", "INPUT", "BR", "HR", "IFRAME", "VIDEO", "AUDIO", "CANVAS"].includes(tag)) {
          for (const prop of ["background-image", "background-size", "background-repeat", "background-position"]) {
            restoreElementInlineStyleProperty(layer.targetEl, prop, layer.compId);
          }
          layer.mode = "mode-b";
          const ownerDoc = layer.ownerDoc || doc;
          const wrapEl = ownerDoc.createElement("div");
          wrapEl.className = "chameleon-bg-layer-wrap";
          wrapEl.setAttribute("data-chameleon-owned", "true");
          wrapEl.setAttribute("data-chameleon-mode", "mode-b");
          wrapEl.setAttribute("data-chameleon-comp-id", layer.compId);
          const stageEl = ownerDoc.createElement("div");
          stageEl.className = "chameleon-bg-sticky-stage";
          stageEl.setAttribute("data-chameleon-owned", "true");
          const tintEl = ownerDoc.createElement("div");
          tintEl.className = "chameleon-bg-tint";
          tintEl.setAttribute("data-chameleon-owned", "true");
          stageEl.appendChild(tintEl);
          wrapEl.appendChild(stageEl);
          layer.targetEl.appendChild(wrapEl);
          layer.wrapEl = wrapEl;
          layer.stageEl = stageEl;
          layer.tintEl = tintEl;
          if (sharedIntersectionObserver) {
            try { sharedIntersectionObserver.observe(layer.targetEl); } catch (_) {}
          }
          if (sharedResizeObserver) {
            try { sharedResizeObserver.observe(layer.targetEl); } catch (_) {}
          }
          configureHostElementForMode(layer);
        }
      }

      if (layer.mode === "mode-c") {
        if (layer.mediaType === "video") {
          layer.videoState = "failed";
          return;
        }
        layer.videoState = "paused";
        if (rec.mediaType === "preset" && isSafeCssGradient(rec.gradient)) {
          setRecordedInlineStyle(layer.targetEl, "background-image", rec.gradient.trim(), "important", layer.compId);
        } else if (blob) {
          const objUrl = acquireObjectUrlForOwner(blob, layer.ownerKey);
          layer.objectUrl = objUrl;
          setRecordedInlineStyle(layer.targetEl, "background-image", `url("${objUrl}")`, "important", layer.compId);
        }
        return;
      }

      const ownerDoc = layer.ownerDoc || doc;
      if (layer.mediaType === "video" && blob) {
        const videoEl = ownerDoc.createElement("video");
        videoEl.className = "chameleon-bg-media";
        videoEl.setAttribute("data-chameleon-owned", "true");
        videoEl.muted = true; // Always start muted; preferences are applied by the shared playback manager.
        videoEl.volume = Math.max(0, Math.min(1, finiteNum(layer.config?.videoVolume, 35) / 100));
        const shouldPlayOnce = layer.config?.rotationWaitForVideoEnd === true &&
          Number(layer.config?.rotationIntervalSec || 0) > 0 &&
          Array.isArray(layer.config?.playlist) &&
          layer.config.playlist.length > 1;
        videoEl.loop = !shouldPlayOnce;
        if (!shouldPlayOnce) {
          videoEl.setAttribute("loop", "");
        }
        videoEl.playsInline = true;
        videoEl.preload = "auto";

        const objUrl = acquireObjectUrlForOwner(blob, layer.ownerKey);
        layer.objectUrl = objUrl;
        videoEl.src = objUrl;
        layer.videoState = "paused";
        layer.savedCurrentTime = 0;

        // Pre-compute exact video track duration from MP4 container (`moov -> trak -> mdhd/tkhd/elst/stts/stsz`)
        // or apply user-configured Loop End Cutoff (`videoLoopEndSec`) so even the VERY FIRST loop wraps
        // immediately where the visual video ends without playing a trailing audio tail on a frozen frame!
        const userLoopStartSec = Math.max(0, finiteNum(layer.config?.videoLoopStartSec, 0));
        const userLoopEndSec = Math.max(0, finiteNum(layer.config?.videoLoopEndSec, 0));
        if (userLoopEndSec > 0.25 && userLoopEndSec > userLoopStartSec + 0.2) {
          layer.effectiveVideoEndSec = userLoopEndSec;
          layer._userLoopEndActive = true;
        } else if (rec && typeof rec.videoTrackDuration === "number" && rec.videoTrackDuration > 0.25) {
          if (!rec.audioTrackDuration || rec.audioTrackDuration > rec.videoTrackDuration + 0.08) {
            layer.effectiveVideoEndSec = Math.max(0.25, rec.videoTrackDuration - 0.06);
          }
        }
        if (userLoopStartSec > 0) {
          try { videoEl.currentTime = userLoopStartSec; } catch (_) {}
        }
        if (
          !layer.effectiveVideoEndSec &&
          typeof globalScope.ChameleonStorageService?.extractMp4TrackDurations === "function" &&
          (rec.mimeType === "video/mp4" || (blob.type && blob.type.includes("mp4")) || !blob.type)
        ) {
          globalScope.ChameleonStorageService.extractMp4TrackDurations(blob).then((mp4Meta) => {
            if (layer.videoState === "disposed" || layer.videoEl !== videoEl || !mp4Meta) return;
            const cfgStart = Math.max(0, finiteNum(layer.config?.videoLoopStartSec, 0));
            const cfgEnd = Math.max(0, finiteNum(layer.config?.videoLoopEndSec, 0));
            if (cfgEnd > 0.25 && cfgEnd > cfgStart + 0.2) {
              layer.effectiveVideoEndSec = cfgEnd;
              layer._userLoopEndActive = true;
              return;
            }
            const vDur = Number(mp4Meta.videoTrackDuration || 0);
            const aDur = Number(mp4Meta.audioTrackDuration || 0);
            const mDur = Number(mp4Meta.movieDuration || videoEl.duration || 0);
            const maxOtherDur = Math.max(aDur, mDur);
            if (vDur > 0.25 && (maxOtherDur > vDur + 0.08 || (Number.isFinite(videoEl.duration) && videoEl.duration > vDur + 0.08))) {
              layer.effectiveVideoEndSec = Math.max(0.25, vDur - 0.06);
            } else if (vDur > 0.25 && !layer.effectiveVideoEndSec) {
              // Store parsed video track duration so we can also compare once videoEl.loadedmetadata fires
              layer._parsedVideoTrackDuration = vDur;
            }
          }).catch(() => {});
        }

        videoEl.addEventListener("loadedmetadata", () => {
          if (layer.videoState === "disposed" || layer.videoEl !== videoEl) return;
          const cfgStart = Math.max(0, finiteNum(layer.config?.videoLoopStartSec, 0));
          if (cfgStart > 0 && (!Number.isFinite(videoEl.duration) || cfgStart < videoEl.duration - 0.25)) {
            try { videoEl.currentTime = cfgStart; } catch (_) {}
          }
          const cfgEnd = Math.max(0, finiteNum(layer.config?.videoLoopEndSec, 0));
          if (cfgEnd > 0.25 && cfgEnd > cfgStart + 0.2) {
            layer.effectiveVideoEndSec = cfgEnd;
            layer._userLoopEndActive = true;
            return;
          }
          const vDur = Number(layer._parsedVideoTrackDuration || rec?.videoTrackDuration || 0);
          if (vDur > 0.25 && Number.isFinite(videoEl.duration) && videoEl.duration > vDur + 0.08) {
            layer.effectiveVideoEndSec = Math.max(0.25, vDur - 0.06);
          }
        });

        videoEl.addEventListener("loadeddata", () => {
          if (layer.videoState === "disposed" || layer.videoEl !== videoEl) return;
          if (layer.config?.textContrastMode === "dynamic-invert") {
            refreshAdaptiveForegroundContrast(layer);
          }
        });

        videoEl.addEventListener("seeked", () => {
          if (layer.videoState === "disposed" || layer.videoEl !== videoEl) return;
          if (layer.config?.textContrastMode === "dynamic-invert") {
            refreshAdaptiveForegroundContrast(layer);
          }
        });

        videoEl.onerror = () => {
          componentResolutionStatus.set(layer.compId, {
            id: layer.compId,
            label: layer.config?.friendlyName || layer.compId,
            status: "video-error",
            reason: "Video playback failed in this browser tab."
          });
        };

        mountMediaElementToStage(layer, videoEl);
        layer.mediaEl = videoEl;
        layer.videoEl = videoEl;
        if (videoPlaybackManager) {
          videoPlaybackManager.registerVideo(layer.compId, videoEl, {
            ...layer.config,
            rendererControlledLoop: true,
            isEligibleForPlayback: Boolean(
              layer.isIntersecting !== false &&
              !layer.waitingAtEndForRotation &&
              !doc.hidden &&
              !globalSettings.pauseAllBackgroundVideos &&
              !isReducedMotionPaused()
            )
          });
        }
        let lastDecodedVideoFrameCount = -1;
        let lastDecodedVideoFrameTime = 0;
        let lastFrameAdvanceTimestamp = 0;
        let lastVisualPixelHash = null;
        let lastVisualPixelTime = 0;
        let lastVisualChangeTimestamp = 0;
        let visualProbeCanvas = null;
        let visualProbeCtx = null;

        const computeVisualFrameHash = () => {
          try {
            if (!videoEl.videoWidth || !videoEl.videoHeight) return null;
            if (!visualProbeCanvas) {
              visualProbeCanvas = ownerDoc.createElement("canvas");
              visualProbeCanvas.width = 8;
              visualProbeCanvas.height = 8;
              visualProbeCtx = visualProbeCanvas.getContext("2d", { willReadFrequently: true });
            }
            if (!visualProbeCtx) return null;
            visualProbeCtx.drawImage(videoEl, 0, 0, 8, 8);
            const data = visualProbeCtx.getImageData(0, 0, 8, 8).data;
            let h = 2166136261 >>> 0;
            for (let i = 0; i < data.length; i += 4) {
              // Quantize by >> 2 so minor compression noise doesn't count as motion
              h ^= (data[i] >> 2);
              h = Math.imul(h, 16777619) >>> 0;
              h ^= (data[i + 1] >> 2);
              h = Math.imul(h, 16777619) >>> 0;
              h ^= (data[i + 2] >> 2);
              h = Math.imul(h, 16777619) >>> 0;
            }
            return h >>> 0;
          } catch (_) {
            return null;
          }
        };

        const getDecodedVideoFrames = () => {
          try {
            if (typeof videoEl.getVideoPlaybackQuality === "function") {
              const q = videoEl.getVideoPlaybackQuality();
              if (q && typeof q.totalVideoFrames === "number") return q.totalVideoFrames;
            }
            if (typeof videoEl.mozParsedFrames === "number") return videoEl.mozParsedFrames;
            if (typeof videoEl.webkitDecodedFrameCount === "number") return videoEl.webkitDecodedFrameCount;
          } catch (_) {}
          return null;
        };

        const getSafeLoopStart = () => {
          const loopStartSec = Math.max(0, finiteNum(layer.config?.videoLoopStartSec, 0));
          return (loopStartSec > 0 && (!Number.isFinite(videoEl.duration) || loopStartSec < videoEl.duration - 0.25))
            ? loopStartSec
            : 0;
        };

        const restartLoopingLayerVideo = () => {
          if (layer.videoState === "disposed" || layer.videoEl !== videoEl || layer.videoUnloaded) return;
          if (layer.config?.videoPaused === true || globalSettings.pauseAllBackgroundVideos || isReducedMotionPaused() || doc.hidden || layer.isIntersecting === false) return;
          const now = Date.now();
          if (layer._lastLoopRestartAt && now - layer._lastLoopRestartAt < 250) return;
          layer._lastLoopRestartAt = now;
          lastDecodedVideoFrameCount = -1;
          lastDecodedVideoFrameTime = 0;
          lastFrameAdvanceTimestamp = now;
          lastVisualPixelHash = null;
          lastVisualPixelTime = 0;
          lastVisualChangeTimestamp = now;

          videoEl.loop = true;
          videoEl.setAttribute("loop", "");
          const targetStart = getSafeLoopStart();
          try {
            if (targetStart > 0) {
              videoEl.currentTime = targetStart;
            } else {
              videoEl.currentTime = 0;
            }
          } catch (_) {}
          const attemptResume = () => {
            if (layer.videoState === "disposed" || layer.videoEl !== videoEl || layer.videoUnloaded) return;
            if (layer.config?.videoPaused === true || globalSettings.pauseAllBackgroundVideos || isReducedMotionPaused() || doc.hidden || layer.isIntersecting === false) return;
            try {
              const p = videoEl.play();
              if (p && typeof p.catch === "function") {
                p.catch(() => {
                  if (!videoEl.muted) {
                    layer.audioPlaybackBlocked = true;
                    videoEl.muted = true;
                    try {
                      const p2 = videoEl.play();
                      if (p2 && typeof p2.catch === "function") p2.catch(() => {});
                    } catch (_) {}
                  }
                });
              }
              layer.videoState = "active";
            } catch (_) {}
          };
          attemptResume();
          if (typeof videoEl.addEventListener === "function") {
            videoEl.addEventListener("seeked", () => {
              if (videoEl.paused) attemptResume();
            }, { once: true });
          }
          setTimeout(() => {
            if (layer.videoState !== "disposed" && layer.videoEl === videoEl && !layer.videoUnloaded &&
                layer.config?.videoPaused !== true && !globalSettings.pauseAllBackgroundVideos && !isReducedMotionPaused() && !doc.hidden && layer.isIntersecting !== false) {
              const stuckAtEnd = videoEl.ended || (Number.isFinite(videoEl.duration) && videoEl.duration > 0.25 && videoEl.currentTime >= videoEl.duration - 0.35);
              if (videoEl.paused || stuckAtEnd) {
                if (stuckAtEnd) {
                  try { videoEl.currentTime = getSafeLoopStart(); } catch (_) {}
                }
                attemptResume();
              }
            }
          }, 80);
          setTimeout(() => {
            if (layer.videoState !== "disposed" && layer.videoEl === videoEl && !layer.videoUnloaded &&
                layer.config?.videoPaused !== true && !globalSettings.pauseAllBackgroundVideos && !isReducedMotionPaused() && !doc.hidden && layer.isIntersecting !== false) {
              const stillStuckAtEnd = videoEl.ended || (Number.isFinite(videoEl.duration) && videoEl.duration > 0.25 && videoEl.currentTime >= videoEl.duration - 0.25);
              if ((videoEl.paused || stillStuckAtEnd) && layer.objectUrl) {
                // Hard decoder reset if the Firefox blob: decoder stalled at EOF and ignored currentTime = 0
                try {
                  const wasMuted = videoEl.muted;
                  const prevVol = videoEl.volume;
                  const resumeStart = getSafeLoopStart();
                  videoEl.src = layer.objectUrl;
                  videoEl.muted = wasMuted;
                  videoEl.volume = prevVol;
                  videoEl.loop = true;
                  try { videoEl.load(); } catch (_) {}
                  if (resumeStart > 0) {
                    videoEl.addEventListener("loadedmetadata", () => {
                      if (layer.videoState !== "disposed" && layer.videoEl === videoEl && !layer.videoUnloaded) {
                        try { videoEl.currentTime = resumeStart; } catch (_) {}
                      }
                    }, { once: true });
                  }
                  attemptResume();
                } catch (_) {}
              }
            }
          }, 260);
        };

        videoEl.addEventListener("timeupdate", () => {
          if (layer.videoState === "disposed" || layer.videoEl !== videoEl || layer.videoUnloaded) return;
          const interval = Number(layer.config?.rotationIntervalSec || 0);
          const canWaitAndRotate = layer.config?.rotationWaitForVideoEnd === true && interval > 0 && Array.isArray(layer.config?.playlist) && layer.config.playlist.length > 1;
          if (canWaitAndRotate) return;

          const now = Date.now();
          const curTime = Number(videoEl.currentTime || 0);
          const dur = Number(videoEl.duration || 0);
          const userConfiguredEndSec = Math.max(0, finiteNum(layer.config?.videoLoopEndSec, 0));
          const userConfiguredStartSec = Math.max(0, finiteNum(layer.config?.videoLoopStartSec, 0));
          if (userConfiguredEndSec > 0.25 && userConfiguredEndSec > userConfiguredStartSec + 0.2) {
            layer.effectiveVideoEndSec = userConfiguredEndSec;
            layer._userLoopEndActive = true;
          } else if (layer._userLoopEndActive) {
            layer._userLoopEndActive = false;
            layer.effectiveVideoEndSec = null;
          }

          if (userConfiguredStartSec > 0.15 && curTime < userConfiguredStartSec - 0.15 && (!Number.isFinite(dur) || userConfiguredStartSec < dur - 0.25)) {
            try { videoEl.currentTime = userConfiguredStartSec; } catch (_) {}
            return;
          }

          // 1. Detect audio/video track duration mismatch or frozen trailing hold frame
          // (where video frames stop changing for >600ms while audio continues playing).
          // Cut the trailing audio tail and loop immediately where the video ends!
          if (!videoEl.paused && !videoEl.ended && curTime > 1.0 && !layer.effectiveVideoEndSec) {
            const frames = getDecodedVideoFrames();
            if (frames !== null && frames > 0) {
              if (frames !== lastDecodedVideoFrameCount || curTime < lastDecodedVideoFrameTime) {
                lastDecodedVideoFrameCount = frames;
                lastDecodedVideoFrameTime = curTime;
                lastFrameAdvanceTimestamp = now;
              } else if (
                lastFrameAdvanceTimestamp > 0 &&
                now - lastFrameAdvanceTimestamp >= 650 &&
                curTime - lastDecodedVideoFrameTime >= 0.45
              ) {
                layer.effectiveVideoEndSec = Math.max(0.5, lastDecodedVideoFrameTime);
                restartLoopingLayerVideo();
                return;
              }
            }

            // Also sample 8x8 visual pixel hash to catch videos where the encoder baked a static hold frame
            // for the remaining 18s of audio (stopped after 1 clean full loop to avoid ongoing readbacks)
            if (!layer.hasCompletedCleanLoop && Number.isFinite(dur) && dur > 2.5 && dur - curTime > 1.0) {
              const pixHash = computeVisualFrameHash();
              if (pixHash !== null) {
                if (pixHash !== lastVisualPixelHash || curTime < lastVisualPixelTime) {
                  lastVisualPixelHash = pixHash;
                  lastVisualPixelTime = curTime;
                  lastVisualChangeTimestamp = now;
                } else if (
                  lastVisualChangeTimestamp > 0 &&
                  now - lastVisualChangeTimestamp >= 900 &&
                  curTime - lastVisualPixelTime >= 0.8 &&
                  curTime >= Math.min(2.5, dur * 0.2)
                ) {
                  layer.effectiveVideoEndSec = Math.max(0.5, lastVisualPixelTime + 0.1);
                  restartLoopingLayerVideo();
                  return;
                }
              }
            }
          }

          // 2. If we already discovered an earlier video-track EOF on this clip, loop right at that point
          if (layer.effectiveVideoEndSec && curTime >= layer.effectiveVideoEndSec) {
            restartLoopingLayerVideo();
            return;
          }

          // 3. Standard container duration EOF guard
          if (Number.isFinite(dur) && dur > 0.25) {
            if (curTime >= dur - 0.15) {
              layer.hasCompletedCleanLoop = true;
              if (videoEl.ended || videoEl.paused) {
                restartLoopingLayerVideo();
              } else {
                setTimeout(() => {
                  if (layer.videoState === "disposed" || layer.videoEl !== videoEl || layer.videoUnloaded) return;
                  if (!canWaitAndRotate && (videoEl.ended || videoEl.paused || videoEl.currentTime >= videoEl.duration - 0.06)) {
                    restartLoopingLayerVideo();
                  }
                }, 90);
              }
            }
          }
        });
        videoEl.addEventListener("ended", () => {
          if (layer.videoState === "disposed" || layer.videoEl !== videoEl || layer.videoUnloaded) return;
          layer.hasCompletedCleanLoop = true;
          const interval = Number(layer.config?.rotationIntervalSec || 0);
          const canWaitAndRotate = layer.config?.rotationWaitForVideoEnd === true && interval > 0 && Array.isArray(layer.config?.playlist) && layer.config.playlist.length > 1;
          if (canWaitAndRotate && layer.rotationPendingUntilVideoEnds) {
            layer.videoState = "paused";
            advancePlaylistLayer(layer).then(() => rebalanceActiveVideos()).catch(() => {});
          } else if (canWaitAndRotate) {
            layer.videoState = "paused";
            layer.waitingAtEndForRotation = true;
            rebalanceActiveVideos();
          } else {
            // Single video or standard looping playlist: explicitly restart from 0 if the browser
            // fired `ended` on a blob: stream instead of looping seamlessly.
            restartLoopingLayerVideo();
            rebalanceActiveVideos();
          }
          onStatusChange(getDiagnostics());
        });
      } else {
        const divEl = ownerDoc.createElement("div");
        divEl.className = "chameleon-bg-media";
        divEl.setAttribute("data-chameleon-owned", "true");

        if (rec.mediaType === "preset" && isSafeCssGradient(rec.gradient)) {
          const safeGrad = rec.gradient.trim();
          divEl.style.backgroundImage = safeGrad;
          layer.activeGradientStr = safeGrad;
          layer.cachedMediaRgb = extractGradientAverageRgb(safeGrad);
        } else if (blob) {
          const objUrl = acquireObjectUrlForOwner(blob, layer.ownerKey);
          layer.objectUrl = objUrl;
          divEl.style.backgroundImage = `url("${objUrl}")`;
          sampleStaticImageLuminance(layer, objUrl, token);
        }

        layer.videoState = "paused";
        mountMediaElementToStage(layer, divEl);
        layer.mediaEl = divEl;
        layer.videoEl = null;
      }
    }

    // =======================================================================
    // 6b. ADAPTIVE FOREGROUND CONTRAST ENGINE & OPAQUE SURFACE PROTECTION
    // =======================================================================
    const ADAPTIVE_FG_PROPS = [
      "--chameleon-fg-primary",
      "--chameleon-fg-secondary",
      "--chameleon-fg-link",
      "--chameleon-fg-shadow"
    ];

    function sampleCanvasSourceRgb(layer, sourceEl, sourceWidth, sourceHeight) {
      if (!layer || !sourceEl || !sourceWidth || !sourceHeight) return null;
      try {
        const ownerDoc = layer.ownerDoc || doc;
        if (!layer.contrastProbeCanvas) {
          layer.contrastProbeCanvas = ownerDoc.createElement("canvas");
          layer.contrastProbeCanvas.width = 16;
          layer.contrastProbeCanvas.height = 16;
          layer.contrastProbeCtx = layer.contrastProbeCanvas.getContext("2d", { willReadFrequently: true });
        }
        if (!layer.contrastProbeCtx) return null;
        layer.contrastProbeCtx.drawImage(sourceEl, 0, 0, 16, 16);
        const data = layer.contrastProbeCtx.getImageData(0, 0, 16, 16).data;
        if (!data || data.length < 4) return null;

        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let count = 0;
        const lums = [];
        const gridPixels = [];

        for (let i = 0; i < data.length; i += 4) {
          const alpha = data[i + 3];
          gridPixels.push(alpha < 16 ? null : { r: data[i], g: data[i + 1], b: data[i + 2] });
          if (alpha < 16) continue;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          sumR += r;
          sumG += g;
          sumB += b;
          lums.push(computeRelativeLuminance(r, g, b));
          count++;
        }
        if (count === 0) return null;
        layer.cachedPixelGrid = { width: 16, height: 16, pixels: gridPixels };

        const avgLum = lums.reduce((acc, v) => acc + v, 0) / count;
        const meanSq = lums.reduce((acc, v) => acc + Math.pow(v - avgLum, 2), 0) / count;
        return {
          r: sumR / count,
          g: sumG / count,
          b: sumB / count,
          variance: Math.sqrt(meanSq)
        };
      } catch (_) {
        return null;
      }
    }

    function sampleStaticImageLuminance(layer, objUrl, expectedToken) {
      if (!layer || !objUrl) return;
      const ownerWin = layer.ownerWin || win;
      if (!ownerWin || typeof ownerWin.Image !== "function") return;
      try {
        const img = new ownerWin.Image();
        img.onload = () => {
          if (layer.videoState === "disposed" || layer.opToken !== expectedToken) return;
          const sampled = sampleCanvasSourceRgb(layer, img, img.naturalWidth || img.width, img.naturalHeight || img.height);
          if (sampled) {
            layer.cachedMediaRgb = sampled;
            if (layer.config?.textContrastMode === "dynamic-invert") {
              refreshAdaptiveForegroundContrast(layer);
            }
          }
        };
        img.onerror = () => {};
        img.src = objUrl;
      } catch (_) {}
    }

    function clearLocalContrastAnnotations(layer) {
      if (!layer?.localContrastEls) return;
      for (const el of layer.localContrastEls) {
        if (el && typeof el.removeAttribute === "function") {
          el.removeAttribute("data-chameleon-local-polarity");
          el.removeAttribute("data-chameleon-local-busy");
        }
      }
      layer.localContrastEls.clear();
    }

    function sampleRegionRgbFromPixelGrid(layer, rect, containerRect) {
      const grid = layer?.cachedPixelGrid;
      if (!grid || !Array.isArray(grid.pixels) || !containerRect || containerRect.width <= 0 || containerRect.height <= 0) {
        return null;
      }
      const nx0 = Math.max(0, Math.min(1, (rect.left - containerRect.left) / containerRect.width));
      const nx1 = Math.max(0, Math.min(1, (rect.right - containerRect.left) / containerRect.width));
      const ny0 = Math.max(0, Math.min(1, (rect.top - containerRect.top) / containerRect.height));
      const ny1 = Math.max(0, Math.min(1, (rect.bottom - containerRect.top) / containerRect.height));
      const gx0 = Math.max(0, Math.min(grid.width - 1, Math.floor(nx0 * grid.width)));
      const gx1 = Math.max(gx0, Math.min(grid.width - 1, Math.floor(nx1 * grid.width)));
      const gy0 = Math.max(0, Math.min(grid.height - 1, Math.floor(ny0 * grid.height)));
      const gy1 = Math.max(gy0, Math.min(grid.height - 1, Math.floor(ny1 * grid.height)));
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let cnt = 0;
      const lums = [];
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const cell = grid.pixels[gy * grid.width + gx];
          if (!cell) continue;
          sumR += cell.r;
          sumG += cell.g;
          sumB += cell.b;
          lums.push(computeRelativeLuminance(cell.r, cell.g, cell.b));
          cnt++;
        }
      }
      if (cnt === 0) return null;
      const avgLum = lums.reduce((acc, v) => acc + v, 0) / cnt;
      const meanSq = lums.reduce((acc, v) => acc + Math.pow(v - avgLum, 2), 0) / cnt;
      return {
        r: sumR / cnt,
        g: sumG / cnt,
        b: sumB / cnt,
        variance: Math.sqrt(meanSq)
      };
    }

    function applyPerElementAdaptiveContrast(layer) {
      if (!layer || !layer.targetEl || !layer.cachedPixelGrid || typeof layer.targetEl.querySelectorAll !== "function") {
        clearLocalContrastAnnotations(layer);
        return;
      }
      const ownerWin = layer.ownerWin || win;
      const vw = Number(ownerWin?.innerWidth) || 1280;
      const vh = Number(ownerWin?.innerHeight) || 720;
      const refEl = layer.stageEl && typeof layer.stageEl.getBoundingClientRect === "function"
        ? layer.stageEl
        : layer.targetEl;
      let containerRect = null;
      try {
        containerRect = refEl.getBoundingClientRect();
      } catch (_) {}
      if (!containerRect || containerRect.width <= 0 || containerRect.height <= 0) {
        containerRect = { left: 0, top: 0, width: vw, height: vh };
      }

      if (!layer.localContrastEls) layer.localContrastEls = new Set();
      const nextAnnotated = new Set();
      const selector = "h1,h2,h3,h4,h5,h6,p,span,a,li,label,dt,dd,blockquote,td,th,strong,em,small,figcaption,summary,button,[role='button']";
      const candidates = layer.targetEl.querySelectorAll(selector);
      const maxCheck = Math.min(candidates.length, 220);

      for (let i = 0; i < maxCheck; i++) {
        const el = candidates[i];
        if (!el || el.nodeType !== 1) continue;
        if (el.closest("[data-chameleon-owned='true']") || el.closest("[data-chameleon-opaque-surface]")) continue;
        if (el.closest("pre, code, input, textarea, select, [contenteditable]:not([contenteditable='false'])")) continue;
        let rect = null;
        try { rect = el.getBoundingClientRect(); } catch (_) { rect = null; }
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) continue;
        const localSample = sampleRegionRgbFromPixelGrid(layer, rect, containerRect);
        if (!localSample) continue;
        const localEffective = compositeLayerEffectiveLuminance(localSample, layer.config, layer.baseSurfaceRgb);
        const prevLocal = el.getAttribute("data-chameleon-local-polarity");
        const localPalette = selectAdaptiveForegroundPalette(localEffective.luminance, localEffective.variance, prevLocal);
        const isBusy = localEffective.variance >= 0.08;
        if (prevLocal !== localPalette.polarity) {
          el.setAttribute("data-chameleon-local-polarity", localPalette.polarity);
        }
        if (isBusy) el.setAttribute("data-chameleon-local-busy", "true");
        else el.removeAttribute("data-chameleon-local-busy");
        nextAnnotated.add(el);
      }

      for (const prevEl of layer.localContrastEls) {
        if (!nextAnnotated.has(prevEl) && prevEl && typeof prevEl.removeAttribute === "function") {
          prevEl.removeAttribute("data-chameleon-local-polarity");
          prevEl.removeAttribute("data-chameleon-local-busy");
        }
      }
      layer.localContrastEls = nextAnnotated;
    }

    function refreshAdaptiveForegroundContrast(layer) {
      if (!layer || layer.videoState === "disposed" || !layer.targetEl) return;
      if (String(layer.config?.textContrastMode || "none") !== "dynamic-invert") return;

      if (layer.videoEl && layer.videoEl.videoWidth > 0 && layer.videoEl.videoHeight > 0) {
        const liveSample = sampleCanvasSourceRgb(layer, layer.videoEl, layer.videoEl.videoWidth, layer.videoEl.videoHeight);
        if (liveSample) {
          layer.cachedMediaRgb = liveSample;
        }
      }

      const rawSample = layer.cachedMediaRgb || (layer.activeGradientStr ? extractGradientAverageRgb(layer.activeGradientStr) : null);
      const effective = compositeLayerEffectiveLuminance(rawSample, layer.config, layer.baseSurfaceRgb);
      const palette = selectAdaptiveForegroundPalette(effective.luminance, effective.variance, layer.lastAdaptivePolarity);
      layer.lastAdaptivePolarity = palette.polarity;

      const paletteKey = `${palette.polarity}|${palette.primary}|${palette.secondary}|${palette.link}|${palette.shadow}`;
      if (layer.lastAppliedPaletteKey !== paletteKey || layer.targetEl.getAttribute("data-chameleon-fg-polarity") !== palette.polarity) {
        layer.lastAppliedPaletteKey = paletteKey;
        layer.targetEl.setAttribute("data-chameleon-fg-polarity", palette.polarity);
        setRecordedInlineStyle(layer.targetEl, "--chameleon-fg-primary", palette.primary, "", layer.compId);
        setRecordedInlineStyle(layer.targetEl, "--chameleon-fg-secondary", palette.secondary, "", layer.compId);
        setRecordedInlineStyle(layer.targetEl, "--chameleon-fg-link", palette.link, "", layer.compId);
        setRecordedInlineStyle(layer.targetEl, "--chameleon-fg-shadow", palette.shadow, "", layer.compId);
      }
      applyPerElementAdaptiveContrast(layer);
    }

    function startAdaptiveContrastStream(layer) {
      if (!layer || layer.videoState === "disposed") return;
      const ownerWin = layer.ownerWin || win;
      if (ownerWin && typeof ownerWin.addEventListener === "function" && !layer.adaptiveViewportHandler) {
        layer.adaptiveViewportHandler = () => {
          if (layer.adaptiveScrollTimer) return;
          layer.adaptiveScrollTimer = setTimeout(() => {
            layer.adaptiveScrollTimer = null;
            if (layer.videoState !== "disposed" && String(layer.config?.textContrastMode || "none") === "dynamic-invert") {
              applyPerElementAdaptiveContrast(layer);
            }
          }, 140);
        };
        ownerWin.addEventListener("scroll", layer.adaptiveViewportHandler, { passive: true });
        ownerWin.addEventListener("resize", layer.adaptiveViewportHandler, { passive: true });
      }
      if (layer.mediaType !== "video" || !layer.videoEl) {
        if (layer.adaptiveContrastTimer) {
          clearInterval(layer.adaptiveContrastTimer);
          layer.adaptiveContrastTimer = null;
        }
        refreshAdaptiveForegroundContrast(layer);
        return;
      }
      refreshAdaptiveForegroundContrast(layer);
      if (layer.adaptiveContrastTimer) {
        clearInterval(layer.adaptiveContrastTimer);
        layer.adaptiveContrastTimer = null;
      }
      layer.adaptiveContrastTimer = setInterval(() => {
        if (
          layer.videoState === "disposed" ||
          String(layer.config?.textContrastMode || "none") !== "dynamic-invert" ||
          layer.mediaType !== "video" ||
          !layer.videoEl
        ) {
          stopAdaptiveContrastStream(layer);
          return;
        }
        if (doc.hidden || layer.isIntersecting === false || layer.videoEl.paused) return;
        refreshAdaptiveForegroundContrast(layer);
      }, 450);
    }

    function stopAdaptiveContrastStream(layer) {
      if (!layer) return;
      if (layer.adaptiveContrastTimer) {
        clearInterval(layer.adaptiveContrastTimer);
        layer.adaptiveContrastTimer = null;
      }
      if (layer.adaptiveScrollTimer) {
        clearTimeout(layer.adaptiveScrollTimer);
        layer.adaptiveScrollTimer = null;
      }
      const ownerWin = layer.ownerWin || win;
      if (layer.adaptiveViewportHandler && ownerWin && typeof ownerWin.removeEventListener === "function") {
        ownerWin.removeEventListener("scroll", layer.adaptiveViewportHandler);
        ownerWin.removeEventListener("resize", layer.adaptiveViewportHandler);
        layer.adaptiveViewportHandler = null;
      }
      clearLocalContrastAnnotations(layer);
      layer.lastAdaptivePolarity = null;
      layer.lastAppliedPaletteKey = null;
      if (layer.targetEl) {
        layer.targetEl.removeAttribute("data-chameleon-fg-polarity");
        for (const prop of ADAPTIVE_FG_PROPS) {
          restoreElementInlineStyleProperty(layer.targetEl, prop, layer.compId);
        }
      }
    }

    function isElementOpaqueSurface(el, ownerWin, layer) {
      if (!el || el.nodeType !== 1 || el === layer.targetEl) return false;
      if (typeof el.hasAttribute === "function" && el.hasAttribute("data-chameleon-owned")) return false;
      if (layer.softenedAncestors && layer.softenedAncestors.includes(el)) return false;
      if (!ownerWin || typeof ownerWin.getComputedStyle !== "function") return false;
      try {
        const cs = ownerWin.getComputedStyle(el);
        if (!cs) return false;
        const parsed = parseCssColorToRgba(cs.backgroundColor);
        if (parsed && parsed.a >= 0.78) return true;
        if (cs.backgroundImage && cs.backgroundImage !== "none") return true;
      } catch (_) {}
      return false;
    }

    function scanOpaqueSurfaces(layer) {
      if (!layer || layer.videoState === "disposed" || !layer.targetEl) return;
      if (layer.config && layer.config.softenOpaqueWrappers !== false && (layer.mode === "mode-a" || layer.mode === "mode-b")) {
        softenLayoutShellWrappers(layer);
      }
      if (typeof layer.targetEl.querySelectorAll !== "function") return;
      const ownerWin = layer.ownerWin || win;
      if (!ownerWin || typeof ownerWin.getComputedStyle !== "function") return;

      const nextOpaque = new Set();
      // Scan major structural containers, dialogs, and direct body/target children first so
      // modals and large opaque page sections are protected before hitting the per-pass element cap.
      const structural = layer.targetEl.querySelectorAll(
        "main, header, footer, nav, aside, section, article, dialog, form, details, figure, fieldset, [role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox'], [aria-modal='true']"
      );
      const secondary = layer.targetEl.querySelectorAll(
        "div, ul, li, button, a, label, span, p, pre, code, blockquote, table, tr, td, th"
      );
      const seen = new Set();
      const candidates = [];
      for (let i = 0; i < structural.length; i++) {
        const el = structural[i];
        if (!seen.has(el)) { seen.add(el); candidates.push(el); }
      }
      for (const child of layer.targetEl.children || []) {
        if (!seen.has(child)) { seen.add(child); candidates.push(child); }
      }
      for (let i = 0; i < secondary.length && candidates.length < 1600; i++) {
        const el = secondary[i];
        if (!seen.has(el)) { seen.add(el); candidates.push(el); }
      }
      const limit = Math.min(candidates.length, 1600);

      // Pass 1 (Read-only): evaluate computed styles without mutating DOM attributes
      for (let i = 0; i < limit; i++) {
        const el = candidates[i];
        if (!el || el.nodeType !== 1) continue;
        // Skip descendants of an already-tagged opaque ancestor to avoid redundant style lookups
        let parent = el.parentElement;
        let insideOpaque = false;
        while (parent && parent !== layer.targetEl) {
          if (nextOpaque.has(parent)) {
            insideOpaque = true;
            break;
          }
          parent = parent.parentElement;
        }
        if (insideOpaque) continue;

        if (isElementOpaqueSurface(el, ownerWin, layer)) {
          nextOpaque.add(el);
        }
      }

      // Pass 2 (Write-only): apply/remove attributes cleanly while preserving "hover"
      for (const el of nextOpaque) {
        const existingAttr = el.getAttribute("data-chameleon-opaque-surface");
        if (existingAttr !== "true" && existingAttr !== "hover") {
          el.setAttribute("data-chameleon-opaque-surface", "true");
        }
      }

      for (const prevEl of Array.from(layer.opaqueSurfaceEls || [])) {
        if (!nextOpaque.has(prevEl)) {
          try {
            if (prevEl.getAttribute("data-chameleon-opaque-surface") === "true") {
              prevEl.removeAttribute("data-chameleon-opaque-surface");
            }
          } catch (_) {}
        }
      }
      layer.opaqueSurfaceEls = nextOpaque;
    }

    function attachOpaqueSurfaceProtection(layer) {
      if (!layer || layer.videoState === "disposed" || !layer.targetEl) return;
      scanOpaqueSurfaces(layer);

      const ownerWin = layer.ownerWin || win;
      if (!layer.opaqueSurfaceObserver && ownerWin && typeof ownerWin.MutationObserver === "function") {
        try {
          layer.opaqueSurfaceObserver = new ownerWin.MutationObserver((mutations) => {
            if (layer.videoState === "disposed") return;
            const hasRelevantMutation = Array.isArray(mutations) && mutations.some((m) => {
              if (!m || !m.target) return false;
              if (m.target === layer.targetEl && m.type === "attributes") return false;
              if (typeof m.target.hasAttribute === "function" && m.target.hasAttribute("data-chameleon-owned")) return false;
              return true;
            });
            if (!hasRelevantMutation) return;
            const now = Date.now();
            if (!layer.opaqueSurfaceFirstPendingAt) {
              layer.opaqueSurfaceFirstPendingAt = now;
            }
            const elapsed = now - layer.opaqueSurfaceFirstPendingAt;
            if (elapsed >= 900) {
              if (layer.opaqueSurfaceScanTimer) {
                clearTimeout(layer.opaqueSurfaceScanTimer);
                layer.opaqueSurfaceScanTimer = null;
              }
              layer.opaqueSurfaceFirstPendingAt = 0;
              scanOpaqueSurfaces(layer);
            } else {
              const delay = Math.min(250, 900 - elapsed);
              if (layer.opaqueSurfaceScanTimer) clearTimeout(layer.opaqueSurfaceScanTimer);
              layer.opaqueSurfaceScanTimer = setTimeout(() => {
                layer.opaqueSurfaceScanTimer = null;
                layer.opaqueSurfaceFirstPendingAt = 0;
                scanOpaqueSurfaces(layer);
              }, delay);
            }
          });
          layer.opaqueSurfaceObserver.observe(layer.targetEl, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["class", "style"]
          });
        } catch (_) {}
      }

      if (!layer.opaqueSurfacePointerOverHandler && typeof layer.targetEl.addEventListener === "function") {
        layer.opaqueSurfacePointerOverHandler = (evt) => {
          if (layer.videoState === "disposed") return;
          let node = evt && evt.target;
          for (let depth = 0; depth < 4 && node && node !== layer.targetEl; depth++) {
            if (node.nodeType === 1 && !node.hasAttribute("data-chameleon-opaque-surface")) {
              if (isElementOpaqueSurface(node, ownerWin, layer)) {
                node.setAttribute("data-chameleon-opaque-surface", "hover");
                layer.hoverOpaqueEls.add(node);
                break;
              }
            }
            node = node.parentElement;
          }
        };

        layer.opaqueSurfacePointerOutHandler = () => {
          if (layer.videoState === "disposed" || !layer.hoverOpaqueEls || layer.hoverOpaqueEls.size === 0) return;
          for (const el of Array.from(layer.hoverOpaqueEls)) {
            let stillHovered = false;
            try {
              stillHovered = typeof el.matches === "function" && el.matches(":hover");
            } catch (_) {}
            if (!stillHovered || !isElementOpaqueSurface(el, ownerWin, layer)) {
              try {
                if (el.getAttribute("data-chameleon-opaque-surface") === "hover") {
                  el.removeAttribute("data-chameleon-opaque-surface");
                }
              } catch (_) {}
              layer.hoverOpaqueEls.delete(el);
            }
          }
        };

        layer.targetEl.addEventListener("pointerover", layer.opaqueSurfacePointerOverHandler, { passive: true });
        layer.targetEl.addEventListener("pointerout", layer.opaqueSurfacePointerOutHandler, { passive: true });
      }
    }

    function detachOpaqueSurfaceProtection(layer) {
      if (!layer) return;
      if (layer.opaqueSurfaceScanTimer) {
        clearTimeout(layer.opaqueSurfaceScanTimer);
        layer.opaqueSurfaceScanTimer = null;
      }
      layer.opaqueSurfaceFirstPendingAt = 0;
      if (layer.opaqueSurfaceObserver) {
        try { layer.opaqueSurfaceObserver.disconnect(); } catch (_) {}
        layer.opaqueSurfaceObserver = null;
      }
      if (layer.targetEl && typeof layer.targetEl.removeEventListener === "function") {
        if (layer.opaqueSurfacePointerOverHandler) {
          layer.targetEl.removeEventListener("pointerover", layer.opaqueSurfacePointerOverHandler);
          layer.opaqueSurfacePointerOverHandler = null;
        }
        if (layer.opaqueSurfacePointerOutHandler) {
          layer.targetEl.removeEventListener("pointerout", layer.opaqueSurfacePointerOutHandler);
          layer.opaqueSurfacePointerOutHandler = null;
        }
      }
      for (const el of Array.from(layer.opaqueSurfaceEls || [])) {
        try { el.removeAttribute("data-chameleon-opaque-surface"); } catch (_) {}
      }
      if (layer.opaqueSurfaceEls) layer.opaqueSurfaceEls.clear();
      for (const el of Array.from(layer.hoverOpaqueEls || [])) {
        try { el.removeAttribute("data-chameleon-opaque-surface"); } catch (_) {}
      }
      if (layer.hoverOpaqueEls) layer.hoverOpaqueEls.clear();
    }

    function applyVisualAdjustments(layer) {
      if (!layer || !layer.config || layer.videoState === "disposed") return;
      const cfg = layer.config;

      const opacity = Math.min(100, Math.max(0, finiteNum(cfg.opacity, 85))) / 100;
      const brightness = Math.min(300, Math.max(0, finiteNum(cfg.brightness, 100)));
      const contrast = Math.min(300, Math.max(0, finiteNum(cfg.contrast, 100)));
      const saturation = Math.min(300, Math.max(0, finiteNum(cfg.saturation, 100)));
      const blur = Math.min(48, Math.max(0, finiteNum(cfg.blur, 0)));
      const tintOpacity = Math.min(95, Math.max(0, finiteNum(cfg.tintOpacity, 20))) / 100;
      const tintColor = cfg.tintColor || "#0f172a";
      const fitMode = ALLOWED_FIT_MODES.has(cfg.fitMode) ? cfg.fitMode : "cover";
      const framing = globalScope.ChameleonStorageService?.normalizeMediaFraming(cfg) || { zoom: 100, x: 50, y: 50 };
      const effectiveFitMode = (framing.zoom < 100 && fitMode === "cover") ? "contain" : fitMode;
      const rotationDeg = Math.max(-180, Math.min(180, finiteNum(cfg.rotationDeg, 0)));
      const scaleFactor = framing.zoom <= 0 ? 0.002 : (framing.zoom / 100);
      const framingPosition = `${framing.x}% ${framing.y}%`;
      const cssBgSize = effectiveFitMode === "repeat"
        ? "280px auto"
        : (effectiveFitMode === "fill" ? "100% 100%" : (effectiveFitMode === "none" ? "auto" : (effectiveFitMode === "scale-down" ? "contain" : effectiveFitMode)));

      const filterParts = [];
      if (brightness !== 100) filterParts.push(`brightness(${brightness}%)`);
      if (contrast !== 100) filterParts.push(`contrast(${contrast}%)`);
      if (saturation !== 100) filterParts.push(`saturate(${saturation}%)`);
      if (blur > 0) filterParts.push(`blur(${blur}px)`);
      const filterString = filterParts.length > 0 ? filterParts.join(" ") : "none";

      if (layer.mode === "mode-c") {
        setRecordedInlineStyle(layer.targetEl, "background-size", effectiveFitMode === "repeat" ? "280px auto" : (framing.zoom === 100 ? cssBgSize : `${framing.zoom}% auto`), "important", layer.hostCompId || layer.compId);
        setRecordedInlineStyle(layer.targetEl, "background-repeat", effectiveFitMode === "repeat" ? "repeat" : "no-repeat", "important", layer.hostCompId || layer.compId);
        setRecordedInlineStyle(layer.targetEl, "background-position", framingPosition, "important", layer.hostCompId || layer.compId);
        return;
      }

      if (layer.mediaEl) {
        layer.mediaEl.style.setProperty("opacity", String(opacity), "important");
        layer.mediaEl.style.setProperty("filter", filterString, "important");
        layer.mediaEl.style.setProperty("transform-origin", framingPosition, "important");
        const transformStr = rotationDeg !== 0
          ? `scale(${scaleFactor}) rotate(${rotationDeg}deg)`
          : `scale(${scaleFactor})`;
        layer.mediaEl.style.setProperty("transform", transformStr, "important");
        layer.mediaEl.style.setProperty("z-index", String(layer.stackZ ?? layer.groupIndex ?? 0), "important");

        if (layer.mediaEl.tagName === "VIDEO") {
          layer.mediaEl.style.setProperty("object-fit", effectiveFitMode === "repeat" ? "cover" : effectiveFitMode, "important");
          layer.mediaEl.style.setProperty("object-position", framingPosition, "important");
          layer.mediaEl.volume = Math.max(0, Math.min(1, finiteNum(cfg.videoVolume, 35) / 100));
        } else {
          if (effectiveFitMode === "repeat") {
            layer.mediaEl.style.setProperty("background-size", "300px auto", "important");
            layer.mediaEl.style.setProperty("background-repeat", "repeat", "important");
          } else {
            layer.mediaEl.style.setProperty("background-size", cssBgSize, "important");
            layer.mediaEl.style.setProperty("background-repeat", "no-repeat", "important");
            layer.mediaEl.style.setProperty("background-position", framingPosition, "important");
          }
        }
      }

      if (layer.mode === "mode-b" && layer.host && layer.host.scrollStageEl && layer.host.stageEl) {
        let scrollHasSticker = false;
        let stickyHasSticker = false;
        for (const key of layer.host.childLayerKeys || []) {
          const sibling = activeLayers.get(key);
          if (!sibling || sibling.videoState === "disposed") continue;
          const sibRole = sibling.layerRole || classifyGroupRole(sibling.config);
          if (sibRole === "sticker") {
            if (sibling.config?.stickyPosition === true) stickyHasSticker = true;
            else scrollHasSticker = true;
          }
        }
        if (scrollHasSticker && !stickyHasSticker) {
          layer.host.scrollStageEl.style.setProperty("z-index", "2", "important");
          layer.host.stageEl.style.setProperty("z-index", "1", "important");
        } else {
          layer.host.scrollStageEl.style.setProperty("z-index", "0", "important");
          layer.host.stageEl.style.setProperty("z-index", "1", "important");
        }
      }

      if (layer.isPrimaryGroup === false) {
        return;
      }

      const hostHasBackground = cfg._hostHasBackground !== false;
      if (layer.tintEl) {
        layer.tintEl.style.setProperty("z-index", "100", "important");
        if (!hostHasBackground) {
          layer.tintEl.style.setProperty("background-color", "transparent", "important");
          layer.tintEl.style.removeProperty("backdrop-filter");
        } else {
          layer.tintEl.style.setProperty("background-color", hexToRgba(tintColor, tintOpacity), "important");
          const backdropBlurPx = Math.max(0, Math.min(24, finiteNum(cfg.backdropBlurPx, 0)));
          if (backdropBlurPx > 0) {
            layer.tintEl.style.setProperty("backdrop-filter", `blur(${backdropBlurPx}px)`, "important");
          } else {
            layer.tintEl.style.removeProperty("backdrop-filter");
          }
        }
      }

      if (layer.targetEl) {
        const textContrastMode = hostHasBackground ? String(cfg.textContrastMode || "none") : "none";
        if (textContrastMode === "dynamic-invert") {
          restoreElementInlineStyleProperty(layer.targetEl, "color", layer.compId);
          restoreElementInlineStyleProperty(layer.targetEl, "text-shadow", layer.compId);
          layer.targetEl.setAttribute("data-chameleon-text-contrast", "dynamic-invert");
          attachOpaqueSurfaceProtection(layer);
          startAdaptiveContrastStream(layer);
        } else {
          stopAdaptiveContrastStream(layer);
          if (textContrastMode === "pixel-invert") {
            restoreElementInlineStyleProperty(layer.targetEl, "color", layer.compId);
            restoreElementInlineStyleProperty(layer.targetEl, "text-shadow", layer.compId);
            layer.targetEl.setAttribute("data-chameleon-text-contrast", "pixel-invert");
            attachOpaqueSurfaceProtection(layer);
          } else if (textContrastMode === "auto-shadow") {
            restoreElementInlineStyleProperty(layer.targetEl, "color", layer.compId);
            layer.targetEl.setAttribute("data-chameleon-text-contrast", "auto-shadow");
            attachOpaqueSurfaceProtection(layer);
            setRecordedInlineStyle(layer.targetEl, "text-shadow", "0 1px 3px rgba(2, 6, 23, 0.88), 0 0 10px rgba(2, 6, 23, 0.55)", "important", layer.compId);
          } else if (textContrastMode === "light-halo") {
            restoreElementInlineStyleProperty(layer.targetEl, "color", layer.compId);
            layer.targetEl.setAttribute("data-chameleon-text-contrast", "light-halo");
            attachOpaqueSurfaceProtection(layer);
            setRecordedInlineStyle(layer.targetEl, "text-shadow", "0 1px 3px rgba(255, 255, 255, 0.95), 0 0 10px rgba(255, 255, 255, 0.72)", "important", layer.compId);
          } else if (textContrastMode === "force-light") {
            restoreElementInlineStyleProperty(layer.targetEl, "color", layer.compId);
            layer.targetEl.setAttribute("data-chameleon-text-contrast", "force-light");
            attachOpaqueSurfaceProtection(layer);
            setRecordedInlineStyle(layer.targetEl, "text-shadow", "0 1px 3px rgba(2, 6, 23, 0.92), 0 0 10px rgba(2, 6, 23, 0.62)", "important", layer.compId);
          } else {
            detachOpaqueSurfaceProtection(layer);
            layer.targetEl.removeAttribute("data-chameleon-text-contrast");
            restoreElementInlineStyleProperty(layer.targetEl, "color", layer.compId);
            restoreElementInlineStyleProperty(layer.targetEl, "text-shadow", layer.compId);
          }
        }
      }
    }

    // =======================================================================
    // 7. IDEMPOTENT LAYER REMOVAL & FULL TEARDOWN
    // =======================================================================
    function removeLayer(compId) {
      const layer = activeLayers.get(compId);
      if (!layer) return;

      layer.videoState = "disposed";
      layer.opToken++;

      if (layer.abortController) {
        try { layer.abortController.abort(); } catch (_) {}
        layer.abortController = null;
      }
      layer.inFlightLoadPromise = null;

      if (layer.videoEl) {
        if (videoPlaybackManager) {
          videoPlaybackManager.unregisterVideo(compId);
        }
        layer.videoEl.pause();
        layer.videoEl.removeAttribute("src");
        try {
          layer.videoEl.load();
        } catch (_) {}
      }

      releaseObjectUrlForOwner(layer.ownerKey);
      layer.objectUrl = null;

      stopAdaptiveContrastStream(layer);
      detachOpaqueSurfaceProtection(layer);

      if (layer.mediaEl) {
        layer.mediaEl.remove();
        layer.mediaEl = null;
        layer.videoEl = null;
      }

      const hostCompId = layer.hostCompId || compId;
      const host = layer.host || hostContainers.get(hostCompId);
      if (host && host.childLayerKeys) {
        host.childLayerKeys.delete(compId);
      }
      const isLastGroupForHost = !host || host.childLayerKeys.size === 0;

      if (isLastGroupForHost) {
        if (layer.targetEl) {
          if (sharedIntersectionObserver) {
            try { sharedIntersectionObserver.unobserve(layer.targetEl); } catch (_) {}
          }
          if (sharedResizeObserver) {
            try { sharedResizeObserver.unobserve(layer.targetEl); } catch (_) {}
          }
          if (layer.scrollSyncHandler && typeof layer.targetEl.removeEventListener === "function") {
            try { layer.targetEl.removeEventListener("scroll", layer.scrollSyncHandler); } catch (_) {}
            layer.scrollSyncHandler = null;
          }
          if (layer.winResizeHandler && layer.ownerWin && typeof layer.ownerWin.removeEventListener === "function") {
            try { layer.ownerWin.removeEventListener("resize", layer.winResizeHandler); } catch (_) {}
            layer.winResizeHandler = null;
          }
          layer.targetEl.removeAttribute("data-chameleon-text-contrast");
          layer.targetEl.removeAttribute("data-chameleon-fg-polarity");
          restoreElementInlineStyles(layer.targetEl, hostCompId);
          restoreElementInlineStyles(layer.targetEl, compId);
        }

        if (layer.mode === "mode-a") {
          const ownerDoc = layer.ownerDoc || doc;
          restoreElementInlineStyles(ownerDoc.documentElement, hostCompId);
          restoreElementInlineStyles(ownerDoc.body, hostCompId);
          restoreElementInlineStyles(ownerDoc.documentElement, compId);
          restoreElementInlineStyles(ownerDoc.body, compId);
        }

        clearHydrationSoftenTimer(layer);
        for (const anc of layer.softenedAncestors || []) {
          restoreElementInlineStyles(anc, hostCompId);
          restoreElementInlineStyles(anc, compId);
        }
        layer.softenedAncestors = [];
        if (layer.softenedShellMeta) layer.softenedShellMeta.clear();

        if (host?.wrapEl) {
          host.wrapEl.remove();
        } else if (layer.wrapEl) {
          layer.wrapEl.remove();
        }
        if (host?.scrollWrapEl) {
          host.scrollWrapEl.remove();
        }
        hostContainers.delete(hostCompId);
      }

      activeLayers.delete(compId);
      removeUnusedFrameStylesheet(layer.ownerDoc);
      ensureUnifiedScheduler();
    }

    function teardownAllLayers() {
      applyRunToken += 1;
      for (const compId of Array.from(activeLayers.keys())) {
        removeLayer(compId);
      }
      for (const host of Array.from(hostContainers.values())) {
        try { host.wrapEl?.remove(); } catch (_) {}
        try { host.scrollWrapEl?.remove(); } catch (_) {}
      }
      hostContainers.clear();
      for (const frameDoc of Array.from(injectedFrameStyleDocs)) {
        try { frameDoc.getElementById("chameleon-frame-layer-styles")?.remove(); } catch (_) {}
      }
      injectedFrameStyleDocs.clear();
      revokeAllObjectUrls();

      for (const el of Array.from(originalStylesMap.keys())) {
        restoreElementInlineStyles(el, null);
      }
      originalStylesMap.clear();

      if (unifiedSchedulerTimer) {
        clearInterval(unifiedSchedulerTimer);
        unifiedSchedulerTimer = null;
      }
    }

    function destroyAll() {
      if (videoPlaybackManager) {
        try { videoPlaybackManager.destroy(); } catch (_) {}
      }
      teardownAllLayers();
      if (sharedIntersectionObserver) {
        sharedIntersectionObserver.disconnect();
        sharedIntersectionObserver = null;
      }
      if (sharedResizeObserver) {
        sharedResizeObserver.disconnect();
        sharedResizeObserver = null;
      }
      if (visibilityListenerBound && doc.removeEventListener) {
        doc.removeEventListener("visibilitychange", onDocumentVisibilityChange);
        visibilityListenerBound = false;
      }
    }

    async function requestAudiblePlayback(compId) {
      const layer = activeLayers.get(compId);
      if (!layer || layer.videoState === "disposed" || !layer.videoEl || layer.videoUnloaded) return { ok: false, error: "No active background video was found for this component." };
      if (globalSettings.pauseAllBackgroundVideos || doc.hidden || layer.config?.videoPaused === true) return { ok: false, error: "Resume this background video before enabling audio." };
      layer.audioPlaybackBlocked = false;
      layer.config.videoMuted = false;
      layer.config.videoAudioRequestedAt = Date.now();
      if (videoPlaybackManager) {
        videoPlaybackManager.setUserMute(compId, false);
      }
      layer.videoEl.muted = false;
      layer.videoEl.volume = Math.max(0, Math.min(1, Number(layer.config.videoVolume ?? 35) / 100));
      try {
        await layer.videoEl.play();
        layer.videoState = "active";
        await rebalanceActiveVideos();
        return { ok: true, compId };
      } catch (error) {
        layer.videoEl.muted = true; layer.audioPlaybackBlocked = true; layer.videoState = layer.videoEl.paused ? "paused" : "active";
        if (videoPlaybackManager) {
          videoPlaybackManager.showInPageAudioPrompt(compId);
        }
        await rebalanceActiveVideos();
        return { ok: false, error: error?.message || "The browser blocked background audio." };
      }
    }

    function getDiagnostics() {
      const activeList = [];
      let playingVideos = 0;
      for (const [id, layer] of activeLayers.entries()) {
        const isPlaying = Boolean(layer.videoEl && !layer.videoEl.paused && layer.videoState === "active");
        if (isPlaying) playingVideos++;
        const vmState = videoPlaybackManager ? videoPlaybackManager.getVideoState(id) : null;
        activeList.push({
          compId: id,
          mode: layer.mode,
          activeMediaId: layer.activeMediaId,
          mediaType: layer.mediaType,
          videoState: layer.videoState,
          videoUnloaded: layer.videoUnloaded,
          videoPausedByUser: layer.config?.videoPaused === true,
          videoMutedPreference: layer.config?.videoMuted !== false,
          videoVolume: Math.max(0, Math.min(100, Number(layer.config?.videoVolume ?? 35))),
          audioPlaybackBlocked: layer.audioPlaybackBlocked === true,
          isPlaying,
          statusLabel: vmState?.statusLabel || (layer.audioPlaybackBlocked ? "audio-blocked" : (isPlaying ? (layer.config?.videoMuted !== false ? "playing-muted" : "playing-audio") : "paused-by-user")),
          detailedVideoState: vmState
        });
      }
      return {
        activeLayerCount: activeLayers.size,
        allocatedObjectUrlCount: urlToConsumers.size,
        modifiedStyleElementCount: originalStylesMap.size,
        playingVideoCount: playingVideos,
        pauseAllBackgroundVideos: globalSettings.pauseAllBackgroundVideos === true,
        audibleOwnerCompId,
        videoStates: videoPlaybackManager ? videoPlaybackManager.getAllVideoStates() : {},
        activeLayers: activeList,
        resolutionStatuses: Array.from(componentResolutionStatus.values()),
        restorationConflicts: [...restorationConflicts]
      };
    }

    function clearRestorationConflicts() {
      restorationConflicts.length = 0;
    }

    function hexToRgba(hex, alpha) {
      const clean = String(hex || "#0f172a").replace("#", "").trim();
      const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean.padEnd(6, "0");
      const num = parseInt(full.slice(0, 6), 16) || 0;
      const r = (num >> 16) & 255;
      const g = (num >> 8) & 255;
      const b = num & 255;
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }

    return {
      applySiteCustomizations,
      removeLayer,
      teardownAllLayers,
      destroyAll,
      tickUnifiedPlaylistScheduler,
      rebalanceActiveVideos,
      getDiagnostics,
      clearRestorationConflicts,
      requestAudiblePlayback,
      videoPlaybackManager,
      getActiveLayers: () => activeLayers,
      getAllocatedObjectUrls: () => new Set(urlToConsumers.keys()),
      setRecordedInlineStyle,
      restoreElementInlineStyles
    };
  }

  const RendererEngine = {
    createBackgroundRenderer,
    parseCssColorToRgba,
    computeRelativeLuminance,
    computeContrastRatio,
    extractGradientAverageRgb,
    compositeLayerEffectiveLuminance,
    selectAdaptiveForegroundPalette
  };

  globalScope.ChameleonRendererEngine = RendererEngine;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = RendererEngine;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);

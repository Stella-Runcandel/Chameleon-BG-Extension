/**
 * ChameleonBG v2.0.2 — Shared Extension-Origin Media Storage, Format Security,
 * Bounded Chunked Transport & Conflict-Safe Configuration Service (`storage-service.js`)
 *
 * Hardening guarantees in v2.0.1:
 * 1. Deep SVG Sanitization: Rejects XML `<!DOCTYPE` / `<!ENTITY` declarations, strips executable
 *    or external-referencing elements (`script`, `foreignObject`, `use`, `image`, `feImage`, `iframe`,
 *    `object`, `embed`, `a`, `animate*`, `set`, `mpath`, `handler`), removes all `on*` event attributes
 *    and external/data URLs (`href`, `xlink:href`, `src`), and sanitizes `<style>` / inline `style`
 *    declarations against `@import`, `expression()`, and external `url(...)` references.
 * 2. Bounded, Cancellation-Aware Chunked Media Transport: Streams media in bounded slices (default 256 KB)
 *    with unique `transferId`, sequential chunk acknowledgement, 32-bit FNV-1a checksum & byte-length
 *    integrity verification, timeout & cancellation handling, and configurable upload/transfer size limits
 *    (default 50 MB hard limit, 15 MB warning threshold)—eliminating whole-file Base64 memory amplification.
 * 3. Conflict-Safe Origin-Scoped Site Configuration Storage:
 *    - Defaults to exact origin matching (`https://example.com:8443`), with optional `"hostname"` or
 *      `"subdomain"` matching scopes.
 *    - Persists each site under an independent storage key (`siteCfg::<siteKey>`) guarded by an
 *      in-process async mutex queue and monotonic `revision` numbers so concurrent edits across
 *      different sites never overwrite each other and same-site revision conflicts are detected.
 *    - Safely migrates legacy v2.0 hostname-keyed `siteConfigs` once without deleting original records.
 */

(function (globalScope) {
  "use strict";

  const EXT_DB_NAME = "ChameleonBG_ExtensionMediaDB";
  const EXT_DB_VERSION = 2;
  const MEDIA_STORE = "mediaRecords";

  const SITE_KEY_PREFIX = "siteCfg::";
  const SITE_INDEX_KEY = "siteConfigIndex_v2_0_1";
  const MIGRATION_STATE_KEY = "migrationState_v2_0_1";
  const LEGACY_BACKUP_KEY = "legacySiteConfigsBackup_v2_0";
  const THEME_KEY_PREFIX = "theme::";
  const THEME_INDEX_KEY = "domainThemeIndex";
  const BACKUP_SCHEMA_VERSION = 2;

  const DEFAULT_CHUNK_SIZE_BYTES = 256 * 1024; // 256 KB per slice
  const DEFAULT_MAX_MEDIA_BYTES = 50 * 1024 * 1024; // 50 MB configurable ceiling
  const DEFAULT_WARN_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MB large-file warning threshold
  const DEFAULT_TRANSFER_TIMEOUT_MS = 12000;

  const SUPPORTED_IMAGE_MIMES = new Set([
    "image/webp",
    "image/avif",
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/svg+xml"
  ]);

  const SUPPORTED_VIDEO_MIMES = new Set([
    "video/webm",
    "video/mp4",
    "video/ogg"
  ]);

  const ALLOWED_SVG_TAGS = new Set([
    "svg",
    "g",
    "path",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "defs",
    "lineargradient",
    "radialgradient",
    "stop",
    "clippath",
    "pattern",
    "style",
    "text",
    "tspan"
  ]);

  const FORBIDDEN_SVG_TAGS = new Set([
    "script",
    "foreignobject",
    "iframe",
    "object",
    "embed",
    "use",
    "image",
    "feimage",
    "a",
    "animate",
    "animatemotion",
    "animatetransform",
    "set",
    "mpath",
    "handler",
    "listener",
    "audio",
    "video",
    "canvas"
  ]);

  const FORBIDDEN_SVG_ATTRS = new Set([
    "src",
    "data",
    "action",
    "formaction",
    "dynsrc",
    "lowsrc",
    "base"
  ]);

  const SVG_NS = "http://www.w3.org/2000/svg";
  const SAFE_SVG_FRAGMENT_REF_RE = /^#[A-Za-z_][\w:.-]*$/;
  const SAFE_SVG_ANIMATE_ATTRS = new Set([
    "opacity",
    "fill",
    "fill-opacity",
    "stroke",
    "stroke-opacity",
    "stroke-width",
    "stroke-dashoffset",
    "stroke-dasharray",
    "transform",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "width",
    "height",
    "d",
    "points",
    "offset",
    "stop-color",
    "stop-opacity",
    "viewBox",
    "stdDeviation",
    "baseFrequency"
  ]);
  const SAFE_TEXT_CONTRAST_MODES = new Set([
    "none",
    "auto-shadow",
    "light-halo",
    "force-light",
    "dynamic-invert"
  ]);
  const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

  function isPlainObjectOrNullProto(val) {
    if (!val || typeof val !== "object" || Array.isArray(val)) return false;
    const proto = Object.getPrototypeOf(val);
    return proto === Object.prototype || proto === null;
  }

  function hasDangerousKeys(obj, seen = new WeakSet()) {
    if (!obj || typeof obj !== "object") return false;
    if (seen.has(obj)) return false;
    seen.add(obj);
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        if (hasDangerousKeys(obj[i], seen)) return true;
      }
      return false;
    }
    if (!isPlainObjectOrNullProto(obj)) return false;
    for (const key of Object.getOwnPropertyNames(obj)) {
      if (DANGEROUS_KEYS.has(key)) return true;
      if (hasDangerousKeys(obj[key], seen)) return true;
    }
    return false;
  }

  function stripDangerousKeys(obj, seen = new WeakMap()) {
    if (!obj || typeof obj !== "object") return obj;
    if (seen.has(obj)) return seen.get(obj);
    if (Array.isArray(obj)) {
      const arr = [];
      seen.set(obj, arr);
      for (let i = 0; i < obj.length; i++) {
        arr.push(stripDangerousKeys(obj[i], seen));
      }
      return arr;
    }
    if (!isPlainObjectOrNullProto(obj)) {
      return obj;
    }
    const out = {};
    seen.set(obj, out);
    for (const key of Object.keys(obj)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      Object.defineProperty(out, key, {
        value: stripDangerousKeys(obj[key], seen),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return out;
  }

  function copySafeMapToNullProto(source) {
    const out = Object.create(null);
    if (!source || typeof source !== "object" || Array.isArray(source)) return out;
    for (const [k, v] of Object.entries(source)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      out[k] = v;
    }
    return out;
  }

  function clampFinite(value, fallback, min, max) {
    if (value === null || value === undefined || value === "") return fallback;
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    let clamped = num;
    if (min !== undefined) clamped = Math.max(min, clamped);
    if (max !== undefined) clamped = Math.min(max, clamped);
    return clamped;
  }

  const BUILTIN_PRESETS = [
    {
      id: "preset_aurora_webp",
      name: "Northern Aurora",
      mimeType: "text/css-gradient",
      mediaType: "preset",
      size: 0,
      width: 1920,
      height: 1080,
      createdAt: 1700000001000,
      gradient: "radial-gradient(circle at 20% 25%, rgba(16, 185, 129, 0.72) 0%, rgba(14, 165, 233, 0.62) 48%, rgba(15, 23, 42, 0.96) 100%)"
    },
    {
      id: "preset_slate_dusk",
      name: "Warm Slate Dusk",
      mimeType: "text/css-gradient",
      mediaType: "preset",
      size: 0,
      width: 1920,
      height: 1080,
      createdAt: 1700000002000,
      gradient: "linear-gradient(135deg, #1e1b4b 0%, #4c1d95 46%, #c2410c 92%)"
    },
    {
      id: "preset_zen_forest",
      name: "Deep Botanical Mist",
      mimeType: "text/css-gradient",
      mediaType: "preset",
      size: 0,
      width: 1920,
      height: 1080,
      createdAt: 1700000003000,
      gradient: "linear-gradient(160deg, #064e3b 0%, #115e59 52%, #0f172a 100%)"
    },
    {
      id: "preset_obsidian_minimal",
      name: "Obsidian Studio Neutral",
      mimeType: "text/css-gradient",
      mediaType: "preset",
      size: 0,
      width: 1920,
      height: 1080,
      createdAt: 1700000004000,
      gradient: "radial-gradient(circle at 78% 18%, rgba(71, 85, 105, 0.42), rgba(9, 13, 22, 0.98) 72%)"
    }
  ];

  let dbInstancePromise = null;

  function openExtensionMediaDB() {
    if (dbInstancePromise) return dbInstancePromise;
    dbInstancePromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        dbInstancePromise = null;
        return reject(new Error("IndexedDB is unavailable in this execution context."));
      }
      const req = indexedDB.open(EXT_DB_NAME, EXT_DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(MEDIA_STORE)) {
          const store = db.createObjectStore(MEDIA_STORE, { keyPath: "id" });
          store.createIndex("createdAt", "createdAt", { unique: false });
          store.createIndex("mediaType", "mediaType", { unique: false });
          store.createIndex("name", "name", { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbInstancePromise = null;
        };
        db.onclose = () => {
          dbInstancePromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbInstancePromise = null;
        reject(req.error || new Error("Failed to open extension IndexedDB."));
      };
      req.onblocked = () => {
        dbInstancePromise = null;
        reject(new Error("IndexedDB upgrade blocked by another open tab."));
      };
    });
    return dbInstancePromise;
  }

  // =========================================================================
  // 1. FORMAT VALIDATION, ANIMATED GIF DETECTION & DEEP SVG SANITIZATION
  // =========================================================================
  async function isAnimatedGif(blobOrBuffer) {
    try {
      const buffer = blobOrBuffer instanceof ArrayBuffer
        ? blobOrBuffer
        : await blobOrBuffer.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      if (bytes.length < 13) return false;
      const header = String.fromCharCode(...bytes.subarray(0, 6));
      if (header !== "GIF87a" && header !== "GIF89a") return false;

      let gceCount = 0;
      for (let i = 6; i < bytes.length - 4; i++) {
        if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 0x04) {
          gceCount++;
          if (gceCount > 1) return true;
        }
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  function decodeCssEscapes(input) {
    return String(input)
      .replace(/\\(\r\n|[\r\n\f])/g, "")
      .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_, hex) => {
        const cp = parseInt(hex, 16);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          return "";
        }
        return String.fromCodePoint(cp);
      })
      .replace(/\\([\s\S])/g, "$1")
      .replace(/\\/g, "");
  }

  function findClosingParenIndex(input, startIdx) {
    let j = startIdx;
    let depth = 1;
    let quote = null;
    while (j < input.length && depth > 0) {
      const ch = input[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
      }
      j++;
    }
    return { endIndex: j, closed: depth === 0 };
  }

  function stripBalancedCssCalls(input, fnNamesRegex) {
    let out = "";
    let i = 0;
    while (i < input.length) {
      fnNamesRegex.lastIndex = i;
      const match = fnNamesRegex.exec(input);
      if (!match) {
        out += input.slice(i);
        break;
      }
      const matchedText = match[0].toLowerCase();
      const prevCh = match.index > 0 ? input[match.index - 1] : "";
      if (!matchedText.startsWith("expression") && /[a-zA-Z0-9_-]/.test(prevCh)) {
        out += input.slice(i, match.index + match[0].length);
        i = match.index + match[0].length;
        continue;
      }
      out += input.slice(i, match.index);
      const { endIndex } = findClosingParenIndex(input, match.index + match[0].length);
      i = endIndex;
    }
    return out;
  }

  function sanitizeCssUrlCalls(input) {
    const urlRe = /\burl\s*\(/gi;
    let out = "";
    let i = 0;
    while (i < input.length) {
      urlRe.lastIndex = i;
      const match = urlRe.exec(input);
      if (!match) {
        out += input.slice(i);
        break;
      }
      const prevCh = match.index > 0 ? input[match.index - 1] : "";
      if (/[a-zA-Z0-9_-]/.test(prevCh)) {
        out += input.slice(i, match.index + match[0].length);
        i = match.index + match[0].length;
        continue;
      }
      out += input.slice(i, match.index);
      const { endIndex, closed } = findClosingParenIndex(input, match.index + match[0].length);
      if (!closed) {
        out += "none";
        i = endIndex;
        continue;
      }
      const innerRaw = input.slice(match.index + match[0].length, endIndex - 1).trim();
      let innerUnquoted = innerRaw;
      if (
        (innerRaw.startsWith('"') && innerRaw.endsWith('"') && innerRaw.length >= 2) ||
        (innerRaw.startsWith("'") && innerRaw.endsWith("'") && innerRaw.length >= 2)
      ) {
        innerUnquoted = innerRaw.slice(1, -1).trim();
      }
      if (SAFE_SVG_FRAGMENT_REF_RE.test(innerUnquoted)) {
        out += input.slice(match.index, endIndex);
      } else {
        out += "none";
      }
      i = endIndex;
    }
    return out;
  }

  function hasUnsafeCssUrl(value) {
    const decoded = decodeCssEscapes(value || "");
    if (/(?:javascript|vbscript|data|blob|file|moz-extension|chrome-extension|https?):/i.test(decoded)) {
      return true;
    }
    const urlRe = /\burl\s*\(/gi;
    let match;
    while ((match = urlRe.exec(decoded)) !== null) {
      const { endIndex, closed } = findClosingParenIndex(decoded, match.index + match[0].length);
      if (!closed) return true;
      const innerRaw = decoded.slice(match.index + match[0].length, endIndex - 1).trim();
      let innerUnquoted = innerRaw;
      if (
        (innerRaw.startsWith('"') && innerRaw.endsWith('"') && innerRaw.length >= 2) ||
        (innerRaw.startsWith("'") && innerRaw.endsWith("'") && innerRaw.length >= 2)
      ) {
        innerUnquoted = innerRaw.slice(1, -1).trim();
      }
      if (!SAFE_SVG_FRAGMENT_REF_RE.test(innerUnquoted)) return true;
    }
    return false;
  }

  function sanitizeCssStyleText(cssText) {
    if (!cssText) return "";
    let current = String(cssText);
    for (let iter = 0; iter < 6; iter++) {
      const prev = current;
      current = current.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
      current = decodeCssEscapes(current);
      current = current
        .replace(/@import\b[^;{}]*;?/gi, "")
        .replace(/-moz-binding\s*:[^;{}]*/gi, "")
        .replace(/behavior\s*:[^;{}]*/gi, "");
      current = stripBalancedCssCalls(
        current,
        /(?:-webkit-image-set|image-set|-webkit-cross-fade|cross-fade|expression|src)\s*\(/gi
      );
      current = sanitizeCssUrlCalls(current);
      if (current === prev) break;
    }
    return current;
  }

  function isPresentationSvgAttr(localName) {
    return (
      localName === "fill" ||
      localName === "stroke" ||
      localName === "filter" ||
      localName === "clip-path" ||
      localName === "mask" ||
      localName.startsWith("marker-")
    );
  }

  function removeAttrSafe(el, attr) {
    if (typeof el.removeAttributeNode === "function") {
      try {
        el.removeAttributeNode(attr);
        return;
      } catch (_) {}
    }
    el.removeAttribute(attr.name);
  }

  /**
   * Deeply sanitize untrusted SVG content:
   * - Rejects DOCTYPE and ENTITY declarations (prevents XML entity expansion / external DTD fetch).
   * - Sanitizes strictly on the parsed XML DOM (zero brittle pre-parse tag/attribute regexes).
   * - Enforces SVG namespace, strips comments/PIs, allows only safe static SVG tags plus
   *   internal-only `<use>` (`#id` href) and safe visual `<animate>`/`<animateTransform>`.
   * - Checks `attr.localName.toLowerCase()` to block custom XML prefix bypasses (e.g. `x:href`).
   * - Enforces `#id`-only `url(...)` allowlist on `<style>`, `style`, and presentation attributes.
   */
  async function sanitizeSvgBlob(blob) {
    const rawText = await blob.text();
    if (!rawText || !/<(?:[a-z0-9_-]+:)?svg[\s>]/i.test(rawText)) {
      throw new Error("Invalid or corrupt SVG file: missing <svg> root element.");
    }
    if (/<!DOCTYPE|<!ENTITY/i.test(rawText)) {
      throw new Error("Rejected unsafe SVG: XML DOCTYPE or ENTITY declarations are not permitted.");
    }
    if (typeof DOMParser === "undefined" || typeof XMLSerializer === "undefined") {
      throw new Error("SVG import is unavailable because the XML parser is unavailable in this browser context.");
    }

    const parser = new DOMParser();
    const doc = parser.parseFromString(rawText, "image/svg+xml");
    const parserError = doc.querySelector("parsererror");
    const root = doc.documentElement;
    if (
      parserError ||
      !root ||
      (root.localName || root.tagName || "").toLowerCase() !== "svg" ||
      root.namespaceURI !== SVG_NS
    ) {
      throw new Error("Malformed SVG XML structure.");
    }

    for (const topNode of Array.from(doc.childNodes || [])) {
      if (topNode !== root && (topNode.nodeType === 7 || topNode.nodeType === 8)) {
        if (typeof topNode.remove === "function") topNode.remove();
        else if (topNode.parentNode) topNode.parentNode.removeChild(topNode);
      }
    }

    const sanitizeElementTree = (el) => {
      if (!el || el.nodeType !== 1) return;
      if (el.namespaceURI !== SVG_NS) {
        el.remove();
        return;
      }

      const localName = (el.localName || el.tagName || "").toLowerCase();
      if (localName === "use") {
        const hrefAttrs = Array.from(el.attributes || []).filter(
          (a) => (a.localName || a.name || "").toLowerCase() === "href"
        );
        const allSafe =
          hrefAttrs.length > 0 &&
          hrefAttrs.every((a) => SAFE_SVG_FRAGMENT_REF_RE.test((a.value || "").trim()));
        if (!allSafe) {
          el.remove();
          return;
        }
        const preferred =
          hrefAttrs.find((a) => (a.name || "").toLowerCase() === "href") || hrefAttrs[0];
        const normalizedHref = (preferred.value || "").trim();
        for (const a of hrefAttrs) {
          removeAttrSafe(el, a);
        }
        el.setAttribute("href", normalizedHref);
      } else if (localName === "animate" || localName === "animatetransform") {
        const animAttrName = (el.getAttribute("attributeName") || "").trim();
        if (!SAFE_SVG_ANIMATE_ATTRS.has(animAttrName)) {
          el.remove();
          return;
        }
        const valueCheckAttrs = Array.from(el.attributes || []).filter((a) => {
          const ln = (a.localName || a.name || "").toLowerCase();
          return ln === "from" || ln === "to" || ln === "values" || ln === "by";
        });
        const hasUnsafeAnimVal = valueCheckAttrs.some((a) => {
          const rawVal = String(a.value || "");
          const decodedCollapsed = decodeCssEscapes(rawVal).replace(/\s+/g, "");
          return (
            /(?:url\s*\(|javascript\s*:|data\s*:|https?\s*:|\/\/)/i.test(rawVal) ||
            /(?:url\(|javascript:|data:|https?:|\/\/)/i.test(decodedCollapsed)
          );
        });
        if (hasUnsafeAnimVal) {
          el.remove();
          return;
        }
      } else if (!ALLOWED_SVG_TAGS.has(localName)) {
        el.remove();
        return;
      }

      if (localName === "style") {
        el.textContent = sanitizeCssStyleText(el.textContent);
      }

      for (const attr of Array.from(el.attributes || [])) {
        const fullName = (attr.name || "").toLowerCase();
        const attrLocal = (attr.localName || attr.name || "").toLowerCase();
        const attrVal = (attr.value || "").trim();

        if (fullName === "xmlns" || fullName.startsWith("xmlns:")) {
          continue;
        }
        if (
          attrLocal.startsWith("on") ||
          fullName.startsWith("on") ||
          fullName === "xml:base" ||
          attrLocal === "base" ||
          FORBIDDEN_SVG_ATTRS.has(attrLocal)
        ) {
          removeAttrSafe(el, attr);
          continue;
        }
        if (attrLocal === "href") {
          if (localName === "use" && fullName === "href" && SAFE_SVG_FRAGMENT_REF_RE.test(attrVal)) {
            continue;
          }
          removeAttrSafe(el, attr);
          continue;
        }
        if (attrLocal === "style") {
          const safeStyle = sanitizeCssStyleText(attrVal);
          if (safeStyle.trim()) {
            el.setAttribute("style", safeStyle);
          } else {
            removeAttrSafe(el, attr);
          }
          continue;
        }
        const normalizedNoWs = decodeCssEscapes(attrVal).replace(/[\s\u0000-\u001f]+/g, "");
        if (/^(?:javascript|vbscript|data):/i.test(normalizedNoWs)) {
          removeAttrSafe(el, attr);
          continue;
        }
        if (isPresentationSvgAttr(attrLocal)) {
          const sanitizedPres = sanitizeCssStyleText(attrVal);
          if (!sanitizedPres.trim() || hasUnsafeCssUrl(sanitizedPres)) {
            removeAttrSafe(el, attr);
          } else if (sanitizedPres !== attrVal) {
            el.setAttribute(attr.name, sanitizedPres);
          }
          continue;
        }
        if (/url\s*\(/i.test(decodeCssEscapes(attrVal))) {
          const sanitizedAny = sanitizeCssStyleText(attrVal);
          if (hasUnsafeCssUrl(sanitizedAny)) {
            removeAttrSafe(el, attr);
          } else if (sanitizedAny !== attrVal) {
            el.setAttribute(attr.name, sanitizedAny);
          }
        }
      }

      for (const child of Array.from(el.childNodes || [])) {
        if (child.nodeType === 7 || child.nodeType === 8) {
          if (typeof child.remove === "function") child.remove();
          else if (child.parentNode) child.parentNode.removeChild(child);
        } else if (child.nodeType === 1) {
          sanitizeElementTree(child);
        }
      }
    };

    sanitizeElementTree(root);
    const cleaned = new XMLSerializer().serializeToString(root);
    return new Blob([cleaned], { type: "image/svg+xml" });
  }

  async function convertRasterToWebP(sourceBlob, options = {}) {
    const maxDim = Number(options.maxDimension) || 2560;
    const quality = Math.min(1, Math.max(0.4, Number(options.quality) || 0.86));

    if (typeof createImageBitmap === "function" && typeof OffscreenCanvas !== "undefined") {
      const bitmap = await createImageBitmap(sourceBlob);
      try {
        let width = bitmap.width;
        let height = bitmap.height;
        if (width > maxDim || height > maxDim) {
          const scale = Math.min(maxDim / width, maxDim / height);
          width = Math.max(1, Math.round(width * scale));
          height = Math.max(1, Math.round(height * scale));
        }
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0, width, height);
        const webpBlob = await canvas.convertToBlob({ type: "image/webp", quality });
        return {
          blob: webpBlob,
          width,
          height,
          originalBytes: sourceBlob.size,
          convertedBytes: webpBlob.size,
          savedBytes: sourceBlob.size - webpBlob.size
        };
      } finally {
        bitmap.close();
      }
    }

    if (typeof document !== "undefined" && typeof Image !== "undefined") {
      return new Promise((resolve, reject) => {
        const tempUrl = URL.createObjectURL(sourceBlob);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(tempUrl);
          let width = img.naturalWidth || img.width;
          let height = img.naturalHeight || img.height;
          if (!width || !height) {
            return reject(new Error("Image has invalid zero dimensions."));
          }
          if (width > maxDim || height > maxDim) {
            const scale = Math.min(maxDim / width, maxDim / height);
            width = Math.max(1, Math.round(width * scale));
            height = Math.max(1, Math.round(height * scale));
          }
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, width, height);
          canvas.toBlob(
            (webpBlob) => {
              canvas.width = 0;
              canvas.height = 0;
              if (!webpBlob) return reject(new Error("Browser failed to encode WebP."));
              resolve({
                blob: webpBlob,
                width,
                height,
                originalBytes: sourceBlob.size,
                convertedBytes: webpBlob.size,
                savedBytes: sourceBlob.size - webpBlob.size
              });
            },
            "image/webp",
            quality
          );
        };
        img.onerror = () => {
          URL.revokeObjectURL(tempUrl);
          reject(new Error("Browser could not decode the selected image file."));
        };
        img.src = tempUrl;
      });
    }

    throw new Error("No suitable Canvas encoder available in this context.");
  }

  /**
   * Parse an MP4 (ISOBMFF) Blob/ArrayBuffer to extract individual track durations (`vide` vs `soun`)
   * from `moov -> trak -> mdia -> (mdhd + hdlr)` and `tkhd` / `edts -> elst` boxes.
   * When a video file has an audio track longer than its video track (causing an 18s frozen frame
   * with trailing audio before looping), `videoTrackDuration` gives the exact visual cutoff timestamp!
   */
  async function extractMp4TrackDurations(blobOrBuffer) {
    try {
      let buf = null;
      if (blobOrBuffer instanceof ArrayBuffer) {
        buf = blobOrBuffer;
      } else if (blobOrBuffer && typeof blobOrBuffer.arrayBuffer === "function") {
        // Read up to 16 MB or full blob if smaller; if moov is at the end of a larger file, inspect head & tail
        if (blobOrBuffer.size <= 24 * 1024 * 1024) {
          buf = await blobOrBuffer.arrayBuffer();
        } else {
          // Scan top-level boxes via slices to find `moov` without loading a huge `mdat` into memory
          let offset = 0;
          let topBoxIter = 0;
          const MAX_TOP_BOX_ITER = 2048;
          const totalSize = blobOrBuffer.size;
          while (offset + 8 <= totalSize && topBoxIter < MAX_TOP_BOX_ITER) {
            topBoxIter++;
            const hdrBuf = await blobOrBuffer.slice(offset, Math.min(totalSize, offset + 16)).arrayBuffer();
            if (hdrBuf.byteLength < 8) break;
            const hdrView = new DataView(hdrBuf);
            let boxSize = hdrView.getUint32(0);
            const type = String.fromCharCode(hdrView.getUint8(4), hdrView.getUint8(5), hdrView.getUint8(6), hdrView.getUint8(7));
            let hdrLen = 8;
            if (boxSize === 1 && hdrBuf.byteLength >= 16) {
              boxSize = Number(hdrView.getBigUint64(8));
              hdrLen = 16;
            } else if (boxSize === 0) {
              boxSize = totalSize - offset;
            }
            if (!Number.isFinite(boxSize) || boxSize < hdrLen || offset + boxSize > totalSize) break;
            if (type === "moov" && boxSize <= 16 * 1024 * 1024) {
              buf = await blobOrBuffer.slice(offset, offset + boxSize).arrayBuffer();
              break;
            }
            offset += boxSize;
          }
        }
      }
      if (!buf || buf.byteLength < 16) {
        return { movieDuration: null, videoTrackDuration: null, audioTrackDuration: null, tracks: [] };
      }

      const view = new DataView(buf);
      const readType = (pos) => String.fromCharCode(
        view.getUint8(pos),
        view.getUint8(pos + 1),
        view.getUint8(pos + 2),
        view.getUint8(pos + 3)
      );

      let movieTimescale = 0;
      let movieDuration = 0;
      const tracks = [];
      const MAX_CONTAINER_DEPTH = 16;

      const parseContainer = (start, end, currentTrack, depth = 0) => {
        if (depth > MAX_CONTAINER_DEPTH) return;
        let cursor = start;
        while (cursor + 8 <= end && cursor + 8 <= buf.byteLength) {
          let boxSize = view.getUint32(cursor);
          const boxType = readType(cursor + 4);
          let headerSize = 8;
          if (boxSize === 1) {
            if (cursor + 16 > end || cursor + 16 > buf.byteLength) break;
            boxSize = Number(view.getBigUint64(cursor + 8));
            headerSize = 16;
          } else if (boxSize === 0) {
            boxSize = end - cursor;
          }
          if (!Number.isFinite(boxSize) || boxSize < headerSize || cursor + boxSize > end || cursor + boxSize > buf.byteLength) break;

          const contentStart = cursor + headerSize;
          const contentEnd = cursor + boxSize;

          if (boxType === "moov") {
            parseContainer(contentStart, contentEnd, null, depth + 1);
          } else if (boxType === "mvhd" && contentStart + 20 <= contentEnd) {
            const version = view.getUint8(contentStart);
            if (version === 1 && contentStart + 32 <= contentEnd) {
              movieTimescale = view.getUint32(contentStart + 20);
              const rawDur64 = view.getBigUint64(contentStart + 24);
              movieDuration = rawDur64 === 0xFFFFFFFFFFFFFFFFn ? 0 : Number(rawDur64);
            } else if (version === 0 && contentStart + 20 <= contentEnd) {
              movieTimescale = view.getUint32(contentStart + 12);
              const rawDur32 = view.getUint32(contentStart + 16);
              movieDuration = rawDur32 === 0xFFFFFFFF ? 0 : rawDur32;
            }
          } else if (boxType === "trak") {
            const trk = {
              handlerType: null,
              mdhdTimescale: 0,
              mdhdDurationSec: null,
              tkhdDurationSec: null,
              elstDurationSec: null,
              sttsDurationSec: null,
              stszSampleCount: 0,
              stszNonEmptyRatio: 1,
              _rawTkhdDuration: 0,
              _rawElstDuration: 0,
              _rawMdhdDuration: 0,
              _rawSttsEffectiveDelta: 0
            };
            parseContainer(contentStart, contentEnd, trk, depth + 1);
            tracks.push(trk);
          } else if (boxType === "tkhd" && currentTrack && contentStart + 24 <= contentEnd) {
            const version = view.getUint8(contentStart);
            let rawDur = 0;
            if (version === 1 && contentStart + 36 <= contentEnd) {
              const rawDur64 = view.getBigUint64(contentStart + 28);
              rawDur = rawDur64 === 0xFFFFFFFFFFFFFFFFn ? 0 : Number(rawDur64);
            } else if (version === 0 && contentStart + 24 <= contentEnd) {
              const rawDur32 = view.getUint32(contentStart + 20);
              rawDur = rawDur32 === 0xFFFFFFFF ? 0 : rawDur32;
            }
            if (rawDur > 0) {
              currentTrack._rawTkhdDuration = rawDur;
            }
          } else if ((boxType === "edts" || boxType === "mdia" || boxType === "minf" || boxType === "stbl") && currentTrack) {
            parseContainer(contentStart, contentEnd, currentTrack, depth + 1);
          } else if (boxType === "elst" && currentTrack && contentStart + 8 <= contentEnd) {
            const version = view.getUint8(contentStart);
            if (version === 0 || version === 1) {
              const entryCount = view.getUint32(contentStart + 4);
              let ePos = contentStart + 8;
              let totalElstDur = 0;
              for (let i = 0; i < entryCount; i++) {
                if (version === 1) {
                  if (ePos + 20 > contentEnd) break;
                  const segDur64 = view.getBigUint64(ePos);
                  if (segDur64 !== 0xFFFFFFFFFFFFFFFFn) {
                    totalElstDur += Number(segDur64);
                  }
                  ePos += 20;
                } else {
                  if (ePos + 12 > contentEnd) break;
                  const segDur32 = view.getUint32(ePos);
                  if (segDur32 !== 0xFFFFFFFF) {
                    totalElstDur += segDur32;
                  }
                  ePos += 12;
                }
              }
              if (totalElstDur > 0) {
                currentTrack._rawElstDuration = totalElstDur;
              }
            }
          } else if (boxType === "mdhd" && currentTrack && contentStart + 20 <= contentEnd) {
            const version = view.getUint8(contentStart);
            let ts = 0;
            let dur = 0;
            if (version === 1 && contentStart + 32 <= contentEnd) {
              ts = view.getUint32(contentStart + 20);
              const dur64 = view.getBigUint64(contentStart + 24);
              dur = dur64 === 0xFFFFFFFFFFFFFFFFn ? 0 : Number(dur64);
            } else if (version === 0 && contentStart + 20 <= contentEnd) {
              ts = view.getUint32(contentStart + 12);
              const dur32 = view.getUint32(contentStart + 16);
              dur = dur32 === 0xFFFFFFFF ? 0 : dur32;
            }
            if (ts > 0) currentTrack.mdhdTimescale = ts;
            if (dur > 0) currentTrack._rawMdhdDuration = dur;
          } else if (boxType === "hdlr" && currentTrack && contentStart + 12 <= contentEnd) {
            currentTrack.handlerType = readType(contentStart + 8);
          } else if (boxType === "stts" && currentTrack && contentStart + 8 <= contentEnd) {
            // Decode Time-to-Sample box: detects exact sample deltas and abnormally stretched final frame delta
            const entryCount = view.getUint32(contentStart + 4);
            let sPos = contentStart + 8;
            let totalDelta = 0;
            let totalSamples = 0;
            let lastEntryCount = 0;
            let lastEntryDelta = 0;
            for (let i = 0; i < entryCount; i++) {
              if (sPos + 8 > contentEnd) break;
              const sc = view.getUint32(sPos);
              const sd = view.getUint32(sPos + 4);
              totalSamples += sc;
              totalDelta += sc * sd;
              lastEntryCount = sc;
              lastEntryDelta = sd;
              sPos += 8;
            }
            if (totalDelta > 0) {
              let effectiveDelta = totalDelta;
              if (entryCount >= 2 && lastEntryCount <= 2 && totalSamples > 10 && lastEntryDelta > 0) {
                const avgPriorDelta = (totalDelta - lastEntryCount * lastEntryDelta) / Math.max(1, totalSamples - lastEntryCount);
                if (avgPriorDelta > 0 && lastEntryCount * lastEntryDelta > avgPriorDelta * 6) {
                  currentTrack._sttsCandidatePriorDelta = avgPriorDelta;
                  currentTrack._sttsTrailingHoldDelta = lastEntryCount * lastEntryDelta;
                }
              }
              currentTrack._rawSttsEffectiveDelta = effectiveDelta;
            }
          } else if (boxType === "stsz" && currentTrack && contentStart + 12 <= contentEnd) {
            // Sample Size box: detects if trailing video frames are tiny duplicate/frozen P/B repeat packets
            const uniformSize = view.getUint32(contentStart + 4);
            const sampleCount = view.getUint32(contentStart + 8);
            currentTrack.stszSampleCount = sampleCount;
            if (uniformSize === 0 && sampleCount > 20 && contentStart + 12 + sampleCount * 4 <= contentEnd) {
              const activeSampleCount = Math.max(10, Math.floor(sampleCount * 0.45));
              let sumFirstHalf = 0;
              for (let i = 0; i < activeSampleCount; i++) {
                sumFirstHalf += view.getUint32(contentStart + 12 + i * 4);
              }
              const avgActiveSampleBytes = sumFirstHalf / activeSampleCount;
              const freezeThresholdBytes = Math.max(180, Math.min(1200, avgActiveSampleBytes * 0.08));
              let lastRealSampleIdx = sampleCount - 1;
              while (lastRealSampleIdx > 6) {
                let motionFramesInWindow = 0;
                const winLen = Math.min(6, lastRealSampleIdx + 1);
                for (let w = 0; w < winLen; w++) {
                  if (view.getUint32(contentStart + 12 + (lastRealSampleIdx - w) * 4) > freezeThresholdBytes) {
                    motionFramesInWindow++;
                  }
                }
                if (motionFramesInWindow >= 4) break;
                lastRealSampleIdx--;
              }
              if (lastRealSampleIdx < sampleCount - 15) {
                currentTrack.stszNonEmptyRatio = (lastRealSampleIdx + 1) / sampleCount;
              }
            }
          }

          cursor += boxSize;
        }
      };

      parseContainer(0, buf.byteLength, null, 0);

      const movieDurationSec = movieTimescale > 0 && movieDuration > 0 ? movieDuration / movieTimescale : null;
      let videoTrackDuration = null;
      let audioTrackDuration = null;

      for (const t of tracks) {
        const ts = t.mdhdTimescale || movieTimescale;
        if (t.mdhdTimescale > 0 && t._rawMdhdDuration > 0) {
          t.mdhdDurationSec = t._rawMdhdDuration / t.mdhdTimescale;
        }
        if (movieTimescale > 0 && t._rawTkhdDuration > 0) {
          t.tkhdDurationSec = t._rawTkhdDuration / movieTimescale;
        }
        if (movieTimescale > 0 && t._rawElstDuration > 0) {
          t.elstDurationSec = t._rawElstDuration / movieTimescale;
        }
        if (ts > 0 && t._rawSttsEffectiveDelta > 0) {
          let effectiveDelta = t._rawSttsEffectiveDelta;
          if (t._sttsTrailingHoldDelta && (t._sttsTrailingHoldDelta / ts) > 0.5 && (t._sttsCandidatePriorDelta / ts) > 0) {
            effectiveDelta -= t._sttsTrailingHoldDelta;
          }
          t.sttsDurationSec = effectiveDelta / ts;
        }
        delete t._rawTkhdDuration;
        delete t._rawElstDuration;
        delete t._rawMdhdDuration;
        delete t._rawSttsEffectiveDelta;
        delete t._sttsCandidatePriorDelta;
        delete t._sttsTrailingHoldDelta;

        const candidates = [t.mdhdDurationSec, t.tkhdDurationSec, t.elstDurationSec, t.sttsDurationSec].filter(
          (v) => typeof v === "number" && Number.isFinite(v) && v > 0.1
        );
        if (candidates.length === 0) continue;
        let effectiveTrackDur = Math.min(...candidates);
        if (t.handlerType === "vide" && typeof t.stszNonEmptyRatio === "number" && t.stszNonEmptyRatio < 0.96) {
          effectiveTrackDur = Math.max(0.25, effectiveTrackDur * t.stszNonEmptyRatio);
        }
        if (t.handlerType === "vide") {
          videoTrackDuration = videoTrackDuration === null ? effectiveTrackDur : Math.min(videoTrackDuration, effectiveTrackDur);
        } else if (t.handlerType === "soun") {
          audioTrackDuration = audioTrackDuration === null ? effectiveTrackDur : Math.max(audioTrackDuration, effectiveTrackDur);
        }
      }

      return {
        movieDuration: movieDurationSec,
        videoTrackDuration,
        audioTrackDuration,
        tracks
      };
    } catch (_) {
      return { movieDuration: null, videoTrackDuration: null, audioTrackDuration: null, tracks: [] };
    }
  }

  async function inspectMediaMetadata(blob, mimeType) {
    if (mimeType === "image/svg+xml") {
      return { width: null, height: null, duration: null };
    }
    if (mimeType.startsWith("image/")) {
      if (typeof createImageBitmap === "function") {
        const bmp = await createImageBitmap(blob);
        const meta = { width: bmp.width, height: bmp.height, duration: null };
        bmp.close();
        return meta;
      }
      if (typeof Image !== "undefined") {
        return new Promise((resolve, reject) => {
          const u = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            URL.revokeObjectURL(u);
            resolve({ width: img.naturalWidth, height: img.naturalHeight, duration: null });
          };
          img.onerror = () => {
            URL.revokeObjectURL(u);
            reject(new Error("Corrupt or unsupported image file."));
          };
          img.src = u;
        });
      }
      return { width: null, height: null, duration: null };
    }

    if (mimeType.startsWith("video/")) {
      const mp4Meta = mimeType === "video/mp4"
        ? await extractMp4TrackDurations(blob)
        : { movieDuration: null, videoTrackDuration: null, audioTrackDuration: null };
      if (typeof document !== "undefined") {
        const probeVideo = document.createElement("video");
        const canPlay = probeVideo.canPlayType(mimeType);
        if (canPlay === "") {
          throw new Error(`Your browser does not support decoding ${mimeType} videos.`);
        }
        return new Promise((resolve, reject) => {
          const u = URL.createObjectURL(blob);
          let settled = false;
          probeVideo.preload = "metadata";
          probeVideo.muted = true;
          const cleanup = () => {
            probeVideo.onloadedmetadata = null;
            probeVideo.onerror = null;
            probeVideo.removeAttribute("src");
            try { probeVideo.load(); } catch (_) {}
            URL.revokeObjectURL(u);
          };
          const timeoutId = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(`Timed out reading video metadata (${mimeType}).`));
          }, 10000);
          probeVideo.onloadedmetadata = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            const rawDur = Number.isFinite(probeVideo.duration) ? probeVideo.duration : null;
            const effectiveDur = (mp4Meta.videoTrackDuration && rawDur && rawDur > mp4Meta.videoTrackDuration + 0.08)
              ? mp4Meta.videoTrackDuration
              : rawDur;
            const meta = {
              width: probeVideo.videoWidth || null,
              height: probeVideo.videoHeight || null,
              duration: effectiveDur ? Math.round(effectiveDur * 10) / 10 : null,
              videoTrackDuration: mp4Meta.videoTrackDuration || null,
              audioTrackDuration: mp4Meta.audioTrackDuration || null
            };
            cleanup();
            resolve(meta);
          };
          probeVideo.onerror = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            cleanup();
            reject(new Error(`Browser failed to decode video stream (${mimeType}). Try WebM (VP9) or MP4 (H.264).`));
          };
          probeVideo.src = u;
        });
      }
      return {
        width: null,
        height: null,
        duration: mp4Meta.videoTrackDuration ? Math.round(mp4Meta.videoTrackDuration * 10) / 10 : null,
        videoTrackDuration: mp4Meta.videoTrackDuration || null,
        audioTrackDuration: mp4Meta.audioTrackDuration || null
      };
    }

    throw new Error(`Unsupported media type: ${mimeType}`);
  }

  /**
   * Import a media File/Blob into the shared extension IndexedDB with configurable size limits.
   */
  async function importMediaItem(fileOrBlob, options = {}) {
    if (!fileOrBlob || typeof fileOrBlob.size !== "number" || fileOrBlob.size <= 0) {
      throw new Error("Selected file is empty or unreadable.");
    }

    const maxAllowedBytes = Number(options.maxMediaSizeBytes) || DEFAULT_MAX_MEDIA_BYTES;
    const warnThresholdBytes = Number(options.warnMediaSizeBytes) || DEFAULT_WARN_MEDIA_BYTES;

    if (fileOrBlob.size > maxAllowedBytes) {
      throw new Error(
        `File size (${formatBytes(fileOrBlob.size)}) exceeds the configured maximum limit of ${formatBytes(maxAllowedBytes)}. Please compress the file or increase the limit in Settings.`
      );
    }

    let mimeType = (fileOrBlob.type || options.mimeType || "").split(";")[0].trim().toLowerCase();
    const rawName = String(fileOrBlob.name || options.name || "untitled-media").trim();

    if (!mimeType) {
      if (/\.webp$/i.test(rawName)) mimeType = "image/webp";
      else if (/\.avif$/i.test(rawName)) mimeType = "image/avif";
      else if (/\.png$/i.test(rawName)) mimeType = "image/png";
      else if (/\.jpe?g$/i.test(rawName)) mimeType = "image/jpeg";
      else if (/\.gif$/i.test(rawName)) mimeType = "image/gif";
      else if (/\.svg$/i.test(rawName)) mimeType = "image/svg+xml";
      else if (/\.webm$/i.test(rawName)) mimeType = "video/webm";
      else if (/\.mp4$/i.test(rawName)) mimeType = "video/mp4";
      else if (/\.(?:ogv|ogg)$/i.test(rawName)) mimeType = "video/ogg";
    }

    const isImage = SUPPORTED_IMAGE_MIMES.has(mimeType);
    const isVideo = SUPPORTED_VIDEO_MIMES.has(mimeType);
    if (!isImage && !isVideo) {
      throw new Error(
        `Unsupported file format "${mimeType || rawName}". Supported images: WebP, AVIF, PNG, JPEG, GIF, SVG. Supported videos: WebM, MP4, Ogg.`
      );
    }

    let workingBlob = fileOrBlob instanceof Blob
      ? fileOrBlob
      : new Blob([fileOrBlob], { type: mimeType });

    let animatedGif = false;
    if (mimeType === "image/gif") {
      animatedGif = await isAnimatedGif(workingBlob);
    } else if (mimeType === "image/svg+xml") {
      workingBlob = await sanitizeSvgBlob(workingBlob);
    }

    const meta = options.skipMetadataProbe
      ? { width: null, height: null, duration: null }
      : await inspectMediaMetadata(workingBlob, mimeType);

    let finalBlob = workingBlob;
    let finalMime = mimeType;
    let finalName = rawName;
    let width = meta.width;
    let height = meta.height;
    const sizeWarning = workingBlob.size > warnThresholdBytes
      ? `Large media file (${formatBytes(workingBlob.size)}): consider WebP or shorter WebM loops to reduce storage and memory footprint.`
      : null;

    let conversionReport = {
      attempted: false,
      converted: false,
      originalMime: mimeType,
      originalBytes: workingBlob.size,
      finalBytes: workingBlob.size,
      savedBytes: 0,
      keptOriginalId: null,
      sizeWarning,
      reason: sizeWarning
    };

    const canConvertRaster = (mimeType === "image/png" || mimeType === "image/jpeg") && !animatedGif;
    const shouldConvert = options.convertToWebP === true && canConvertRaster;

    if (shouldConvert) {
      conversionReport.attempted = true;
      try {
        const result = await convertRasterToWebP(workingBlob, {
          maxDimension: options.maxDimension || 2560,
          quality: options.quality || 0.86
        });
        if (result.blob && result.blob.size < workingBlob.size) {
          finalBlob = result.blob;
          finalMime = "image/webp";
          finalName = rawName.replace(/\.(png|jpe?g)$/i, "") + ".webp";
          width = result.width;
          height = result.height;
          conversionReport.converted = true;
          conversionReport.finalBytes = finalBlob.size;
          conversionReport.savedBytes = workingBlob.size - finalBlob.size;
          conversionReport.reason = `Converted to WebP: reduced file storage by ${formatBytes(conversionReport.savedBytes)}.`;
        } else {
          conversionReport.reason = "Original file was already smaller than or equal to WebP output; kept original.";
        }
      } catch (convErr) {
        conversionReport.reason = `WebP conversion skipped (${convErr.message}); kept original file.`;
      }
    } else if (mimeType === "image/gif" && animatedGif) {
      conversionReport.reason = "Animated GIF detected: preserved multi-frame GIF without static conversion.";
    } else if (mimeType === "image/svg+xml") {
      conversionReport.reason = "Vector SVG sanitized and preserved natively without rasterization.";
    }

    const db = await openExtensionMediaDB();
    const savedRecords = [];
    let origRecord = null;

    if (conversionReport.converted && options.preserveOriginal !== false) {
      const origId = "media_orig_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      origRecord = {
        id: origId,
        name: rawName + " (Original)",
        mimeType,
        mediaType: "image",
        size: workingBlob.size,
        width: meta.width,
        height: meta.height,
        duration: null,
        isAnimated: false,
        isOriginalBackup: true,
        createdAt: Date.now() - 1,
        blob: workingBlob
      };
      conversionReport.keptOriginalId = origId;
    }

    const primaryId = options.id || ("media_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8));
    const primaryRecord = {
      id: primaryId,
      name: finalName,
      mimeType: finalMime,
      mediaType: isVideo ? "video" : "image",
      size: finalBlob.size,
      originalBytes: workingBlob.size,
      savedBytes: conversionReport.savedBytes,
      width,
      height,
      duration: meta.duration,
      videoTrackDuration: meta.videoTrackDuration || null,
      audioTrackDuration: meta.audioTrackDuration || null,
      isAnimated: animatedGif,
      originalBackupId: conversionReport.keptOriginalId,
      conversionReport,
      createdAt: Date.now(),
      blob: finalBlob
    };

    if (origRecord) {
      await putRecordsWithQuotaGuard(db, [origRecord, primaryRecord]);
      savedRecords.push(primaryRecord, origRecord);
    } else {
      await putRecordWithQuotaGuard(db, primaryRecord);
      savedRecords.push(primaryRecord);
    }

    return {
      primaryRecord: stripBlobFromMetadata(primaryRecord),
      allSaved: savedRecords.map(stripBlobFromMetadata),
      conversionReport
    };
  }

  function mapQuotaOrIdbError(err, fallbackMsg) {
    if (err && (err.name === "QuotaExceededError" || /quota/i.test(err.message || ""))) {
      return new Error("Browser storage quota exceeded. Existing files were preserved; please delete unused items from the Media Library.");
    }
    return err || new Error(fallbackMsg);
  }

  function putRecordsWithQuotaGuard(db, records) {
    return new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(MEDIA_STORE, "readwrite");
      } catch (err) {
        dbInstancePromise = null;
        return reject(err);
      }
      const store = tx.objectStore(MEDIA_STORE);
      for (const record of records) {
        const req = store.put(record);
        req.onerror = () => reject(mapQuotaOrIdbError(req.error, "Failed to write media record to IndexedDB."));
      }
      tx.oncomplete = () => resolve(records);
      tx.onerror = () => reject(mapQuotaOrIdbError(tx.error, "IndexedDB transaction failed."));
      tx.onabort = () => reject(mapQuotaOrIdbError(tx.error, "IndexedDB transaction aborted."));
    });
  }

  function putRecordWithQuotaGuard(db, record) {
    return putRecordsWithQuotaGuard(db, [record]).then(() => record);
  }

  function stripBlobFromMetadata(rec) {
    if (!rec) return null;
    const { blob, ...metadata } = rec;
    return metadata;
  }

  async function listMediaMetadata(filterOptions = {}) {
    let records = [];
    if (typeof indexedDB !== "undefined") {
      try {
        const db = await openExtensionMediaDB();
        records = await new Promise((resolve, reject) => {
          let tx;
          try {
            tx = db.transaction(MEDIA_STORE, "readonly");
          } catch (err) {
            dbInstancePromise = null;
            return reject(err);
          }
          const req = tx.objectStore(MEDIA_STORE).getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error || new Error("Failed to read media metadata."));
          tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed."));
          tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted."));
        });
      } catch (_) {}
    }

    let items = records.map(stripBlobFromMetadata);
    if (filterOptions.includePresets !== false) {
      items = [...BUILTIN_PRESETS, ...items];
    }
    if (filterOptions.mediaType && filterOptions.mediaType !== "all") {
      items = items.filter((item) => item.mediaType === filterOptions.mediaType);
    }
    if (filterOptions.query && filterOptions.query.trim()) {
      const q = filterOptions.query.trim().toLowerCase();
      items = items.filter(
        (item) =>
          (item.name || "").toLowerCase().includes(q) ||
          (item.mimeType || "").toLowerCase().includes(q)
      );
    }

    const sortBy = filterOptions.sortBy || "newest";
    items.sort((a, b) => {
      if (sortBy === "name") return (a.name || "").localeCompare(b.name || "");
      if (sortBy === "size-desc") return (b.size || 0) - (a.size || 0);
      if (sortBy === "size-asc") return (a.size || 0) - (b.size || 0);
      if (sortBy === "oldest") return (a.createdAt || 0) - (b.createdAt || 0);
      return (b.createdAt || 0) - (a.createdAt || 0);
    });

    return items;
  }

  async function getMediaRecordWithBlob(id) {
    if (!id) return null;
    if (id.startsWith("preset_")) {
      return BUILTIN_PRESETS.find((p) => p.id === id) || null;
    }
    if (typeof indexedDB === "undefined") return null;
    const db = await openExtensionMediaDB();
    return new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(MEDIA_STORE, "readonly");
      } catch (err) {
        dbInstancePromise = null;
        return reject(err);
      }
      const req = tx.objectStore(MEDIA_STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
      tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed."));
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted."));
    });
  }

  async function deleteMediaRecord(id) {
    if (!id || id.startsWith("preset_") || typeof indexedDB === "undefined") return false;
    const db = await openExtensionMediaDB();
    return new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(MEDIA_STORE, "readwrite");
      } catch (err) {
        dbInstancePromise = null;
        return reject(err);
      }
      tx.objectStore(MEDIA_STORE).delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed."));
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted."));
    });
  }

  async function getStorageUsageStats() {
    let records = [];
    if (typeof indexedDB !== "undefined") {
      try {
        const db = await openExtensionMediaDB();
        records = await new Promise((resolve, reject) => {
          let tx;
          try {
            tx = db.transaction(MEDIA_STORE, "readonly");
          } catch (err) {
            dbInstancePromise = null;
            return reject(err);
          }
          const req = tx.objectStore(MEDIA_STORE).getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error || new Error("Failed to read storage stats."));
          tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed."));
          tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted."));
        });
      } catch (_) {}
    }

    let totalBytes = 0;
    let imageCount = 0;
    let videoCount = 0;
    for (const r of records) {
      totalBytes += r.size || (r.blob ? r.blob.size : 0) || 0;
      if (r.mediaType === "video") videoCount++;
      else imageCount++;
    }

    let quotaBytes = null;
    if (typeof navigator !== "undefined" && navigator.storage && typeof navigator.storage.estimate === "function") {
      try {
        const est = await navigator.storage.estimate();
        quotaBytes = est.quota || null;
      } catch (_) {}
    }

    return {
      itemCount: records.length,
      imageCount,
      videoCount,
      totalBytes,
      formattedTotal: formatBytes(totalBytes),
      quotaBytes
    };
  }

  // =========================================================================
  // 2. BOUNDED, CANCELLATION-AWARE CHUNKED MEDIA TRANSPORT ENGINE
  // =========================================================================
  /**
   * Compute incremental 32-bit FNV-1a checksum over a Uint8Array chunk.
   */
  function updateFnv1a32(bytes, hash = 0x811c9dc5) {
    let h = hash >>> 0;
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  function uint8SliceToBase64(bytes) {
    let binary = "";
    const step = 0x4000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  function base64ToUint8Slice(b64) {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }

  /**
   * Create a bounded, cancellation-aware sender session that slices a Blob into
   * fixed-size chunks (`chunkSizeBytes`, default 256 KB) lazily on demand.
   * Never converts the entire file into Base64 at once; only a single 256 KB slice
   * is read and encoded per acknowledged step.
   */
  function createBoundedBlobSenderSession(record, options = {}) {
    const blob = record.blob;
    if (!blob || typeof blob.size !== "number") {
      throw new Error("Invalid Blob for transfer session.");
    }
    const maxBytes = Number(options.maxMediaSizeBytes) || DEFAULT_MAX_MEDIA_BYTES;
    if (blob.size > maxBytes) {
      throw new Error(
        `Media size (${formatBytes(blob.size)}) exceeds the maximum transfer limit of ${formatBytes(maxBytes)}.`
      );
    }

    const chunkSize = Math.max(4096, Number(options.chunkSizeBytes) || DEFAULT_CHUNK_SIZE_BYTES);
    const totalBytes = blob.size;
    const totalChunks = Math.max(1, Math.ceil(totalBytes / chunkSize));
    const transferId = options.transferId || ("tx_" + Date.now() + "_" + Math.random().toString(36).slice(2, 9));

    let currentChunkIndex = 0;
    let runningHash = 0x811c9dc5;
    let cancelled = false;
    let completed = false;
    let readChain = Promise.resolve();

    const { blob: _omitted, ...metadata } = record;

    function readNextChunkPacket() {
      const task = readChain.then(async () => {
        if (cancelled) throw new Error(`Transfer ${transferId} was cancelled.`);
        if (completed || currentChunkIndex >= totalChunks) return null;

        const idx = currentChunkIndex;
        const start = idx * chunkSize;
        const end = Math.min(totalBytes, start + chunkSize);
        const sliceBlob = blob.slice(start, end);
        const buf = await sliceBlob.arrayBuffer();
        if (cancelled) throw new Error(`Transfer ${transferId} was cancelled.`);

        const bytes = new Uint8Array(buf);
        runningHash = updateFnv1a32(bytes, runningHash);
        currentChunkIndex++;

        const isFinalChunk = currentChunkIndex >= totalChunks;
        if (isFinalChunk) completed = true;

        return {
          transferId,
          chunkIndex: idx,
          totalChunks,
          byteLength: bytes.length,
          totalBytes,
          chunkBase64: uint8SliceToBase64(bytes),
          checksumSoFar: runningHash >>> 0,
          isFinalChunk
        };
      });
      readChain = task.catch(() => {});
      return task;
    }

    function cancel() {
      cancelled = true;
    }

    return {
      transferId,
      metadata,
      mimeType: blob.type || record.mimeType || "application/octet-stream",
      totalBytes,
      totalChunks,
      chunkSize,
      readNextChunkPacket,
      cancel,
      isCancelled: () => cancelled,
      isCompleted: () => completed
    };
  }

  /**
   * Create a bounded receiver accumulator that validates chunk ordering, size limits,
   * and final FNV-1a checksum before assembling the final `Blob(parts)` without intermediate concatenation.
   */
  function createBoundedBlobReceiverSession(initPacket, options = {}) {
    const {
      transferId,
      metadata,
      mimeType,
      totalBytes,
      totalChunks
    } = initPacket || {};

    if (typeof transferId !== "string" || !transferId || !Number.isSafeInteger(totalBytes) || totalBytes < 0) {
      throw new Error("Invalid transfer initialization packet.");
    }

    const maxBytes = Number(options.maxMediaSizeBytes) || DEFAULT_MAX_MEDIA_BYTES;
    if (totalBytes > maxBytes) {
      throw new Error(
        `Incoming media (${formatBytes(totalBytes)}) exceeds the maximum limit of ${formatBytes(maxBytes)}.`
      );
    }

    const maxExpectedChunks = Math.max(1, Math.ceil(totalBytes / 4096) + 2);
    if (!Number.isSafeInteger(totalChunks) || totalChunks < 1 || totalChunks > maxExpectedChunks) {
      throw new Error("Invalid transfer initialization packet.");
    }

    const parts = [];
    let receivedBytes = 0;
    let expectedChunkIndex = 0;
    let runningHash = 0x811c9dc5;
    let disposed = false;

    function acceptChunkPacket(packet) {
      if (disposed) {
        throw new Error(`Receiver session ${transferId} is already disposed.`);
      }
      if (!packet || packet.transferId !== transferId) {
        dispose();
        throw new Error(`Transfer ID mismatch: expected ${transferId}, got ${packet?.transferId}.`);
      }
      if (
        expectedChunkIndex >= totalChunks ||
        !Number.isSafeInteger(packet.chunkIndex) ||
        packet.chunkIndex !== expectedChunkIndex
      ) {
        dispose();
        throw new Error(`Out-of-order chunk in ${transferId}: expected index ${expectedChunkIndex}, got ${packet.chunkIndex}.`);
      }
      if (typeof packet.chunkBase64 !== "string") {
        dispose();
        throw new Error(`Invalid chunk payload encoding in ${transferId}.`);
      }

      let bytes;
      try {
        bytes = base64ToUint8Slice(packet.chunkBase64);
      } catch (err) {
        dispose();
        throw new Error(`Failed to decode chunk ${packet.chunkIndex} in ${transferId}: ${err.message || "invalid base64"}`);
      }

      const isFinalExpected = expectedChunkIndex === totalChunks - 1;
      if (!isFinalExpected && bytes.length === 0) {
        dispose();
        throw new Error(`Empty non-final chunk ${packet.chunkIndex} rejected in ${transferId}.`);
      }
      if (bytes.length !== packet.byteLength) {
        dispose();
        throw new Error(`Chunk ${packet.chunkIndex} byte length mismatch (${bytes.length} vs ${packet.byteLength}).`);
      }
      if (receivedBytes + bytes.length > totalBytes) {
        dispose();
        throw new Error(`Transfer ${transferId} overflowed declared size (${totalBytes} B).`);
      }

      runningHash = updateFnv1a32(bytes, runningHash);
      parts.push(bytes);
      receivedBytes += bytes.length;
      expectedChunkIndex++;

      return {
        acknowledgedChunkIndex: packet.chunkIndex,
        receivedBytes,
        isComplete: expectedChunkIndex === totalChunks
      };
    }

    function finalize(expectedChecksum) {
      if (disposed) {
        throw new Error(`Cannot finalize disposed transfer ${transferId}.`);
      }
      if (expectedChunkIndex !== totalChunks || receivedBytes !== totalBytes) {
        dispose();
        throw new Error(
          `Incomplete transfer ${transferId}: received ${receivedBytes}/${totalBytes} bytes across ${expectedChunkIndex}/${totalChunks} chunks.`
        );
      }
      if (expectedChecksum !== undefined && (runningHash >>> 0) !== (expectedChecksum >>> 0)) {
        dispose();
        throw new Error(`Integrity checksum mismatch for transfer ${transferId}.`);
      }
      const reconstructedBlob = new Blob(parts, { type: mimeType || "application/octet-stream" });
      parts.length = 0;
      disposed = true;
      return {
        transferId,
        record: metadata,
        blob: reconstructedBlob,
        totalBytes: reconstructedBlob.size,
        checksum: runningHash >>> 0
      };
    }

    function dispose() {
      parts.length = 0;
      receivedBytes = 0;
      disposed = true;
    }

    return {
      transferId,
      totalBytes,
      totalChunks,
      acceptChunkPacket,
      finalize,
      dispose,
      isDisposed: () => disposed
    };
  }

  // =========================================================================
  // 3. CONFLICT-SAFE ORIGIN-SCOPED SITE CONFIGURATION STORAGE & MIGRATION
  // =========================================================================
  let storageMutexChain = Promise.resolve();

  function withStorageLock(taskFn) {
    const next = storageMutexChain.then(() => taskFn());
    storageMutexChain = next.catch(() => {});
    return next;
  }

  // Multi-part public suffixes (ccTLD 2nd/3rd-level registries + major multi-tenant hosting suffixes).
  // Used by `deriveRegistrableDomain` and `parseDomainInfo` so subdomains under `.co.uk`, `.com.au`,
  // `.github.io`, `.vercel.app`, etc. resolve to the true registrable site boundary (eTLD+1).
  const MULTI_PART_SLD = new Set([
    // Country-code 2-label public suffixes
    "co.uk", "org.uk", "me.uk", "ltd.uk", "plc.uk", "net.uk", "sch.uk", "ac.uk", "gov.uk", "nhs.uk", "police.uk",
    "com.au", "net.au", "org.au", "edu.au", "gov.au", "asn.au", "id.au",
    "co.nz", "org.nz", "net.nz", "govt.nz", "ac.nz", "school.nz", "geek.nz", "kiwi.nz",
    "co.jp", "ne.jp", "or.jp", "go.jp", "ac.jp", "ed.jp", "gr.jp", "lg.jp",
    "com.br", "net.br", "org.br", "gov.br", "edu.br",
    "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn",
    "com.sg", "edu.sg", "gov.sg", "org.sg", "net.sg",
    "co.in", "net.in", "org.in", "gen.in", "firm.in", "ind.in", "ac.in", "edu.in", "gov.in", "nic.in", "res.in",
    "co.za", "org.za", "net.za", "gov.za", "ac.za", "edu.za",
    "com.mx", "org.mx", "gob.mx", "edu.mx", "net.mx",
    "com.tr", "org.tr", "net.tr", "edu.tr", "gov.tr", "gen.tr", "biz.tr",
    "co.kr", "ne.kr", "or.kr", "re.kr", "pe.kr", "go.kr", "ac.kr",
    "com.tw", "org.tw", "net.tw", "edu.tw", "gov.tw",
    "com.hk", "org.hk", "net.hk", "edu.hk", "gov.hk",
    "com.my", "org.my", "net.my", "edu.my", "gov.my",
    "com.ph", "org.ph", "net.ph", "edu.ph", "gov.ph",
    "com.ru", "net.ru", "org.ru",
    "gc.ca", "qc.ca", "ab.ca", "bc.ca", "mb.ca", "nb.ca", "nf.ca", "nl.ca", "ns.ca", "nt.ca", "nu.ca", "on.ca", "pe.ca", "sk.ca", "yk.ca",
    "co.il", "org.il", "net.il", "ac.il", "gov.il",
    "co.id", "or.id", "ac.id", "go.id", "web.id", "sch.id",
    "com.ar", "org.ar", "gov.ar", "gob.ar", "edu.ar",
    "com.co", "org.co", "gov.co", "edu.co",
    "com.pe", "org.pe", "gob.pe", "edu.pe",
    "com.ua", "org.ua", "net.ua", "gov.ua", "edu.ua",
    "com.pl", "net.pl", "org.pl", "gov.pl", "edu.pl",
    "com.vn", "net.vn", "org.vn", "gov.vn", "edu.vn",
    "co.th", "or.th", "ac.th", "go.th", "in.th",
    "com.sa", "net.sa", "org.sa", "gov.sa", "edu.sa",
    "com.eg", "org.eg", "gov.eg", "edu.eg",
    "com.ng", "org.ng", "gov.ng", "edu.ng",
    "co.ke", "or.ke", "ac.ke", "go.ke",
    "com.pk", "org.pk", "gov.pk", "edu.pk",
    "com.bd", "org.bd", "gov.bd", "edu.bd",
    "com.es", "nom.es", "org.es", "gob.es", "edu.es",
    "eu.org", "uk.com", "us.com", "de.com",
    // Country-code 3-label public suffixes
    "act.edu.au", "nsw.edu.au", "vic.edu.au", "qld.edu.au", "wa.edu.au", "sa.edu.au", "tas.edu.au", "nt.edu.au",
    "blogspot.co.uk",
    // Multi-tenant hosting & platform public suffixes (PSL private section)
    "github.io", "gitlab.io", "bitbucket.io", "sourceforge.io",
    "pages.dev", "workers.dev", "vercel.app", "netlify.app",
    "herokuapp.com", "onrender.com", "fly.dev", "railway.app", "surge.sh", "deno.dev",
    "web.app", "firebaseapp.com", "appspot.com", "cloudfront.net", "azurewebsites.net", "s3.amazonaws.com",
    "blogspot.com", "wordpress.com", "tumblr.com", "substack.com", "notion.site",
    "glitch.me", "repl.co", "replit.app", "readthedocs.io", "neocities.org",
    "itch.io", "carrd.co", "webflow.io", "framer.website", "wixsite.com",
    "myshopify.com", "kinsta.cloud", "pantheonsite.io", "pythonanywhere.com"
  ]);

  function isIpOrLocalhostHost(hostname) {
    if (typeof hostname !== "string" || !hostname) return false;
    const h = hostname.trim().toLowerCase().replace(/\.+$/, "");
    if (h === "localhost") return true;
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(h)) return true;
    if (h.includes(":") || (h.startsWith("[") && h.endsWith("]"))) return true;
    return false;
  }

  function normalizeHostname(urlOrHostname) {
    if (!urlOrHostname) return "";
    let raw = String(urlOrHostname).trim().toLowerCase();
    if (!raw) return "";
    try {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        raw = new URL(raw).hostname.toLowerCase();
      } else {
        raw = raw.split("/")[0].split("?")[0].split("#")[0];
        const ipv6Bracket = raw.match(/^(\[[^\]]+\])(?::\d+)?$/);
        if (ipv6Bracket) {
          raw = ipv6Bracket[1];
        } else if (raw.indexOf(":") === raw.lastIndexOf(":")) {
          // Strip :port only for non-IPv6 hosts (single colon)
          raw = raw.replace(/:\d+$/, "");
        }
      }
    } catch (_) {
      raw = raw.split("/")[0].split("?")[0].split("#")[0];
      const ipv6Bracket = raw.match(/^(\[[^\]]+\])(?::\d+)?$/);
      if (ipv6Bracket) {
        raw = ipv6Bracket[1];
      } else if (raw.indexOf(":") === raw.lastIndexOf(":")) {
        raw = raw.replace(/:\d+$/, "");
      }
    }
    return raw.replace(/\.+$/, "");
  }

  function isBarePublicSuffix(hostname) {
    if (!hostname || isIpOrLocalhostHost(hostname)) return false;
    const h = hostname.toLowerCase().replace(/\.+$/, "");
    if (!h.includes(".")) return true; // single-label TLD like "com"
    return MULTI_PART_SLD.has(h);
  }

  function stripWwwPrefix(hostname) {
    const h = normalizeHostname(hostname);
    if (!h || isIpOrLocalhostHost(h)) return h;
    if (h.startsWith("www.")) {
      const rest = h.slice(4);
      // Only strip `www.` when the remainder is a real domain, not a bare public suffix (e.g. `www.co.uk`)
      if (rest && rest.includes(".") && !isBarePublicSuffix(rest)) {
        return rest;
      }
    }
    return h;
  }

  function deriveRegistrableDomain(urlOrHostname) {
    if (!urlOrHostname) return "";
    let raw = String(urlOrHostname).trim().toLowerCase();
    // Handle wildcard inputs like `*.app.example.com` or `https://*.example.com`
    raw = raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)\*\./i, "$1").replace(/^\*\./, "");
    raw = normalizeHostname(raw);
    if (!raw) return "";

    if (isIpOrLocalhostHost(raw)) {
      return raw;
    }

    const parts = raw.split(".").filter(Boolean);
    if (parts.length <= 1) {
      return parts.join(".");
    }

    if (parts.length >= 4) {
      const lastThree = `${parts[parts.length - 3]}.${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
      if (MULTI_PART_SLD.has(lastThree)) {
        return parts.slice(-4).join(".");
      }
    }

    if (parts.length >= 3) {
      const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
      if (MULTI_PART_SLD.has(lastTwo)) {
        return parts.slice(-3).join(".");
      }
    }

    if (parts.length <= 2) {
      return parts.join(".");
    }

    return parts.slice(-2).join(".");
  }

  function parseDomainInfo(urlOrHostname) {
    const hostname = normalizeHostname(urlOrHostname);
    if (!hostname) {
      return {
        hostname: "",
        registrableDomain: "",
        publicSuffix: "",
        subdomain: "",
        subdomainLabels: [],
        isApex: false,
        isWww: false,
        isSubdomain: false,
        isIpOrLocalhost: false,
        canonicalHostname: ""
      };
    }

    const isIpOrLocal = isIpOrLocalhostHost(hostname);
    if (isIpOrLocal) {
      return {
        hostname,
        registrableDomain: hostname,
        publicSuffix: "",
        subdomain: "",
        subdomainLabels: [],
        isApex: false,
        isWww: false,
        isSubdomain: false,
        isIpOrLocalhost: true,
        canonicalHostname: hostname
      };
    }

    const registrableDomain = deriveRegistrableDomain(hostname);
    const regParts = registrableDomain.split(".").filter(Boolean);
    const publicSuffix = regParts.length >= 2 ? regParts.slice(1).join(".") : "";
    let subdomain = "";
    if (hostname !== registrableDomain && hostname.endsWith("." + registrableDomain)) {
      subdomain = hostname.slice(0, hostname.length - registrableDomain.length - 1);
    }
    const subdomainLabels = subdomain ? subdomain.split(".").filter(Boolean) : [];
    const canonicalHostname = stripWwwPrefix(hostname);

    return {
      hostname,
      registrableDomain,
      publicSuffix,
      subdomain,
      subdomainLabels,
      isApex: subdomain === "" && !isBarePublicSuffix(hostname),
      isWww: subdomain === "www",
      isSubdomain: subdomain !== "",
      isIpOrLocalhost: false,
      canonicalHostname
    };
  }

  /**
   * Compute canonical site identity from a URL or Location object.
   * Defaults to exact origin (`protocol://hostname:port`).
   */
  function deriveSiteIdentity(urlOrLocation) {
    try {
      const u = typeof urlOrLocation === "string"
        ? new URL(urlOrLocation)
        : new URL(urlOrLocation.href || `${urlOrLocation.protocol}//${urlOrLocation.host}`);
      if (u.protocol === "file:") {
        const cleanPath = (u.pathname || "/").replace(/\/[^/]*$/, "/") || "/";
        return {
          originKey: `file://${cleanPath}`,
          protocol: "file:",
          hostname: "local-file",
          port: "",
          hostWithPort: "local-file",
          registrableDomain: "local-file",
          subdomain: ""
        };
      }
      const cleanHost = u.hostname.toLowerCase().replace(/\.+$/, "");
      const originKey = `${u.protocol}//${cleanHost}${u.port ? ":" + u.port : ""}`.toLowerCase();
      const domainInfo = parseDomainInfo(cleanHost);
      return {
        originKey,
        protocol: u.protocol.toLowerCase(),
        hostname: cleanHost,
        port: u.port || "",
        hostWithPort: `${cleanHost}${u.port ? ":" + u.port : ""}`.toLowerCase(),
        registrableDomain: domainInfo.registrableDomain,
        subdomain: domainInfo.subdomain
      };
    } catch (_) {
      const raw = String(urlOrLocation || "local-page").trim().toLowerCase();
      if (/^https?:\/\//.test(raw)) {
        const hostPart = (raw.split("//")[1] || raw).split("/")[0];
        const cleanHost = normalizeHostname(hostPart);
        const domainInfo = parseDomainInfo(cleanHost);
        return {
          originKey: raw.replace(/\/+$/, ""),
          protocol: raw.split("//")[0],
          hostname: cleanHost,
          port: "",
          hostWithPort: hostPart,
          registrableDomain: domainInfo.registrableDomain,
          subdomain: domainInfo.subdomain
        };
      }
      const cleanHost = normalizeHostname(raw);
      const ipv6PortMatch = raw.match(/^\[[^\]]+\]:(\d+)$/);
      const port = ipv6PortMatch
        ? ipv6PortMatch[1]
        : (raw.indexOf(":") === raw.lastIndexOf(":") ? ((raw.match(/:(\d+)$/) || ["", ""])[1]) : "");
      const hostWithPort = port ? `${cleanHost}:${port}` : cleanHost;
      const domainInfo = parseDomainInfo(cleanHost);
      return {
        originKey: `https://${hostWithPort}`,
        protocol: "https:",
        hostname: cleanHost,
        port,
        hostWithPort,
        registrableDomain: domainInfo.registrableDomain,
        subdomain: domainInfo.subdomain
      };
    }
  }

  function makeStorageKeyForSite(siteKey) {
    return `${SITE_KEY_PREFIX}${siteKey}`;
  }

  /**
   * Build a stable extension-storage key for legacy media migration performed by a
   * top-level HTTP(S) page. Keep it separate by exact origin, including port.
   */
  function legacyPageMediaMigrationStorageKey(rawOrigin) {
    let parsed;
    try { parsed = new URL(String(rawOrigin || "")); }
    catch (_) { throw new Error("Invalid origin for legacy media migration marker."); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Legacy media migration markers require an HTTP or HTTPS origin.");
    }
    if (parsed.origin === "null") throw new Error("Opaque origins cannot have legacy media migration markers.");
    return `legacyPageMediaMigration::${encodeURIComponent(parsed.origin.toLowerCase())}`;
  }

  /**
   * Check whether a candidate stored site record applies to a given page URL/Location
   * according to its configured `matchScope` (`"origin"` | `"hostname"` | `"subdomain"`).
   *
   * Specificity hierarchy (guaranteed non-overlapping):
   * - origin exact match: 1000
   * - hostname exact host + port: 800; exact host: 750
   * - subdomain exact host + port: 600; exact host: 550
   * - subdomain `www.`-normalized apex match: 500
   * - subdomain descendant match: 300 + depth * 20 (most specific subdomain wins!)
   */
  function doesSiteRecordMatchIdentity(record, pageIdentity) {
    if (!record || !pageIdentity) return { matches: false, specificity: 0 };
    const scope = record.matchScope || "origin";
    const recId = deriveSiteIdentity(record.siteKey || record.originKey || record.hostname || "");
    const recHost = normalizeHostname(recId.hostname);
    const pageHost = normalizeHostname(pageIdentity.hostname);

    if (scope === "origin") {
      if (record.siteKey === pageIdentity.originKey || recId.originKey === pageIdentity.originKey) {
        return { matches: true, specificity: 1000 };
      }
      return { matches: false, specificity: 0 };
    }

    if (scope === "hostname") {
      if (recHost && recHost === pageHost && recId.port === (pageIdentity.port || "")) {
        return { matches: true, specificity: 800 };
      }
      if (recHost && recHost === pageHost) {
        return { matches: true, specificity: 750 };
      }
      return { matches: false, specificity: 0 };
    }

    if (scope === "subdomain") {
      if (!recHost || !pageHost || isBarePublicSuffix(recHost)) {
        return { matches: false, specificity: 0 };
      }
      // IPv4, IPv6, and localhost only match exact host equality (never suffix matching)
      if (isIpOrLocalhostHost(recHost) || isIpOrLocalhostHost(pageHost)) {
        if (recHost === pageHost) {
          return { matches: true, specificity: recId.port === (pageIdentity.port || "") ? 600 : 550 };
        }
        return { matches: false, specificity: 0 };
      }
      if (recHost === pageHost) {
        return { matches: true, specificity: recId.port === (pageIdentity.port || "") ? 600 : 550 };
      }
      if (pageHost.endsWith("." + recHost)) {
        const depth = Math.min(recHost.split(".").length, 9);
        return { matches: true, specificity: 300 + depth * 20 + Math.min(recHost.length, 100) * 0.01 };
      }
      // `www.` normalization in subdomain scope: a record saved on `www.example.com`
      // with `matchScope: "subdomain"` also covers `example.com` and `*.example.com`.
      const recStripped = stripWwwPrefix(recHost);
      if (recStripped !== recHost && !isBarePublicSuffix(recStripped)) {
        if (pageHost === recStripped) {
          return { matches: true, specificity: 500 };
        }
        if (pageHost.endsWith("." + recStripped)) {
          const depth = Math.min(recStripped.split(".").length, 9);
          return { matches: true, specificity: 300 + depth * 20 - 1 + Math.min(recStripped.length, 100) * 0.01 };
        }
      }
      return { matches: false, specificity: 0 };
    }

    return { matches: false, specificity: 0 };
  }

  /**
   * One-time safe migration from legacy v2.0 `siteConfigs` (keyed by bare hostname)
   * to v2.0.1 per-site keys (`siteCfg::<siteKey>`).
   * - Never deletes the original `siteConfigs` before verification.
   * - Stores a permanent recovery copy in `legacySiteConfigsBackup_v2_0`.
   * - Detects conflicts if a per-site key already exists and records both for recovery.
   */
  async function migrateLegacySiteConfigsOnce(storageArea) {
    if (!storageArea) return { migrated: false, reason: "no-storage" };
    return withStorageLock(async () => {
      const existing = await storageArea.get([MIGRATION_STATE_KEY, "siteConfigs", SITE_INDEX_KEY]);
      if (existing[MIGRATION_STATE_KEY] && existing[MIGRATION_STATE_KEY].completed === true) {
        return { migrated: false, alreadyCompleted: true, state: existing[MIGRATION_STATE_KEY] };
      }

      const legacyMap = existing.siteConfigs;
      const indexMap = existing[SITE_INDEX_KEY] && typeof existing[SITE_INDEX_KEY] === "object"
        ? { ...existing[SITE_INDEX_KEY] }
        : {};
      const conflicts = [];
      let migratedCount = 0;

      if (legacyMap && typeof legacyMap === "object" && !Array.isArray(legacyMap)) {
        await storageArea.set({ [LEGACY_BACKUP_KEY]: JSON.parse(JSON.stringify(legacyMap)) });

        for (const [legacyKey, rawConfig] of Object.entries(legacyMap)) {
          if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
            conflicts.push({ legacyKey, reason: "malformed-legacy-record" });
            continue;
          }

          const identity = deriveSiteIdentity(legacyKey);
          const canonicalSiteKey = /^https?:\/\/|^file:\/\//i.test(legacyKey)
            ? identity.originKey
            : `https://${identity.hostWithPort}`;
          const storageKey = makeStorageKeyForSite(canonicalSiteKey);

          const currentStored = await storageArea.get([storageKey]);
          const existingV201 = currentStored[storageKey];

          const normalizedComponents = {};
          for (const [compKey, compVal] of Object.entries(rawConfig.components || {})) {
            if (!compVal || typeof compVal !== "object") continue;
            const isWholePage = compKey === "body" || compKey === "root_page";
            const cid = isWholePage ? "root_page" : compKey;
            normalizedComponents[cid] = {
              ...compVal,
              id: cid,
              locator: compVal.locator || {
                id: cid,
                isWholePage,
                label: compVal.friendlyName || (isWholePage ? "Entire Website" : "Page Area"),
                tagName: isWholePage ? "body" : "div",
                fallbackSelector: compKey
              }
            };
          }

          const migratedRecord = {
            siteKey: canonicalSiteKey,
            hostname: identity.hostname,
            // Legacy configs were hostname-keyed, so preserve hostname matching unless already origin-scoped
            matchScope: rawConfig.matchScope || (/^https?:\/\//i.test(legacyKey) ? "origin" : "hostname"),
            enabled: rawConfig.enabled !== false,
            revision: Number(rawConfig.revision) || 1,
            updatedAt: rawConfig.updatedAt || Date.now(),
            migratedFromLegacyKey: legacyKey,
            components: normalizedComponents
          };

          if (existingV201 && JSON.stringify(existingV201.components) !== JSON.stringify(migratedRecord.components)) {
            // Conflict detected: preserve both by writing a recovery record and keeping the newer one
            const conflictBackupKey = `siteCfgConflict::${canonicalSiteKey}::${Date.now()}`;
            await storageArea.set({ [conflictBackupKey]: migratedRecord });
            conflicts.push({
              legacyKey,
              siteKey: canonicalSiteKey,
              conflictBackupKey,
              reason: "existing-v201-record-differs"
            });
          } else {
            await storageArea.set({ [storageKey]: migratedRecord });
            indexMap[canonicalSiteKey] = {
              siteKey: canonicalSiteKey,
              hostname: identity.hostname,
              matchScope: migratedRecord.matchScope,
              revision: migratedRecord.revision,
              updatedAt: migratedRecord.updatedAt
            };
            migratedCount++;
          }
        }
      }

      const migrationState = {
        completed: true,
        version: "2.0.1",
        migratedCount,
        conflicts,
        completedAt: Date.now()
      };

      await storageArea.set({
        [SITE_INDEX_KEY]: indexMap,
        [MIGRATION_STATE_KEY]: migrationState
      });

      return { migrated: true, migratedCount, conflicts, state: migrationState };
    });
  }

  /**
   * Resolve the best-matching site configuration for a page URL or origin/hostname identifier.
   * Specificity order:
   * 1. Exact origin key match (`https://example.com:8443`)
   * 2. Hostname scope match (`example.com` across http/https)
   * 3. Subdomain scope match (`*.example.com`)
   */
  async function getSiteConfigForTarget(storageArea, targetUrlOrKey) {
    const identity = deriveSiteIdentity(targetUrlOrKey);
    const directStorageKey = makeStorageKeyForSite(identity.originKey);

    const initialFetch = await storageArea.get([directStorageKey, SITE_INDEX_KEY, "globalSettings"]);
    const globalSettings = initialFetch.globalSettings || {};
    let matchedTheme = await findThemeForTarget(storageArea, targetUrlOrKey);

    const resolveThemeForRecord = async (record) => {
      if (record && record.themeId && (!matchedTheme || matchedTheme.id !== record.themeId)) {
        const explicitTheme = await getDomainTheme(storageArea, record.themeId);
        if (explicitTheme) return explicitTheme;
      }
      return matchedTheme;
    };

    const applyThemeIfPresent = (record, themeToApply) => {
      const cloned = JSON.parse(JSON.stringify(record));
      if (themeToApply && (!cloned.components || Object.keys(cloned.components).length === 0)) {
        if (themeToApply.defaultMedia?.mediaId || (Array.isArray(themeToApply.defaultMedia?.playlist) && themeToApply.defaultMedia.playlist.length > 0)) {
          cloned.components = {
            root_page: {
              id: "root_page",
              friendlyName: "Entire Website",
              locator: { id: "root_page", isWholePage: true, label: "Entire Website", tagName: "body" }
            }
          };
        }
      }
      return resolveEffectiveConfig(cloned, themeToApply || null, globalSettings);
    };

    if (initialFetch[directStorageKey]) {
      const effectiveTheme = await resolveThemeForRecord(initialFetch[directStorageKey]);
      return {
        matched: true,
        siteKey: identity.originKey,
        siteConfig: applyThemeIfPresent(initialFetch[directStorageKey], effectiveTheme),
        domainTheme: effectiveTheme || null
      };
    }

    const indexMap = initialFetch[SITE_INDEX_KEY] || {};
    const candidateKeys = Object.keys(indexMap).map(makeStorageKeyForSite);
    if (candidateKeys.length > 0) {
      const allStored = await storageArea.get(candidateKeys);
      let bestRecord = null;
      let bestSpecificity = 0;
      let bestUpdatedAt = -1;

      for (const record of Object.values(allStored)) {
        if (!record || typeof record !== "object") continue;
        const evalMatch = doesSiteRecordMatchIdentity(record, identity);
        const updatedAt = Number(record.updatedAt || 0);
        if (
          evalMatch.matches &&
          (evalMatch.specificity > bestSpecificity ||
            (evalMatch.specificity === bestSpecificity && updatedAt > bestUpdatedAt))
        ) {
          bestSpecificity = evalMatch.specificity;
          bestUpdatedAt = updatedAt;
          bestRecord = record;
        }
      }

      if (bestRecord) {
        const effectiveTheme = await resolveThemeForRecord(bestRecord);
        return {
          matched: true,
          siteKey: bestRecord.siteKey,
          siteConfig: applyThemeIfPresent(bestRecord, effectiveTheme),
          domainTheme: effectiveTheme || null
        };
      }
    }

    const defaultConfig = {
      siteKey: identity.originKey,
      hostname: identity.hostname,
      matchScope: "origin",
      enabled: true,
      revision: 0,
      updatedAt: null,
      components: {}
    };

    if (matchedTheme) {
      return {
        matched: true,
        siteKey: identity.originKey,
        siteConfig: applyThemeIfPresent(defaultConfig, matchedTheme),
        domainTheme: matchedTheme
      };
    }

    return {
      matched: false,
      siteKey: identity.originKey,
      siteConfig: applyThemeIfPresent(defaultConfig, null),
      domainTheme: null
    };
  }

  async function saveSiteConfigConflictSafeUnlocked(storageArea, rawSiteKey, incomingConfig, options = {}) {
      const safeIncoming = incomingConfig === null ? null : stripDangerousKeys(incomingConfig);
      const identity = deriveSiteIdentity(rawSiteKey);
      const siteKey = /^https?:\/\/|^file:\/\//i.test(rawSiteKey)
        ? identity.originKey
        : (safeIncoming?.siteKey || identity.originKey);
      const storageKey = makeStorageKeyForSite(siteKey);

      const stored = await storageArea.get([storageKey, SITE_INDEX_KEY]);
      const currentRecord = stored[storageKey] || null;
      const indexMap = copySafeMapToNullProto(stored[SITE_INDEX_KEY]);

      // Handle explicit deletion / reset of site config
      if (safeIncoming === null) {
        await storageArea.remove([storageKey]);
        delete indexMap[siteKey];
        await storageArea.set({ [SITE_INDEX_KEY]: indexMap });
        return {
          ok: true,
          deleted: true,
          siteKey,
          revision: 0,
          siteConfig: {
            siteKey,
            hostname: identity.hostname,
            matchScope: "origin",
            enabled: true,
            revision: 0,
            components: {}
          }
        };
      }

      const currentRev = currentRecord ? (Number(currentRecord.revision) || 0) : 0;
      const expectedRev = options.expectedRevision !== undefined && options.expectedRevision !== null
        ? Number(options.expectedRevision)
        : null;

      let finalComponents = copySafeMapToNullProto(safeIncoming.components);
      let mergedNonOverlapping = false;

      if (currentRecord && expectedRev !== null && expectedRev !== currentRev && !options.forceOverwrite) {
        // Detect whether we can safely merge disjoint component additions or if there is a true conflict
        const baseComponents = options.baseComponents ? stripDangerousKeys(options.baseComponents) : null;
        const currComps = copySafeMapToNullProto(currentRecord.components);
        const incComps = copySafeMapToNullProto(safeIncoming.components);

        let hasOverlappingConflict = false;
        if (safeIncoming.enabled !== undefined && safeIncoming.enabled !== currentRecord.enabled) {
          hasOverlappingConflict = true;
        }

        const allCompKeys = new Set([...Object.keys(currComps), ...Object.keys(incComps)]);
        const merged = copySafeMapToNullProto(currComps);

        for (const k of allCompKeys) {
          if (DANGEROUS_KEYS.has(k)) continue;
          const inCurr = JSON.stringify(currComps[k] || null);
          const inInc = JSON.stringify(incComps[k] || null);
          const inBase = baseComponents ? JSON.stringify(baseComponents[k] || null) : null;

          if (inCurr === inInc) continue;

          if (baseComponents) {
            const changedInCurr = inCurr !== inBase;
            const changedInInc = inInc !== inBase;
            if (changedInCurr && changedInInc) {
              hasOverlappingConflict = true;
              break;
            } else if (changedInInc) {
              if (incComps[k]) merged[k] = incComps[k];
              else delete merged[k];
            }
          } else {
            // Without base snapshot, if both have the same component key with different values, flag conflict
            if (currComps[k] && incComps[k]) {
              hasOverlappingConflict = true;
              break;
            } else if (incComps[k]) {
              merged[k] = incComps[k];
            }
          }
        }

        if (hasOverlappingConflict) {
          return {
            ok: false,
            conflict: true,
            siteKey,
            expectedRevision: expectedRev,
            currentRevision: currentRev,
            currentConfig: currentRecord,
            error: `Configuration conflict detected for ${siteKey}: another tab saved revision ${currentRev} (your editor had revision ${expectedRev}).`
          };
        }

        finalComponents = merged;
        mergedNonOverlapping = true;
      }

      const nextRevision = currentRev + 1;
      const nextEnabled = safeIncoming.enabled !== undefined
        ? safeIncoming.enabled !== false
        : (currentRecord ? currentRecord.enabled !== false : true);
      const nextRecord = {
        siteKey,
        hostname: identity.hostname,
        matchScope: safeIncoming.matchScope || currentRecord?.matchScope || "origin",
        enabled: nextEnabled,
        themeId: safeIncoming.themeId !== undefined ? safeIncoming.themeId : (currentRecord?.themeId || null),
        revision: nextRevision,
        updatedAt: Date.now(),
        components: finalComponents
      };

      indexMap[siteKey] = {
        siteKey,
        hostname: identity.hostname,
        matchScope: nextRecord.matchScope,
        revision: nextRevision,
        updatedAt: nextRecord.updatedAt
      };

      await storageArea.set({
        [storageKey]: nextRecord,
        [SITE_INDEX_KEY]: indexMap
      });

      return {
        ok: true,
        conflict: false,
        mergedNonOverlapping,
        siteKey,
        revision: nextRevision,
        siteConfig: nextRecord
      };
  }

  async function saveSiteConfigConflictSafe(storageArea, rawSiteKey, incomingConfig, options = {}) {
    return withStorageLock(() => saveSiteConfigConflictSafeUnlocked(storageArea, rawSiteKey, incomingConfig, options));
  }

  function normalizeThemeDomainPattern(rawInput) {
    const trimmed = String(rawInput || "").trim().toLowerCase();
    if (!trimmed) {
      return { rawPattern: "", baseHost: "", isWildcard: false, registrableDomain: "" };
    }
    const isWildcard = /^(?:[a-z][a-z0-9+.-]*:\/\/)?\*\./i.test(trimmed);
    const strippedWildcard = trimmed
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)\*\./i, "$1")
      .replace(/^\*\./, "");
    const rawHost = normalizeHostname(strippedWildcard);
    const baseHost = stripWwwPrefix(rawHost);
    const registrableDomain = deriveRegistrableDomain(baseHost || rawHost);
    const rawPattern = baseHost ? (isWildcard ? `*.${baseHost}` : baseHost) : "";
    return {
      rawPattern,
      baseHost,
      isWildcard,
      registrableDomain
    };
  }

  function makeStorageKeyForTheme(themeId) {
    return `${THEME_KEY_PREFIX}${String(themeId || "").toLowerCase()}`;
  }

  async function listDomainThemes(storageArea) {
    if (!storageArea) return [];
    const indexRes = await storageArea.get([THEME_INDEX_KEY]);
    const indexMap = indexRes[THEME_INDEX_KEY] || {};
    const themeKeys = Object.keys(indexMap).map(makeStorageKeyForTheme);
    if (!themeKeys.length) return [];
    const themesRes = await storageArea.get(themeKeys);
    return Object.values(themesRes).filter((t) => t && typeof t === "object");
  }

  async function getDomainTheme(storageArea, themeId) {
    if (!storageArea || !themeId) return null;
    const key = makeStorageKeyForTheme(themeId);
    const res = await storageArea.get([key]);
    return res[key] || null;
  }

  async function saveDomainThemeUnlocked(storageArea, themeData) {
    if (!storageArea || !themeData || typeof themeData !== "object" || Array.isArray(themeData)) {
      throw new Error("Invalid domain theme payload.");
    }
    const safeTheme = stripDangerousKeys(themeData);
    if (safeTheme.id !== undefined && safeTheme.id !== null) {
      if (typeof safeTheme.id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(safeTheme.id)) {
        throw new Error("Invalid domain theme ID.");
      }
    }
    const id = String(safeTheme.id || `theme_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
    const parsedDomain = normalizeThemeDomainPattern(safeTheme.domainPattern || safeTheme.domain || safeTheme.displayName || "custom");
    const domain = parsedDomain.registrableDomain || deriveRegistrableDomain(safeTheme.domain || safeTheme.displayName || "custom");
    const domainPattern = parsedDomain.rawPattern || domain;
    const key = makeStorageKeyForTheme(id);
    const rawContrastMode = typeof safeTheme.defaultStyles?.textContrastMode === "string"
      ? safeTheme.defaultStyles.textContrastMode
      : "none";

    const record = {
      id,
      domain,
      domainPattern,
      displayName: String(safeTheme.displayName || domainPattern || domain || "Custom Theme").trim(),
      defaultStyles: {
        opacity: clampFinite(safeTheme.defaultStyles?.opacity, 85, 0, 100),
        brightness: clampFinite(safeTheme.defaultStyles?.brightness, 100, 0, 300),
        contrast: clampFinite(safeTheme.defaultStyles?.contrast, 100, 0, 300),
        saturation: clampFinite(safeTheme.defaultStyles?.saturation, 100, 0, 300),
        blur: clampFinite(safeTheme.defaultStyles?.blur, 0, 0, 100),
        backdropBlurPx: clampFinite(safeTheme.defaultStyles?.backdropBlurPx, 0, 0, 32),
        textContrastMode: SAFE_TEXT_CONTRAST_MODES.has(rawContrastMode) ? rawContrastMode : "none",
        tintOpacity: clampFinite(safeTheme.defaultStyles?.tintOpacity, 20, 0, 95),
        tintColor: typeof safeTheme.defaultStyles?.tintColor === "string" && safeTheme.defaultStyles.tintColor.trim()
          ? safeTheme.defaultStyles.tintColor.trim()
          : "#0f172a",
        fitMode: typeof safeTheme.defaultStyles?.fitMode === "string" && safeTheme.defaultStyles.fitMode.trim()
          ? safeTheme.defaultStyles.fitMode.trim()
          : "cover"
      },
      defaultMedia: {
        type: safeTheme.defaultMedia?.type || (Array.isArray(safeTheme.defaultMedia?.playlist) && safeTheme.defaultMedia.playlist.length > 0 ? "playlist" : "single"),
        mediaId: safeTheme.defaultMedia?.mediaId || null,
        playlist: Array.isArray(safeTheme.defaultMedia?.playlist)
          ? safeTheme.defaultMedia.playlist.filter((pid) => typeof pid === "string" && pid.length > 0)
          : [],
        rotationIntervalSec: clampFinite(safeTheme.defaultMedia?.rotationIntervalSec, 60, 1, 3600000),
        rotationWaitForVideoEnd: safeTheme.defaultMedia?.rotationWaitForVideoEnd !== false
      },
      audioDefaults: {
        videoMuted: safeTheme.audioDefaults?.videoMuted !== false,
        videoVolume: clampFinite(safeTheme.audioDefaults?.videoVolume, 35, 0, 100)
      },
      assignedSites: Array.isArray(safeTheme.assignedSites) ? [...new Set(safeTheme.assignedSites.map(String))] : [],
      autoInheritSubdomains: safeTheme.autoInheritSubdomains !== false,
      createdAt: clampFinite(safeTheme.createdAt, Date.now(), 0),
      updatedAt: Date.now()
    };

    const indexRes = await storageArea.get([THEME_INDEX_KEY]);
    const indexMap = copySafeMapToNullProto(indexRes[THEME_INDEX_KEY]);

    indexMap[id] = {
      id,
      domain,
      domainPattern,
      displayName: record.displayName,
      assignedSiteCount: record.assignedSites.length,
      updatedAt: record.updatedAt
    };

    await storageArea.set({
      [key]: record,
      [THEME_INDEX_KEY]: indexMap
    });

    return { ok: true, theme: record };
  }

  async function saveDomainTheme(storageArea, themeData) {
    if (!storageArea || !themeData || typeof themeData !== "object") {
      throw new Error("Invalid domain theme payload.");
    }
    return withStorageLock(() => saveDomainThemeUnlocked(storageArea, themeData));
  }

  async function deleteDomainTheme(storageArea, themeId, options = {}) {
    if (!storageArea || !themeId) return { ok: false, error: "Missing themeId" };
    return withStorageLock(async () => {
      const key = makeStorageKeyForTheme(themeId);
      const indexRes = await storageArea.get([THEME_INDEX_KEY]);
      const indexMap = copySafeMapToNullProto(indexRes[THEME_INDEX_KEY]);

      if (options.unassignSites !== false) {
        const siteIndexRes = await storageArea.get([SITE_INDEX_KEY]);
        const siteIndex = copySafeMapToNullProto(siteIndexRes[SITE_INDEX_KEY]);
        const siteKeys = Object.keys(siteIndex).map(makeStorageKeyForSite);
        if (siteKeys.length > 0) {
          const siteConfigs = await storageArea.get(siteKeys);
          const updates = {};
          let siteIndexChanged = false;
          for (const [sk, cfg] of Object.entries(siteConfigs)) {
            if (cfg && cfg.themeId === themeId) {
              if (options.deleteSiteConfigs) {
                await storageArea.remove([sk]);
                delete siteIndex[cfg.siteKey];
                siteIndexChanged = true;
              } else {
                cfg.themeId = null;
                cfg.revision = (Number(cfg.revision) || 0) + 1;
                cfg.updatedAt = Date.now();
                updates[sk] = cfg;
                if (cfg.siteKey) {
                  siteIndex[cfg.siteKey] = {
                    ...(siteIndex[cfg.siteKey] || {}),
                    siteKey: cfg.siteKey,
                    hostname: cfg.hostname,
                    matchScope: cfg.matchScope || "origin",
                    revision: cfg.revision,
                    updatedAt: cfg.updatedAt
                  };
                  siteIndexChanged = true;
                }
              }
            }
          }
          if (siteIndexChanged) {
            updates[SITE_INDEX_KEY] = siteIndex;
          }
          if (Object.keys(updates).length > 0) {
            await storageArea.set(updates);
          }
        }
      }

      await storageArea.remove([key]);
      delete indexMap[themeId];
      await storageArea.set({ [THEME_INDEX_KEY]: indexMap });

      return { ok: true, deleted: true, themeId };
    });
  }

  async function assignSiteToTheme(storageArea, siteKey, themeId) {
    if (!storageArea || !siteKey) return { ok: false, error: "Missing siteKey" };
    return withStorageLock(async () => {
      const storageKey = makeStorageKeyForSite(siteKey);
      const res = await storageArea.get([storageKey, SITE_INDEX_KEY, THEME_INDEX_KEY]);
      const siteConfig = res[storageKey] || null;

      if (!siteConfig) {
        return { ok: false, error: "Site configuration not found for " + siteKey };
      }

      const siteIndex = copySafeMapToNullProto(res[SITE_INDEX_KEY]);
      const themeIndex = copySafeMapToNullProto(res[THEME_INDEX_KEY]);

      const prevThemeId = siteConfig.themeId;
      siteConfig.themeId = themeId || null;
      siteConfig.revision = (Number(siteConfig.revision) || 0) + 1;
      siteConfig.updatedAt = Date.now();
      siteIndex[siteConfig.siteKey || siteKey] = {
        ...(siteIndex[siteConfig.siteKey || siteKey] || {}),
        siteKey: siteConfig.siteKey || siteKey,
        hostname: siteConfig.hostname || deriveSiteIdentity(siteKey).hostname,
        matchScope: siteConfig.matchScope || "origin",
        revision: siteConfig.revision,
        updatedAt: siteConfig.updatedAt
      };
      await storageArea.set({
        [storageKey]: siteConfig,
        [SITE_INDEX_KEY]: siteIndex
      });

      let themeIndexChanged = false;

      if (prevThemeId && prevThemeId !== themeId) {
        const prevKey = makeStorageKeyForTheme(prevThemeId);
        const prevRes = await storageArea.get([prevKey]);
        if (prevRes[prevKey]) {
          const prevTheme = prevRes[prevKey];
          prevTheme.assignedSites = (prevTheme.assignedSites || []).filter((s) => s !== siteKey);
          prevTheme.updatedAt = Date.now();
          themeIndex[prevTheme.id || prevThemeId] = {
            ...(themeIndex[prevTheme.id || prevThemeId] || {}),
            id: prevTheme.id || prevThemeId,
            domain: prevTheme.domain,
            domainPattern: prevTheme.domainPattern,
            displayName: prevTheme.displayName,
            assignedSiteCount: prevTheme.assignedSites.length,
            updatedAt: prevTheme.updatedAt
          };
          themeIndexChanged = true;
          await storageArea.set({ [prevKey]: prevTheme });
        }
      }

      if (themeId) {
        const themeKey = makeStorageKeyForTheme(themeId);
        const themeRes = await storageArea.get([themeKey]);
        if (themeRes[themeKey]) {
          const theme = themeRes[themeKey];
          if (!theme.assignedSites) theme.assignedSites = [];
          if (!theme.assignedSites.includes(siteKey)) {
            theme.assignedSites.push(siteKey);
            theme.updatedAt = Date.now();
            themeIndex[theme.id || themeId] = {
              ...(themeIndex[theme.id || themeId] || {}),
              id: theme.id || themeId,
              domain: theme.domain,
              domainPattern: theme.domainPattern,
              displayName: theme.displayName,
              assignedSiteCount: theme.assignedSites.length,
              updatedAt: theme.updatedAt
            };
            themeIndexChanged = true;
            await storageArea.set({ [themeKey]: theme });
          }
        }
      }

      if (themeIndexChanged) {
        await storageArea.set({ [THEME_INDEX_KEY]: themeIndex });
      }

      return { ok: true, siteConfig };
    });
  }

  /**
   * Score how specifically a Domain Theme matches a target site identity.
   * Priority order (highest specificity wins):
   * 1. Exact origin in `theme.assignedSites` (1000)
   * 2. Exact hostname in `theme.assignedSites` (900)
   * 3. Wildcard pattern in `theme.assignedSites` (800 + min(labelDepth, 9) * 10)
   * 4. Exact host / `www.`-normalized host match on `domainPattern` / `domain` (700 + min(labelDepth, 9) * 10)
   * 5. Subdomain inheritance match on `domainPattern` / `domain` (500 + min(labelDepth, 19) * 10),
   *    so `*.app.example.com` (depth 3 -> 530) beats `*.example.com` (depth 2 -> 520).
   */
  function scoreThemeMatchForIdentity(theme, identity) {
    if (!theme || typeof theme !== "object" || !identity) {
      return { matches: false, specificity: 0, matchType: "none" };
    }
    const pageOrigin = String(identity.originKey || "").toLowerCase();
    const pageHost = normalizeHostname(identity.hostname || "");
    const pageCanonical = stripWwwPrefix(pageHost);
    let best = { matches: false, specificity: 0, matchType: "none" };

    const consider = (specificity, matchType) => {
      if (specificity > best.specificity) {
        best = { matches: true, specificity, matchType };
      }
    };

    if (Array.isArray(theme.assignedSites)) {
      for (const rawEntry of theme.assignedSites) {
        const entry = String(rawEntry || "").trim().toLowerCase();
        if (!entry) continue;
        if (entry === pageOrigin) {
          consider(1000, "assigned-origin");
          continue;
        }
        const entryPattern = normalizeThemeDomainPattern(entry);
        if (!entryPattern.baseHost || isBarePublicSuffix(entryPattern.baseHost)) continue;
        if (entryPattern.isWildcard) {
          if (!isIpOrLocalhostHost(pageHost) && !isIpOrLocalhostHost(entryPattern.baseHost)) {
            if (pageHost === entryPattern.baseHost || pageCanonical === entryPattern.baseHost || pageHost.endsWith("." + entryPattern.baseHost)) {
              const depth = Math.min(entryPattern.baseHost.split(".").length, 9);
              consider(800 + depth * 10, "assigned-wildcard");
            }
          }
        } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(entry)) {
          // Only bare hostname entries (without an explicit scheme://origin) match across schemes/ports.
          // Explicit origin URLs like `http://localhost:3000` remain strictly origin-isolated.
          const entryHost = normalizeHostname(entry);
          if (entryHost && entryHost === pageHost) {
            consider(900, "assigned-hostname");
          }
        } else {
          // Explicit scheme://origin entry: allow normalized exact-origin match (e.g. trailing slash/dot)
          const entryOrigin = deriveSiteIdentity(entry).originKey;
          if (entryOrigin && entryOrigin === pageOrigin) {
            consider(1000, "assigned-origin");
          }
        }
      }
    }

    const pattern = normalizeThemeDomainPattern(theme.domainPattern || theme.domain || "");
    const allowDomainMatch = theme.autoInheritSubdomains === true || pattern.isWildcard;
    if (allowDomainMatch && pattern.baseHost && !isBarePublicSuffix(pattern.baseHost)) {
      if (isIpOrLocalhostHost(pattern.baseHost) || isIpOrLocalhostHost(pageHost)) {
        if (pageHost === pattern.baseHost) {
          consider(750, "exact-host");
        }
      } else {
        const rawDepth = pattern.baseHost.split(".").length;
        if (pageHost === pattern.baseHost || pageCanonical === pattern.baseHost) {
          consider(700 + Math.min(rawDepth, 9) * 10, "domain-exact");
        } else if (pageHost.endsWith("." + pattern.baseHost)) {
          consider(500 + Math.min(rawDepth, 19) * 10, "subdomain-inherit");
        }
      }
    }

    return best;
  }

  async function findThemeForTarget(storageArea, targetUrlOrKey) {
    if (!storageArea) return null;
    const themes = await listDomainThemes(storageArea);
    if (!themes.length) return null;

    const identity = deriveSiteIdentity(targetUrlOrKey);
    let bestTheme = null;
    let bestSpecificity = 0;
    let bestUpdatedAt = -1;

    for (const theme of themes) {
      const score = scoreThemeMatchForIdentity(theme, identity);
      if (!score.matches) continue;
      const updatedAt = Number(theme.updatedAt || 0);
      if (
        score.specificity > bestSpecificity ||
        (score.specificity === bestSpecificity && updatedAt > bestUpdatedAt)
      ) {
        bestTheme = theme;
        bestSpecificity = score.specificity;
        bestUpdatedAt = updatedAt;
      }
    }

    return bestTheme;
  }

  function resolveEffectiveConfig(siteConfig, domainTheme, globalSettings = {}) {
    const baseGlobalDefaults = {
      opacity: 85,
      brightness: 100,
      contrast: 100,
      saturation: 100,
      blur: 0,
      backdropBlurPx: 0,
      textContrastMode: "none",
      tintOpacity: 20,
      tintColor: "#0f172a",
      fitMode: "cover",
      videoMuted: true,
      videoVolume: 35,
      videoPaused: globalSettings?.pauseAllBackgroundVideos === true,
      rotationIntervalSec: 60,
      rotationWaitForVideoEnd: true
    };

    const themeStyles = domainTheme?.defaultStyles || {};
    const themeAudio = domainTheme?.audioDefaults || {};
    const themeMedia = domainTheme?.defaultMedia || {};

    const effectiveStyleDefaults = {
      ...baseGlobalDefaults,
      ...themeStyles,
      ...themeAudio,
      rotationIntervalSec: themeMedia.rotationIntervalSec || baseGlobalDefaults.rotationIntervalSec,
      rotationWaitForVideoEnd: themeMedia.rotationWaitForVideoEnd !== false
    };
    const defaultMediaId = themeMedia.mediaId || null;
    const defaultPlaylist = Array.isArray(themeMedia.playlist) ? [...themeMedia.playlist] : [];

    const cfg = siteConfig ? stripDangerousKeys(JSON.parse(JSON.stringify(siteConfig))) : { components: {} };
    const resolvedComponents = Object.create(null);

    for (const [compId, comp] of Object.entries(cfg.components || {})) {
      if (DANGEROUS_KEYS.has(compId) || !comp || typeof comp !== "object") continue;
      const resolved = {
        ...effectiveStyleDefaults,
        ...comp
      };

      const hasOwnActiveMedia = typeof comp.activeMediaId === "string" && comp.activeMediaId.length > 0;
      const hasOwnPlaylist = Array.isArray(comp.playlist) && comp.playlist.length > 0;

      if (!hasOwnActiveMedia && !hasOwnPlaylist && (!Array.isArray(comp.groups) || comp.groups.length === 0)) {
        if (defaultMediaId) resolved.activeMediaId = defaultMediaId;
        resolved.playlist = [...defaultPlaylist];
      } else {
        resolved.playlist = Array.isArray(comp.playlist) ? [...comp.playlist] : [];
      }

      if (Array.isArray(comp.groups)) {
        resolved.groups = comp.groups
          .filter((g) => g && typeof g === "object")
          .map((g, idx) => normalizeMediaGroup(g, resolved, idx));
      }

      resolvedComponents[compId] = resolved;
    }

    cfg.components = resolvedComponents;
    cfg.themeApplied = domainTheme ? domainTheme.id : null;
    return cfg;
  }

  async function getMediaUsageReferences(storageArea) {
    if (!storageArea) return Object.create(null);
    const res = await storageArea.get(null);
    const usage = Object.create(null);

    function track(mediaId, siteInfo, themeInfo) {
      if (!mediaId || typeof mediaId !== "string" || DANGEROUS_KEYS.has(mediaId)) return;
      if (!usage[mediaId]) {
        usage[mediaId] = { count: 0, usedInSites: [], usedInThemes: [] };
      }
      usage[mediaId].count++;
      if (siteInfo) usage[mediaId].usedInSites.push(siteInfo);
      if (themeInfo) usage[mediaId].usedInThemes.push(themeInfo);
    }

    for (const [k, v] of Object.entries(res)) {
      if (k.startsWith(SITE_KEY_PREFIX) && v && typeof v === "object") {
        const siteKey = v.siteKey || k.slice(SITE_KEY_PREFIX.length);
        for (const [compId, comp] of Object.entries(v.components || {})) {
          if (!comp) continue;
          const label = comp.friendlyName || comp.locator?.label || compId;
          if (comp.activeMediaId) {
            track(comp.activeMediaId, { siteKey, compId, compLabel: label }, null);
          }
          if (Array.isArray(comp.playlist)) {
            for (const pid of comp.playlist) {
              if (pid !== comp.activeMediaId) {
                track(pid, { siteKey, compId, compLabel: label }, null);
              }
            }
          }
          if (Array.isArray(comp.groups)) {
            for (const grp of comp.groups) {
              if (!grp || typeof grp !== "object") continue;
              if (grp.activeMediaId) {
                track(grp.activeMediaId, { siteKey, compId, compLabel: label }, null);
              }
              if (Array.isArray(grp.playlist)) {
                for (const pid of grp.playlist) {
                  if (pid !== grp.activeMediaId) {
                    track(pid, { siteKey, compId, compLabel: label }, null);
                  }
                }
              }
            }
          }
        }
      } else if (k.startsWith(THEME_KEY_PREFIX) && v && typeof v === "object") {
        const themeId = v.id || k.slice(THEME_KEY_PREFIX.length);
        const displayName = v.displayName || themeId;
        if (v.defaultMedia?.mediaId) {
          track(v.defaultMedia.mediaId, null, { themeId, displayName });
        }
        if (Array.isArray(v.defaultMedia?.playlist)) {
          for (const pid of v.defaultMedia.playlist) {
            if (pid !== v.defaultMedia.mediaId) {
              track(pid, null, { themeId, displayName });
            }
          }
        }
      }
    }

    return usage;
  }

  async function pruneDeletedMediaReferences(storageArea, mediaId) {
    if (!storageArea || !mediaId) return { ok: false, updatedSites: 0, updatedThemes: 0 };
    return withStorageLock(async () => {
      const allStored = await storageArea.get(null);
      const siteIndex = copySafeMapToNullProto(allStored[SITE_INDEX_KEY]);
      const themeIndex = copySafeMapToNullProto(allStored[THEME_INDEX_KEY]);
      const updates = {};
      let updatedSites = 0;
      let updatedThemes = 0;

      for (const [k, v] of Object.entries(allStored)) {
        if (k.startsWith(SITE_KEY_PREFIX) && v && typeof v === "object") {
          let siteModified = false;
          const nextSite = JSON.parse(JSON.stringify(v));
          for (const [compId, comp] of Object.entries(nextSite.components || {})) {
            if (!comp || typeof comp !== "object") continue;
            let compChanged = false;
            if (Array.isArray(comp.playlist) && comp.playlist.includes(mediaId)) {
              comp.playlist = comp.playlist.filter((id) => id !== mediaId);
              compChanged = true;
            }
            if (comp.activeMediaId === mediaId) {
              comp.activeMediaId = (Array.isArray(comp.playlist) && comp.playlist.length > 0) ? comp.playlist[0] : null;
              compChanged = true;
            }
            if (Array.isArray(comp.groups)) {
              for (const grp of comp.groups) {
                if (!grp || typeof grp !== "object") continue;
                if (Array.isArray(grp.playlist) && grp.playlist.includes(mediaId)) {
                  grp.playlist = grp.playlist.filter((id) => id !== mediaId);
                  compChanged = true;
                }
                if (grp.activeMediaId === mediaId) {
                  grp.activeMediaId = (Array.isArray(grp.playlist) && grp.playlist.length > 0) ? grp.playlist[0] : null;
                  compChanged = true;
                }
              }
            }
            if (compChanged) {
              nextSite.components[compId] = comp;
              siteModified = true;
            }
          }
          if (siteModified) {
            nextSite.revision = (Number(nextSite.revision) || 0) + 1;
            nextSite.updatedAt = Date.now();
            updates[k] = nextSite;
            const sk = nextSite.siteKey || k.slice(SITE_KEY_PREFIX.length);
            if (sk && !DANGEROUS_KEYS.has(sk)) {
              siteIndex[sk] = {
                ...(siteIndex[sk] || {}),
                siteKey: sk,
                hostname: nextSite.hostname,
                matchScope: nextSite.matchScope || "origin",
                revision: nextSite.revision,
                updatedAt: nextSite.updatedAt
              };
            }
            updatedSites++;
          }
        } else if (k.startsWith(THEME_KEY_PREFIX) && v && typeof v === "object") {
          let themeModified = false;
          const nextTheme = JSON.parse(JSON.stringify(v));
          if (nextTheme.defaultMedia && typeof nextTheme.defaultMedia === "object") {
            if (Array.isArray(nextTheme.defaultMedia.playlist) && nextTheme.defaultMedia.playlist.includes(mediaId)) {
              nextTheme.defaultMedia.playlist = nextTheme.defaultMedia.playlist.filter((id) => id !== mediaId);
              themeModified = true;
            }
            if (nextTheme.defaultMedia.mediaId === mediaId) {
              nextTheme.defaultMedia.mediaId = (Array.isArray(nextTheme.defaultMedia.playlist) && nextTheme.defaultMedia.playlist.length > 0)
                ? nextTheme.defaultMedia.playlist[0]
                : null;
              themeModified = true;
            }
          }
          if (themeModified) {
            nextTheme.updatedAt = Date.now();
            updates[k] = nextTheme;
            const tid = nextTheme.id || k.slice(THEME_KEY_PREFIX.length);
            if (tid && !DANGEROUS_KEYS.has(tid)) {
              themeIndex[tid] = {
                ...(themeIndex[tid] || {}),
                id: tid,
                domain: nextTheme.domain,
                domainPattern: nextTheme.domainPattern,
                displayName: nextTheme.displayName,
                assignedSiteCount: Array.isArray(nextTheme.assignedSites) ? nextTheme.assignedSites.length : 0,
                updatedAt: nextTheme.updatedAt
              };
            }
            updatedThemes++;
          }
        }
      }

      if (updatedSites > 0) {
        updates[SITE_INDEX_KEY] = siteIndex;
      }
      if (updatedThemes > 0) {
        updates[THEME_INDEX_KEY] = themeIndex;
      }

      if (Object.keys(updates).length > 0) {
        await storageArea.set(updates);
      }

      return { ok: true, updatedSites, updatedThemes };
    });
  }

  function isSafeHttpOrFileSiteKey(rawKey) {
    if (!rawKey || typeof rawKey !== "string") return false;
    const trimmed = rawKey.trim();
    if (!trimmed) return false;
    if (DANGEROUS_KEYS.has(trimmed.toLowerCase())) return false;
    if (/^(javascript|data|vbscript|blob|chrome|chrome-extension|moz-extension|about):/i.test(trimmed)) {
      return false;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "file:") {
        return Boolean(parsed.pathname);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false;
      }
      const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
      if (!host || DANGEROUS_KEYS.has(host) || /^\.+$|^-+$/.test(host)) {
        return false;
      }
      return true;
    } catch (_) {
      // Allow bare bracketed IPv6 literals (e.g. `[::1]`, `[::1]:8080`)
      if (/^\[[0-9a-f:]+\](?::\d{1,5})?$/i.test(trimmed)) {
        try {
          const ipv6Url = new URL(`http://${trimmed}`);
          return ipv6Url.hostname.startsWith("[");
        } catch (_) {
          return false;
        }
      }
      // Allow bare hostnames / IPv4 with optional :port, rejecting degenerate labels like "..." or "-"
      const bareMatch = trimmed.match(/^([a-z0-9.-]+)(?::(\d{1,5}))?$/i);
      if (!bareMatch) return false;
      const hostPart = bareMatch[1].toLowerCase();
      if (DANGEROUS_KEYS.has(hostPart)) return false;
      if (bareMatch[2] !== undefined) {
        const portNum = Number(bareMatch[2]);
        if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
      }
      const labels = hostPart.split(".");
      if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
        return false;
      }
      return true;
    }
  }

  async function encodeBlobToBase64Chunked(blob) {
    const CHUNK_MULT = 3 * 32768; // 98,304 bytes (divisible by 3 for clean Base64 concatenation)
    const totalSize = blob.size || 0;
    const parts = [];
    for (let offset = 0; offset < totalSize; offset += CHUNK_MULT) {
      const slice = blob.slice(offset, Math.min(totalSize, offset + CHUNK_MULT));
      const buf = await slice.arrayBuffer();
      parts.push(uint8SliceToBase64(new Uint8Array(buf)));
    }
    return parts.join("");
  }

  async function exportBackupData(storageArea, options = {}) {
    if (!storageArea) throw new Error("Storage area unavailable.");
    const includeBlobs = options.includeBlobs === true;
    const maxExportBytes = Number(options.maxTotalBlobBytes) || 150 * 1024 * 1024;
    const allStored = await storageArea.get(null);

    const siteConfigs = [];
    const domainThemes = [];
    const siteAccess = [];
    let globalSettings = {};

    for (const [k, v] of Object.entries(allStored)) {
      if (k.startsWith(SITE_KEY_PREFIX)) siteConfigs.push(v);
      else if (k.startsWith(THEME_KEY_PREFIX)) domainThemes.push(v);
      else if (k.startsWith("siteAccess::")) siteAccess.push(v);
      else if (k === "globalSettings") globalSettings = v;
    }

    let metadataList = [];
    if (typeof indexedDB !== "undefined") {
      try { metadataList = await listMediaMetadata(); } catch (_) {}
    }
    const mediaBlobs = [];
    let accumulatedBlobBytes = 0;

    if (includeBlobs && typeof indexedDB !== "undefined") {
      for (const meta of metadataList) {
        if (!meta?.id || meta.mediaType === "preset") continue;
        const rec = await getMediaRecordWithBlob(meta.id);
        if (rec && rec.blob) {
          accumulatedBlobBytes += Number(rec.blob.size || 0);
          if (accumulatedBlobBytes > maxExportBytes) {
            throw new Error(`Full media backup exceeds safe memory limit (${formatBytes(maxExportBytes)}). Export settings-only or remove large videos first.`);
          }
          const base64Data = await encodeBlobToBase64Chunked(rec.blob);
          mediaBlobs.push({
            id: rec.id,
            name: rec.name,
            mimeType: rec.mimeType,
            mediaType: rec.mediaType,
            size: rec.size,
            width: rec.width,
            height: rec.height,
            duration: rec.duration ?? null,
            videoTrackDuration: rec.videoTrackDuration ?? null,
            audioTrackDuration: rec.audioTrackDuration ?? null,
            isAnimated: Boolean(rec.isAnimated),
            base64Data
          });
        }
      }
    }

    return {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      appVersion: "2.2.0",
      type: includeBlobs ? "chameleon-backup-full" : "chameleon-backup-settings",
      exportedAt: Date.now(),
      globalSettings,
      domainThemes,
      domainThemeIndex: allStored[THEME_INDEX_KEY] || {},
      siteConfigs,
      siteIndex: allStored[SITE_INDEX_KEY] || {},
      siteAccess,
      mediaMetadata: metadataList,
      mediaBlobs
    };
  }

  function sanitizeImportedGlobalSettings(raw) {
    if (!isPlainObjectOrNullProto(raw)) return null;
    const clean = {};
    const boolKeys = [
      "extensionEnabled",
      "ecoMode",
      "autoConvertWebP",
      "preserveOriginalOnConvert",
      "respectReducedMotion",
      "pauseAllBackgroundVideos"
    ];
    for (const key of boolKeys) {
      if (Object.prototype.hasOwnProperty.call(raw, key) && typeof raw[key] === "boolean") {
        clean[key] = raw[key];
      }
    }
    const clampSetting = (key, min, max, integer) => {
      if (!Object.prototype.hasOwnProperty.call(raw, key)) return;
      const val = raw[key];
      if (typeof val !== "number" || !Number.isFinite(val)) return;
      const clamped = Math.min(max, Math.max(min, val));
      clean[key] = integer ? Math.round(clamped) : clamped;
    };
    clampSetting("webpQuality", 0.1, 1, false);
    clampSetting("maxImageDimension", 256, 16384, true);
    clampSetting("maxConcurrentVideos", 0, 16, true);
    clampSetting("maxMediaSizeBytes", 1024 * 1024, 2 * 1024 * 1024 * 1024, true);
    clampSetting("warnMediaSizeBytes", 0, 2 * 1024 * 1024 * 1024, true);
    return clean;
  }

  function validateBackupPayload(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { valid: false, error: "Backup file is empty or not valid JSON." };
    }
    const version = Number(payload.schemaVersion || payload.version || 0);
    if (version !== 1 && version !== 2) {
      return { valid: false, error: `Unsupported backup schema version: ${version}. Expected 1 or 2.` };
    }

    if (payload.globalSettings !== undefined && payload.globalSettings !== null && !isPlainObjectOrNullProto(payload.globalSettings)) {
      return { valid: false, error: "Rejected invalid globalSettings in backup: expected a plain object." };
    }
    if (payload.domainThemes !== undefined && payload.domainThemes !== null && !Array.isArray(payload.domainThemes)) {
      return { valid: false, error: "Rejected invalid domainThemes in backup: expected an array." };
    }

    const rawSiteConfigs = Array.isArray(payload.siteConfigs)
      ? payload.siteConfigs
      : (isPlainObjectOrNullProto(payload.siteConfigs) ? Object.values(payload.siteConfigs) : []);
    const rawDomainThemes = Array.isArray(payload.domainThemes) ? payload.domainThemes : [];
    const rawMediaBlobs = Array.isArray(payload.mediaBlobs) ? payload.mediaBlobs : [];
    const rawSiteAccess = Array.isArray(payload.siteAccess) ? payload.siteAccess : [];

    for (const site of rawSiteConfigs) {
      if (!isPlainObjectOrNullProto(site)) {
        return { valid: false, error: "Backup contains malformed site configuration entry." };
      }
      const keyCandidate = site.siteKey || site.origin || site.hostname || "";
      if (!isSafeHttpOrFileSiteKey(keyCandidate)) {
        return { valid: false, error: `Rejected unsafe or invalid site origin in backup: ${String(keyCandidate).slice(0, 64)}` };
      }
    }

    for (const theme of rawDomainThemes) {
      if (!isPlainObjectOrNullProto(theme)) {
        return { valid: false, error: "Backup contains malformed domain theme entry." };
      }
      if (typeof theme.id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(theme.id)) {
        return { valid: false, error: `Rejected invalid domain theme ID in backup: ${String(theme.id || "").slice(0, 64)}` };
      }
      if (hasDangerousKeys(theme)) {
        return { valid: false, error: "Rejected unsafe prototype key in backup domainTheme." };
      }
    }

    for (const acc of rawSiteAccess) {
      if (acc && typeof acc === "object" && acc.origin && !isSafeHttpOrFileSiteKey(acc.origin)) {
        return { valid: false, error: `Rejected unsafe siteAccess origin in backup: ${String(acc.origin).slice(0, 64)}` };
      }
    }

    const siteConfigs = stripDangerousKeys(rawSiteConfigs);
    const domainThemes = stripDangerousKeys(rawDomainThemes);
    const mediaBlobs = stripDangerousKeys(rawMediaBlobs);
    const globalSettings = payload.globalSettings ? stripDangerousKeys(payload.globalSettings) : null;

    return {
      valid: true,
      version,
      type: payload.type || (mediaBlobs.length > 0 ? "chameleon-backup-full" : "chameleon-backup-settings"),
      exportedAt: payload.exportedAt || null,
      siteConfigCount: siteConfigs.length,
      domainThemeCount: domainThemes.length,
      mediaBlobCount: mediaBlobs.length,
      summary: {
        siteConfigs,
        domainThemes,
        mediaBlobs,
        globalSettings
      }
    };
  }

  async function importBackupData(storageArea, backupPayload, options = {}) {
    const validation = validateBackupPayload(backupPayload);
    if (!validation.valid) throw new Error(validation.error);

    const mode = options.mode === "replace" ? "replace" : "merge";
    const maxBlobBytes = clampFinite(options.maxMediaSizeBytes, DEFAULT_MAX_MEDIA_BYTES, 1);

    return withStorageLock(async () => {
      const summary = validation.summary;

      if (mode === "replace") {
        const allKeys = Object.keys(await storageArea.get(null));
        const keysToRemove = allKeys.filter((k) =>
          k.startsWith(SITE_KEY_PREFIX) || k.startsWith(THEME_KEY_PREFIX) || k === SITE_INDEX_KEY || k === THEME_INDEX_KEY
        );
        if (keysToRemove.length > 0) {
          await storageArea.remove(keysToRemove);
        }
      }

      const sanitizedGlobalSettings = sanitizeImportedGlobalSettings(summary.globalSettings);
      if (sanitizedGlobalSettings) {
        await storageArea.set({ globalSettings: sanitizedGlobalSettings });
      }

      let themesImported = 0;
      for (const theme of summary.domainThemes) {
        if (theme && theme.id) {
          await saveDomainThemeUnlocked(storageArea, theme);
          themesImported++;
        }
      }

      let sitesImported = 0;
      for (const site of summary.siteConfigs) {
        if (site && site.siteKey && isSafeHttpOrFileSiteKey(site.siteKey)) {
          await saveSiteConfigConflictSafeUnlocked(storageArea, site.siteKey, site, { forceOverwrite: true });
          sitesImported++;
        }
      }

      let blobsImported = 0;
      if (summary.mediaBlobs && summary.mediaBlobs.length > 0 && typeof indexedDB !== "undefined") {
        const db = await openExtensionMediaDB();
        for (const mb of summary.mediaBlobs) {
          if (
            !mb ||
            typeof mb !== "object" ||
            typeof mb.id !== "string" ||
            !mb.id.trim() ||
            mb.id.trim().length > 160 ||
            mb.id.startsWith("preset_") ||
            DANGEROUS_KEYS.has(mb.id) ||
            typeof mb.base64Data !== "string" ||
            !mb.base64Data.length
          ) {
            continue;
          }
          const rawMime = typeof mb.mimeType === "string"
            ? mb.mimeType.split(";")[0].trim().toLowerCase()
            : "";
          const isImg = SUPPORTED_IMAGE_MIMES.has(rawMime);
          const isVid = SUPPORTED_VIDEO_MIMES.has(rawMime);
          if (!isImg && !isVid) continue;

          // Pre-decode bound check to avoid allocating huge buffers
          if (Math.floor((mb.base64Data.length * 3) / 4) > maxBlobBytes + 4) continue;

          try {
            const rawBytes = base64ToUint8Slice(mb.base64Data);
            if (rawBytes.length === 0 || rawBytes.length > maxBlobBytes) continue;
            let blob = new Blob([rawBytes], { type: rawMime });
            if (rawMime === "image/svg+xml") {
              blob = await sanitizeSvgBlob(blob);
              if (blob.size > maxBlobBytes) continue;
            }
            const duration = Number(mb.duration);
            const videoTrackDuration = Number(mb.videoTrackDuration);
            const audioTrackDuration = Number(mb.audioTrackDuration);
            const record = {
              id: mb.id.trim(),
              name: typeof mb.name === "string" && mb.name.trim() ? mb.name.trim() : "imported-media",
              mimeType: rawMime,
              mediaType: isVid ? "video" : "image",
              size: blob.size,
              width: clampFinite(mb.width, 0, 0),
              height: clampFinite(mb.height, 0, 0),
              duration: Number.isFinite(duration) && duration > 0 ? duration : null,
              videoTrackDuration: Number.isFinite(videoTrackDuration) && videoTrackDuration > 0 ? videoTrackDuration : null,
              audioTrackDuration: Number.isFinite(audioTrackDuration) && audioTrackDuration > 0 ? audioTrackDuration : null,
              isAnimated: Boolean(mb.isAnimated),
              createdAt: Date.now(),
              blob
            };
            await putRecordWithQuotaGuard(db, record);
            blobsImported++;
          } catch (_) {}
        }
      }

      return {
        ok: true,
        mode,
        sitesImported,
        themesImported,
        blobsImported
      };
    });
  }

  async function clearAllChameleonData(storageArea) {
    if (!storageArea) throw new Error("Storage area unavailable.");
    return withStorageLock(async () => {
      const allKeys = Object.keys(await storageArea.get(null));
      const chameleonKeys = allKeys.filter((k) =>
        k.startsWith(SITE_KEY_PREFIX) ||
        k.startsWith(THEME_KEY_PREFIX) ||
        k.startsWith("siteAccess::") ||
        k.startsWith("pendingEnable::") ||
        k.startsWith("legacyPageMediaMigration::") ||
        k.startsWith("siteCfgConflict::") ||
        k === SITE_INDEX_KEY ||
        k === THEME_INDEX_KEY ||
        k === MIGRATION_STATE_KEY ||
        k === LEGACY_BACKUP_KEY ||
        k === "globalSettings" ||
        k === "siteConfigs"
      );
      if (chameleonKeys.length > 0) {
        await storageArea.remove(chameleonKeys);
      }

      if (typeof indexedDB !== "undefined") {
        try {
          const db = await openExtensionMediaDB();
          await new Promise((resolve, reject) => {
            let tx;
            try {
              tx = db.transaction(MEDIA_STORE, "readwrite");
            } catch (err) {
              dbInstancePromise = null;
              return reject(err);
            }
            tx.objectStore(MEDIA_STORE).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error("IndexedDB clear failed."));
            tx.onabort = () => reject(tx.error || new Error("IndexedDB clear aborted."));
          });
        } catch (_) {}
      }

      return { ok: true, clearedKeysCount: chameleonKeys.length };
    });
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function normalizeMediaFraming(config = {}) {
    const clamp = (value, fallback, min, max) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
    };
    return {
      zoom: clamp(config.mediaZoom, 100, 0, 300),
      x: clamp(config.mediaPositionX, 50, 0, 100),
      y: clamp(config.mediaPositionY, 50, 0, 100)
    };
  }

  function normalizeMediaGroup(group = {}, fallback = {}, index = 0) {
    const clamp = (value, fallbackVal, min, max) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallbackVal;
    };
    const rawId = typeof group.id === "string" && group.id && !DANGEROUS_KEYS.has(group.id)
      ? group.id
      : `grp_${index + 1}`;
    const playlist = Array.isArray(group.playlist)
      ? group.playlist.filter((id) => typeof id === "string" && id.length > 0 && !DANGEROUS_KEYS.has(id))
      : (typeof group.activeMediaId === "string" && group.activeMediaId ? [group.activeMediaId] : []);
    const activeMediaId = typeof group.activeMediaId === "string" && group.activeMediaId && !DANGEROUS_KEYS.has(group.activeMediaId)
      ? group.activeMediaId
      : (playlist[0] || null);
    const zoom = clamp(group.mediaZoom ?? fallback.mediaZoom, 100, 0, 300);
    const explicitRole = group.layerRole === "sticker" || group.layerRole === "background"
      ? group.layerRole
      : (fallback.layerRole === "sticker" || fallback.layerRole === "background" ? fallback.layerRole : null);
    const layerRole = (explicitRole === "sticker" || zoom < 100) ? "sticker" : "background";
    const defaultOpacity = layerRole === "sticker" ? 100 : 85;
    const stickyDefault = typeof fallback.stickyPosition === "boolean"
      ? fallback.stickyPosition
      : (layerRole === "background");
    return {
      id: rawId,
      name: typeof group.name === "string" && group.name.trim()
        ? group.name.trim()
        : (layerRole === "sticker" ? `Sticker ${index + 1}` : `Background`),
      layerRole,
      enabled: group.enabled !== false,
      playlist,
      activeMediaId,
      rotationIntervalSec: Number(group.rotationIntervalSec ?? fallback.rotationIntervalSec ?? 0) || 0,
      shuffle: Boolean(group.shuffle ?? fallback.shuffle),
      rotationWaitForVideoEnd: group.rotationWaitForVideoEnd !== undefined
        ? group.rotationWaitForVideoEnd !== false
        : fallback.rotationWaitForVideoEnd !== false,
      fitMode: typeof (group.fitMode || fallback.fitMode) === "string" ? (group.fitMode || fallback.fitMode) : "cover",
      mediaZoom: zoom,
      mediaPositionX: clamp(group.mediaPositionX ?? fallback.mediaPositionX, 50, 0, 100),
      mediaPositionY: clamp(group.mediaPositionY ?? fallback.mediaPositionY, 50, 0, 100),
      rotationDeg: clamp(group.rotationDeg ?? fallback.rotationDeg, 0, -180, 180),
      stickyPosition: typeof group.stickyPosition === "boolean" ? group.stickyPosition : stickyDefault,
      opacity: clamp(group.opacity ?? fallback.opacity, defaultOpacity, 0, 100),
      brightness: clamp(group.brightness ?? fallback.brightness, 100, 0, 300),
      contrast: clamp(group.contrast ?? fallback.contrast, 100, 0, 300),
      saturation: clamp(group.saturation ?? fallback.saturation, 100, 0, 300),
      blur: clamp(group.blur ?? fallback.blur, 0, 0, 48),
      videoMuted: typeof group.videoMuted === "boolean"
        ? group.videoMuted
        : (typeof fallback.videoMuted === "boolean" ? fallback.videoMuted : true),
      videoVolume: clamp(group.videoVolume ?? fallback.videoVolume, 35, 0, 100),
      videoPaused: Boolean(group.videoPaused ?? fallback.videoPaused),
      videoAudioRequestedAt: Number(group.videoAudioRequestedAt ?? fallback.videoAudioRequestedAt ?? 0) || 0,
      videoLoopStartSec: clamp(group.videoLoopStartSec ?? fallback.videoLoopStartSec, 0, 0, 3600),
      videoLoopEndSec: clamp(group.videoLoopEndSec ?? fallback.videoLoopEndSec, 0, 0, 3600)
    };
  }

  function getComponentGroups(component = {}) {
    if (!component || typeof component !== "object") return [];
    if (Array.isArray(component.groups) && component.groups.length > 0) {
      return component.groups
        .filter((g) => g && typeof g === "object")
        .map((g, idx) => normalizeMediaGroup(g, component, idx));
    }
    const hasMedia = (typeof component.activeMediaId === "string" && component.activeMediaId.length > 0) ||
      (Array.isArray(component.playlist) && component.playlist.length > 0);
    if (!hasMedia) return [];
    const legacySticky = typeof component.stickyPosition === "boolean"
      ? component.stickyPosition
      : (Number(component.mediaZoom ?? 100) >= 100);
    return [normalizeMediaGroup({
      id: "grp_primary",
      name: "Layer 1",
      ...component,
      stickyPosition: legacySticky
    }, component, 0)];
  }

  function classifyLayerRole(groupOrConfig = {}) {
    if (!groupOrConfig || typeof groupOrConfig !== "object") return "background";
    if (groupOrConfig.layerRole === "sticker") return "sticker";
    const zoom = Number(groupOrConfig.mediaZoom ?? 100);
    if (Number.isFinite(zoom) && zoom < 100) return "sticker";
    return "background";
  }

  function hasFullAreaBackground(componentOrGroups) {
    const groups = Array.isArray(componentOrGroups)
      ? componentOrGroups
      : getComponentGroups(componentOrGroups || {});
    return groups.some((g) => {
      if (!g || g.enabled === false) return false;
      const hasMedia = (typeof g.activeMediaId === "string" && g.activeMediaId.length > 0) ||
        (Array.isArray(g.playlist) && g.playlist.length > 0);
      return hasMedia && classifyLayerRole(g) === "background";
    });
  }

  function getPreviewMediaIds(component = {}) {
    const ids = [];
    if (Array.isArray(component.groups) && component.groups.length > 0) {
      for (const grp of component.groups) {
        if (!grp || typeof grp !== "object") continue;
        if (Array.isArray(grp.playlist) && grp.playlist.length > 0) {
          ids.push(...grp.playlist);
        } else if (grp.activeMediaId) {
          ids.push(grp.activeMediaId);
        }
      }
    } else {
      const playlist = Array.isArray(component.playlist) ? component.playlist : [];
      ids.push(...(playlist.length > 0 ? playlist : [component.activeMediaId]));
    }
    return [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
  }

  function projectPreviewRect(rect, viewportWidth, viewportHeight) {
    if (!rect || !Number.isFinite(viewportWidth) || !Number.isFinite(viewportHeight) ||
        viewportWidth <= 0 || viewportHeight <= 0) return null;
    const left = Math.max(0, Math.min(viewportWidth, Number(rect.left)));
    const top = Math.max(0, Math.min(viewportHeight, Number(rect.top)));
    const right = Math.max(0, Math.min(viewportWidth, Number(rect.left) + Number(rect.width)));
    const bottom = Math.max(0, Math.min(viewportHeight, Number(rect.top) + Number(rect.height)));
    if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) return null;
    const percent = (value, extent) => Math.round(value / extent * 1000) / 10;
    return {
      x: percent(left, viewportWidth),
      y: percent(top, viewportHeight),
      width: percent(right - left, viewportWidth),
      height: percent(bottom - top, viewportHeight)
    };
  }

  const StorageService = {
    EXT_DB_NAME,
    MEDIA_STORE,
    SITE_KEY_PREFIX,
    SITE_INDEX_KEY,
    MIGRATION_STATE_KEY,
    LEGACY_BACKUP_KEY,
    THEME_KEY_PREFIX,
    THEME_INDEX_KEY,
    BACKUP_SCHEMA_VERSION,
    ALLOWED_SVG_TAGS,
    DEFAULT_CHUNK_SIZE_BYTES,
    DEFAULT_MAX_MEDIA_BYTES,
    DEFAULT_WARN_MEDIA_BYTES,
    DEFAULT_TRANSFER_TIMEOUT_MS,
    BUILTIN_PRESETS,
    SUPPORTED_IMAGE_MIMES,
    SUPPORTED_VIDEO_MIMES,
    stripDangerousKeys,
    openExtensionMediaDB,
    isAnimatedGif,
    sanitizeCssStyleText,
    sanitizeSvgBlob,
    convertRasterToWebP,
    extractMp4TrackDurations,
    inspectMediaMetadata,
    importMediaItem,
    listMediaMetadata,
    getMediaRecordWithBlob,
    deleteMediaRecord,
    getStorageUsageStats,
    updateFnv1a32,
    createBoundedBlobSenderSession,
    createBoundedBlobReceiverSession,
    deriveSiteIdentity,
    normalizeHostname,
    stripWwwPrefix,
    isIpOrLocalhostHost,
    deriveRegistrableDomain,
    parseDomainInfo,
    normalizeThemeDomainPattern,
    scoreThemeMatchForIdentity,
    makeStorageKeyForTheme,
    listDomainThemes,
    getDomainTheme,
    saveDomainTheme,
    deleteDomainTheme,
    assignSiteToTheme,
    findThemeForTarget,
    resolveEffectiveConfig,
    normalizeMediaFraming,
    normalizeMediaGroup,
    getComponentGroups,
    classifyLayerRole,
    hasFullAreaBackground,
    getPreviewMediaIds,
    projectPreviewRect,
    getMediaUsageReferences,
    pruneDeletedMediaReferences,
    isSafeHttpOrFileSiteKey,
    exportBackupData,
    validateBackupPayload,
    importBackupData,
    clearAllChameleonData,
    legacyPageMediaMigrationStorageKey,
    doesSiteRecordMatchIdentity,
    migrateLegacySiteConfigsOnce,
    getSiteConfigForTarget,
    saveSiteConfigConflictSafe,
    formatBytes
  };

  globalScope.ChameleonStorageService = StorageService;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = StorageService;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);

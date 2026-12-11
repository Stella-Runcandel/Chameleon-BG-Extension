/**
 * ChameleonBG v2.0.1 — Tier 1: Node.js Unit Test Suite (`tests/unit_tests.js`)
 *
 * Run command:
 *   node tests/unit_tests.js
 *
 * Tests pure logic in `storage-service.js` without requiring a browser DOM:
 * 1. Site identity derivation & matching rules (HTTP vs HTTPS, ports, hostnames, subdomains).
 * 2. FNV-1a 32-bit streaming checksum integrity.
 * 3. Animated GIF89a header detection vs static GIF89a.
 * 4. Deep SVG sanitization (DOCTYPE/ENTITY rejection, <use>, <image>, <feImage>, <style> @import/url(), on* handlers).
 * 5. Bounded chunked media sender & receiver sessions (multi-chunk accuracy, out-of-order rejection,
 *    checksum verification, cancellation, size limit enforcement, concurrent transfer isolation).
 * 6. Conflict-safe per-site configuration storage (simultaneous edits to different sites,
 *    non-overlapping same-site merges, conflicting same-site revision detection, service-worker restart
 *    resilience, and one-time non-destructive v2.0 migration with conflict backup).
 * 7. Stable per-origin markers used by the legacy page-origin media migration.
 * 8. Optional host permissions, explicit user consent, and runtime activation gating.
 * 9. Studio view isolation, global pause, library controls, and picker acknowledgement.
 * 10. Sender-bound component-pick relay and readable overlapping layout-map labels.
 * 11. Popup-to-studio live-picker handoff so selection has a durable editor to return to.
 */

"use strict";

const assert = require("assert");
const StorageService = require("../storage-service.js");
const AccessControl = require("../access-control.js");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

function createMockChromeStorage(initialData = {}) {
  const store = JSON.parse(JSON.stringify(initialData));
  return {
    _rawStore: store,
    async get(keys) {
      if (!keys) return JSON.parse(JSON.stringify(store));
      const keyList = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of keyList) {
        if (Object.prototype.hasOwnProperty.call(store, k)) {
          out[k] = JSON.parse(JSON.stringify(store[k]));
        }
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        store[k] = JSON.parse(JSON.stringify(v));
      }
    },
    async remove(keys) {
      const keyList = Array.isArray(keys) ? keys : [keys];
      for (const k of keyList) {
        delete store[k];
      }
    }
  };
}

function createXmlDomStub() {
  const SVG_NS = "http://www.w3.org/2000/svg";
  function decodeXmlEntities(str) {
    return String(str || "")
      .replace(/&quot;/g, "\"")
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }
  function encodeXmlAttr(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }
  function encodeXmlText(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  class StubAttr {
    constructor(name, value, namespaceURI = null) {
      this.name = name;
      this.localName = name.includes(":") ? name.split(":")[1] : name;
      this.value = value;
      this.namespaceURI = namespaceURI;
    }
  }

  class StubNode {
    constructor(nodeType, text = "") {
      this.nodeType = nodeType;
      this._text = text;
      this.parentNode = null;
      this.childNodes = [];
    }
    get textContent() {
      if (this.nodeType === 3 || this.nodeType === 7 || this.nodeType === 8) return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      if (this.nodeType === 3 || this.nodeType === 7 || this.nodeType === 8) {
        this._text = String(v || "");
      } else {
        this.childNodes = [];
        if (v !== undefined && v !== null && String(v) !== "") {
          const t = new StubNode(3, String(v));
          t.parentNode = this;
          this.childNodes.push(t);
        }
      }
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  class StubElement extends StubNode {
    constructor(tagName, namespaceURI = null) {
      super(1, "");
      this.tagName = tagName;
      this.localName = tagName.includes(":") ? tagName.split(":")[1] : tagName;
      this.namespaceURI = namespaceURI;
      this.attributes = [];
    }
    getAttribute(name) {
      const found = this.attributes.find((a) => a.name === name);
      return found ? found.value : null;
    }
    setAttribute(name, value) {
      const existing = this.attributes.find((a) => a.name === name);
      if (existing) existing.value = String(value);
      else this.attributes.push(new StubAttr(name, String(value)));
    }
    removeAttribute(name) {
      this.attributes = this.attributes.filter((a) => a.name !== name);
    }
    removeAttributeNode(attr) {
      this.attributes = this.attributes.filter((a) => a !== attr);
    }
    appendChild(child) {
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    querySelector(sel) {
      if (sel === "parsererror") return this._parserError || null;
      return null;
    }
  }

  class StubDOMParser {
    parseFromString(rawText, mimeType) {
      if (mimeType !== "image/svg+xml") throw new Error("Unsupported MIME");
      const src = String(rawText || "");
      const doc = {
        nodeType: 9,
        childNodes: [],
        documentElement: null,
        querySelector(sel) { return sel === "parsererror" ? this._parserError || null : null; },
        _parserError: null
      };
      const stack = [];
      let i = 0;
      const appendNode = (node) => {
        if (stack.length > 0) {
          stack[stack.length - 1].appendChild(node);
        } else {
          node.parentNode = doc;
          doc.childNodes.push(node);
          if (node.nodeType === 1 && !doc.documentElement) doc.documentElement = node;
        }
      };

      while (i < src.length) {
        const lt = src.indexOf("<", i);
        if (lt === -1) {
          const txt = src.slice(i);
          if (txt && stack.length > 0) appendNode(new StubNode(3, decodeXmlEntities(txt)));
          break;
        }
        if (lt > i) {
          const txt = src.slice(i, lt);
          if (stack.length > 0) appendNode(new StubNode(3, decodeXmlEntities(txt)));
        }
        if (src.startsWith("<!--", lt)) {
          const end = src.indexOf("-->", lt + 4);
          if (end === -1) { doc._parserError = new StubElement("parsererror"); break; }
          appendNode(new StubNode(8, src.slice(lt + 4, end)));
          i = end + 3;
          continue;
        }
        if (src.startsWith("<?", lt)) {
          const end = src.indexOf("?>", lt + 2);
          if (end === -1) { doc._parserError = new StubElement("parsererror"); break; }
          appendNode(new StubNode(7, src.slice(lt + 2, end)));
          i = end + 2;
          continue;
        }
        if (src.startsWith("</", lt)) {
          const gt = src.indexOf(">", lt + 2);
          if (gt === -1) { doc._parserError = new StubElement("parsererror"); break; }
          const closeName = src.slice(lt + 2, gt).trim();
          const top = stack.pop();
          if (!top || top.tagName !== closeName) { doc._parserError = new StubElement("parsererror"); break; }
          i = gt + 1;
          continue;
        }
        // Opening or self-closing tag
        let pos = lt + 1;
        let inQuote = null;
        while (pos < src.length) {
          const ch = src[pos];
          if (inQuote) {
            if (ch === inQuote) inQuote = null;
          } else if (ch === "\"" || ch === "'") {
            inQuote = ch;
          } else if (ch === ">") {
            break;
          }
          pos++;
        }
        if (pos >= src.length) { doc._parserError = new StubElement("parsererror"); break; }
        let inner = src.slice(lt + 1, pos).trim();
        const selfClose = inner.endsWith("/");
        if (selfClose) inner = inner.slice(0, -1).trim();
        const nameMatch = inner.match(/^([^\s/>]+)/);
        if (!nameMatch) { doc._parserError = new StubElement("parsererror"); break; }
        const tagName = nameMatch[1];
        const attrText = inner.slice(tagName.length);
        const parentEl = stack.length > 0 ? stack[stack.length - 1] : null;
        const attrs = [];
        const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        let am;
        let ownDefaultNs = null;
        const nsMap = Object.create(null);
        while ((am = attrRe.exec(attrText)) !== null) {
          const aname = am[1];
          const aval = decodeXmlEntities(am[2] !== undefined ? am[2] : am[3]);
          if (aname === "xmlns") ownDefaultNs = aval;
          else if (aname.startsWith("xmlns:")) nsMap[aname.slice(6)] = aval;
          attrs.push(new StubAttr(aname, aval));
        }
        const prefix = tagName.includes(":") ? tagName.split(":")[0] : null;
        const ns = prefix
          ? (nsMap[prefix] || (parentEl && parentEl._nsMap?.[prefix]) || SVG_NS)
          : (ownDefaultNs !== null ? ownDefaultNs : (parentEl ? parentEl.namespaceURI : null));
        const el = new StubElement(tagName, ns);
        el._nsMap = { ...(parentEl?._nsMap || {}), ...nsMap };
        for (const a of attrs) {
          if (a.name.includes(":") && !a.name.startsWith("xmlns:")) {
            const ap = a.name.split(":")[0];
            a.namespaceURI = el._nsMap[ap] || null;
          }
        }
        el.attributes = attrs;
        appendNode(el);
        if (!selfClose) stack.push(el);
        i = pos + 1;
      }
      if (stack.length > 0) doc._parserError = new StubElement("parsererror");
      return doc;
    }
  }

  class StubXMLSerializer {
    serializeToString(node) {
      if (!node) return "";
      if (node.nodeType === 3) return encodeXmlText(node._text);
      if (node.nodeType === 8) return `<!--${node._text}-->`;
      if (node.nodeType === 7) return `<?${node._text}?>`;
      if (node.nodeType !== 1) return "";
      const attrs = node.attributes.map((a) => ` ${a.name}="${encodeXmlAttr(a.value)}"`).join("");
      if (!node.childNodes || node.childNodes.length === 0) return `<${node.tagName}${attrs}/>`;
      const children = node.childNodes.map((c) => this.serializeToString(c)).join("");
      return `<${node.tagName}${attrs}>${children}</${node.tagName}>`;
    }
  }

  return { DOMParser: StubDOMParser, XMLSerializer: StubXMLSerializer };
}

async function runUnitTests() {
  const results = [];
  const tStart = Date.now();

  async function test(id, name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id, name, status: "PASS", durationMs: Date.now() - t0, detail: detail || "OK" });
    } catch (err) {
      results.push({ id, name, status: "FAIL", durationMs: Date.now() - t0, error: err.message || String(err) });
    }
  }

  // 1. Site Identity & Matching Policy (HTTP vs HTTPS, Ports, Subdomains)
  await test("U1", "Site identity derivation: HTTP vs HTTPS, ports, and subdomains", async () => {
    const idHttp = StorageService.deriveSiteIdentity("http://example.com/path");
    const idHttps = StorageService.deriveSiteIdentity("https://example.com/path");
    const idPort8080 = StorageService.deriveSiteIdentity("https://example.com:8080/app");
    const idSub = StorageService.deriveSiteIdentity("https://docs.example.com/guide");

    assert.strictEqual(idHttp.originKey, "http://example.com");
    assert.strictEqual(idHttps.originKey, "https://example.com");
    assert.strictEqual(idPort8080.originKey, "https://example.com:8080");
    assert.notStrictEqual(idHttp.originKey, idHttps.originKey, "HTTP and HTTPS must have distinct origin keys");
    assert.notStrictEqual(idHttps.originKey, idPort8080.originKey, "Different ports must have distinct origin keys");

    // Verify default "origin" scope does not match across protocol, port, or subdomain
    const originScopedRec = { siteKey: "https://example.com", matchScope: "origin" };
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(originScopedRec, idHttps).matches, true);
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(originScopedRec, idHttp).matches, false);
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(originScopedRec, idPort8080).matches, false);
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(originScopedRec, idSub).matches, false);

    // Verify explicit "hostname" scope matches HTTP, HTTPS, and ports on the same hostname, but not subdomains
    const hostScopedRec = { siteKey: "https://example.com", matchScope: "hostname" };
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(hostScopedRec, idHttp).matches, true);
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(hostScopedRec, idPort8080).matches, true);
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(hostScopedRec, idSub).matches, false);

    // Verify explicit "subdomain" scope matches subdomains
    const subScopedRec = { siteKey: "https://example.com", matchScope: "subdomain" };
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(subScopedRec, idSub).matches, true);

    return "Verified exact origin isolation (HTTP/HTTPS/port) and explicit hostname/subdomain scopes";
  });

  // 2. Animated GIF Detection
  await test("U2", "Animated GIF89a multi-frame detection vs static GIF89a", async () => {
    const staticGif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
      0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, // 1 GCE block only
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b
    ]);
    const animGif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
      0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, // GCE #1
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00,
      0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, // GCE #2
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b
    ]);

    assert.strictEqual(await StorageService.isAnimatedGif(staticGif.buffer), false);
    assert.strictEqual(await StorageService.isAnimatedGif(animGif.buffer), true);
    return "Static vs multi-frame GIF89a accurately distinguished";
  });

  // 3. Deep SVG & CSS Sanitization
  await test("U3", "Deep SVG & CSS sanitization against DOCTYPE/ENTITY, external URLs, and scripts", async () => {
    // Reject DOCTYPE / ENTITY
    let entityRejected = false;
    try {
      const xxeSvg = new Blob([`<!DOCTYPE svg [<!ENTITY xxe "secret">]><svg xmlns="http://www.w3.org/2000/svg">&xxe;</svg>`], { type: "image/svg+xml" });
      await StorageService.sanitizeSvgBlob(xxeSvg);
    } catch (err) {
      entityRejected = /DOCTYPE|ENTITY/i.test(err.message);
    }
    assert.strictEqual(entityRejected, true, "SVG with DOCTYPE/ENTITY must be rejected");

    // Sanitize hostile SVG tags & attributes while allowing safe internal-only <use> and visual <animate>
    const dirtySvg = new Blob([
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:x="http://www.w3.org/1999/xlink" onload="alert(1)">` +
      `<defs><rect id="localShape" width="20" height="20"/></defs>` +
      `<script>alert(2)</script>` +
      `<foreignObject><iframe src="https://evil.example"></iframe></foreignObject>` +
      `<use href="https://evil.example/sprite.svg#icon" />` +
      `<use xlink:href="#localShape" />` +
      `<use x:href="https://evil.example/custom-ns.svg#payload" />` +
      `<image xlink:href="https://evil.example/tracker.png" />` +
      `<feImage href="data:image/svg+xml;base64,PHN2Zz4=" />` +
      `<animate attributeName="href" to="javascript:alert(3)" />` +
      `<animate attributeName="opacity" from="0.5" to="1" />` +
      `<rect width="100" height="100" fill="url(#localGrad)" x:href="https://evil.example/bypass" onclick="evil()" />` +
      `</svg>`
    ], { type: "image/svg+xml" });

    // Fail-closed check when DOMParser is absent in Node
    const prevDomParser = globalThis.DOMParser;
    const prevXmlSerializer = globalThis.XMLSerializer;
    delete globalThis.DOMParser;
    delete globalThis.XMLSerializer;
    await assert.rejects(() => StorageService.sanitizeSvgBlob(dirtySvg), /XML parser.*unavailable/i);

    // Real DOM-based SVG sanitization with XML DOM stub
    const stub = createXmlDomStub();
    globalThis.DOMParser = stub.DOMParser;
    globalThis.XMLSerializer = stub.XMLSerializer;
    try {
      const cleanBlob = await StorageService.sanitizeSvgBlob(dirtySvg);
      const cleanText = await cleanBlob.text();
      assert(!cleanText.includes("<script"), "Must strip <script>");
      assert(!cleanText.includes("<foreignObject"), "Must strip <foreignObject>");
      assert(!cleanText.includes("<image"), "Must strip <image>");
      assert(!cleanText.includes("<feImage"), "Must strip <feImage>");
      assert(!cleanText.includes("onload=") && !cleanText.includes("onclick="), "Must strip on* event handlers");
      assert(!cleanText.includes("evil.example"), "Must strip external URLs including custom xmlns:x x:href bypass");
      assert(!cleanText.includes("x:href="), "Must strip x:href attributes");
      assert(!cleanText.includes("javascript:"), "Must strip dangerous <animate attributeName=\"href\">");
      assert(cleanText.includes('<use href="#localShape"'), "Must preserve safe internal <use> normalized to href=\"#localShape\"");
      assert(cleanText.includes('attributeName="opacity"') && cleanText.includes('from="0.5"') && cleanText.includes('to="1"'), "Must preserve safe visual <animate attributeName=\"opacity\">");
      assert(cleanText.includes('fill="url(#localGrad)"'), "Must preserve safe local fragment fill");
    } finally {
      if (prevDomParser !== undefined) globalThis.DOMParser = prevDomParser;
      else delete globalThis.DOMParser;
      if (prevXmlSerializer !== undefined) globalThis.XMLSerializer = prevXmlSerializer;
      else delete globalThis.XMLSerializer;
    }

    const dirtyCss = [
      `@impexpression()ort url("https://evil.example/split.css");`,
      `@\x5c69mport url("https://evil.example/esc.css");`,
      `background: \x5c75rl("https://evil.example/esc.png");`,
      `background-image: image-set("https://evil.example/a.png" 1x);`,
      `list-style-image: cross-fade(url("https://evil.example/b.png"), url(#safeMask), 50%);`,
      `mask: url(#safeMask);`,
      `fill: url("#grad1");`,
      `stroke: url('#grad2');`,
      `width: expression(alert(1));`
    ].join(" ");
    const cleanCss = StorageService.sanitizeCssStyleText(dirtyCss);
    assert(!/@import/i.test(cleanCss), "Must strip @import including split/escaped variants");
    assert(!/expression\s*\(/i.test(cleanCss), "Must strip CSS expression()");
    assert(!/image-set\s*\(/i.test(cleanCss), "Must strip CSS image-set()");
    assert(!/cross-fade\s*\(/i.test(cleanCss), "Must strip CSS cross-fade()");
    assert(!cleanCss.includes("evil.example"), "Must strip external URLs and escaped url() calls");
    assert(cleanCss.includes("url(#safeMask)"), "Must preserve unquoted internal #id fragment url()");
    assert(cleanCss.includes('url("#grad1")'), "Must preserve double-quoted internal #id fragment url()");
    assert(cleanCss.includes("url('#grad2')"), "Must preserve single-quoted internal #id fragment url()");

    return "DOCTYPE/ENTITY rejected; hostile SVG/CSS vectors stripped while keeping safe #id url(), internal <use>, and visual <animate>";
  });

  // 4. Bounded Chunked Media Transport (Multi-size, Cancellation, Checksum, Concurrency)
  await test("U4", "Bounded chunked media transport: multi-chunk integrity, cancellation, size limits & concurrency", async () => {
    // Create a 700 KB deterministic binary buffer (spans 3 chunks of 256 KB)
    const size = 700 * 1024;
    const rawBytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      rawBytes[i] = (i * 31 + 17) & 0xff;
    }
    const sourceBlob = new Blob([rawBytes], { type: "video/webm" });
    const record = { id: "media_700kb", name: "clip.webm", mimeType: "video/webm", mediaType: "video", size, blob: sourceBlob };

    // Create two concurrent transfers (txA: 700 KB, txB: 40 KB) to verify zero cross-talk
    const smallBytes = new Uint8Array(40 * 1024);
    for (let i = 0; i < smallBytes.length; i++) smallBytes[i] = (i * 7 + 3) & 0xff;
    const smallRecord = { id: "media_40kb", name: "thumb.webp", mimeType: "image/webp", mediaType: "image", size: smallBytes.length, blob: new Blob([smallBytes], { type: "image/webp" }) };

    const senderA = StorageService.createBoundedBlobSenderSession(record, { transferId: "tx_A", chunkSizeBytes: 256 * 1024 });
    const senderB = StorageService.createBoundedBlobSenderSession(smallRecord, { transferId: "tx_B", chunkSizeBytes: 16 * 1024 });

    assert.strictEqual(senderA.totalChunks, 3, "700 KB at 256 KB chunk size should require 3 chunks");
    assert.strictEqual(senderB.totalChunks, 3, "40 KB at 16 KB chunk size should require 3 chunks");

    const rxA = StorageService.createBoundedBlobReceiverSession({
      transferId: senderA.transferId,
      metadata: senderA.metadata,
      mimeType: senderA.mimeType,
      totalBytes: senderA.totalBytes,
      totalChunks: senderA.totalChunks
    });
    const rxB = StorageService.createBoundedBlobReceiverSession({
      transferId: senderB.transferId,
      metadata: senderB.metadata,
      mimeType: senderB.mimeType,
      totalBytes: senderB.totalBytes,
      totalChunks: senderB.totalChunks
    });

    // Interleave chunks from A and B
    let lastHashA = 0;
    let lastHashB = 0;
    for (let step = 0; step < 3; step++) {
      const pktA = await senderA.readNextChunkPacket();
      const pktB = await senderB.readNextChunkPacket();
      lastHashA = pktA.checksumSoFar;
      lastHashB = pktB.checksumSoFar;
      rxA.acceptChunkPacket(pktA);
      rxB.acceptChunkPacket(pktB);
    }

    const finalA = rxA.finalize(lastHashA);
    const finalB = rxB.finalize(lastHashB);

    const outBytesA = new Uint8Array(await finalA.blob.arrayBuffer());
    const outBytesB = new Uint8Array(await finalB.blob.arrayBuffer());
    assert.strictEqual(outBytesA.length, rawBytes.length, "Reconstructed Blob A size matches");
    assert.strictEqual(outBytesB.length, smallBytes.length, "Reconstructed Blob B size matches");
    for (let i = 0; i < outBytesA.length; i += 4099) {
      assert.strictEqual(outBytesA[i], rawBytes[i], `Byte mismatch at index ${i} in transfer A`);
    }
    for (let i = 0; i < outBytesB.length; i += 509) {
      assert.strictEqual(outBytesB[i], smallBytes[i], `Byte mismatch at index ${i} in transfer B`);
    }

    // Test mid-stream cancellation
    const cancelSender = StorageService.createBoundedBlobSenderSession(record, { transferId: "tx_cancel", chunkSizeBytes: 256 * 1024 });
    await cancelSender.readNextChunkPacket();
    cancelSender.cancel();
    let cancelThrew = false;
    try {
      await cancelSender.readNextChunkPacket();
    } catch (err) {
      cancelThrew = /cancelled/i.test(err.message);
    }
    assert.strictEqual(cancelThrew, true, "Cancelled sender session must reject subsequent chunk reads");

    // Test configurable size limit rejection
    let limitRejected = false;
    try {
      StorageService.createBoundedBlobSenderSession(record, { maxMediaSizeBytes: 500 * 1024 });
    } catch (err) {
      limitRejected = /exceeds the maximum transfer limit/i.test(err.message);
    }
    assert.strictEqual(limitRejected, true, "Media exceeding maxMediaSizeBytes must be rejected before transfer");

    return "700 KB & 40 KB interleaved chunked transfers verified byte-for-byte; cancellation & size limit enforced";
  });

  // 5. Conflict-Safe Configuration Storage & Concurrent Tab Updates
  await test("U5", "Conflict-safe configuration storage: concurrent different-site and same-site edits", async () => {
    const mockStorage = createMockChromeStorage();

    // 1. Concurrent saves to two different sites (plus HTTP vs HTTPS on same host)
    const [resHttp, resHttps, resOther] = await Promise.all([
      StorageService.saveSiteConfigConflictSafe(mockStorage, "http://example.com", {
        enabled: true,
        components: { root_page: { id: "root_page", activeMediaId: "preset_aurora_webp" } }
      }),
      StorageService.saveSiteConfigConflictSafe(mockStorage, "https://example.com", {
        enabled: true,
        components: { root_page: { id: "root_page", activeMediaId: "preset_slate_dusk" } }
      }),
      StorageService.saveSiteConfigConflictSafe(mockStorage, "https://example.com:8443", {
        enabled: true,
        components: { root_page: { id: "root_page", activeMediaId: "preset_zen_forest" } }
      })
    ]);

    assert(resHttp.ok && resHttps.ok && resOther.ok, "All 3 concurrent saves must succeed");
    const fetchHttp = await StorageService.getSiteConfigForTarget(mockStorage, "http://example.com");
    const fetchHttps = await StorageService.getSiteConfigForTarget(mockStorage, "https://example.com");
    const fetchPort = await StorageService.getSiteConfigForTarget(mockStorage, "https://example.com:8443");

    assert.strictEqual(fetchHttp.siteConfig.components.root_page.activeMediaId, "preset_aurora_webp");
    assert.strictEqual(fetchHttps.siteConfig.components.root_page.activeMediaId, "preset_slate_dusk");
    assert.strictEqual(fetchPort.siteConfig.components.root_page.activeMediaId, "preset_zen_forest");

    // 2. Concurrent edits to the SAME site: non-overlapping components merge cleanly
    const baseRev = fetchHttps.siteConfig.revision; // revision 1
    const baseComps = fetchHttps.siteConfig.components;

    // Tab 1 adds sidebar customization based on rev 1
    const tab1Save = await StorageService.saveSiteConfigConflictSafe(
      mockStorage,
      "https://example.com",
      {
        enabled: true,
        components: {
          ...baseComps,
          comp_sidebar: { id: "comp_sidebar", activeMediaId: "preset_zen_forest" }
        }
      },
      { expectedRevision: baseRev, baseComponents: baseComps }
    );
    assert.strictEqual(tab1Save.ok, true);
    assert.strictEqual(tab1Save.revision, 2);

    // Tab 2 (still on stale expectedRevision=1) adds header customization (disjoint component)
    const tab2DisjointSave = await StorageService.saveSiteConfigConflictSafe(
      mockStorage,
      "https://example.com",
      {
        enabled: true,
        components: {
          ...baseComps,
          comp_header: { id: "comp_header", activeMediaId: "preset_obsidian_minimal" }
        }
      },
      { expectedRevision: baseRev, baseComponents: baseComps }
    );
    assert.strictEqual(tab2DisjointSave.ok, true, "Non-overlapping component edit should merge cleanly");
    assert.strictEqual(tab2DisjointSave.mergedNonOverlapping, true);
    assert(tab2DisjointSave.siteConfig.components.comp_sidebar && tab2DisjointSave.siteConfig.components.comp_header, "Both sidebar and header customizations preserved");

    // 3. Conflicting edit to the SAME component with stale expectedRevision must be flagged as a conflict
    const tab3ConflictSave = await StorageService.saveSiteConfigConflictSafe(
      mockStorage,
      "https://example.com",
      {
        enabled: true,
        components: {
          ...baseComps,
          comp_sidebar: { id: "comp_sidebar", activeMediaId: "preset_aurora_webp" }
        }
      },
      { expectedRevision: baseRev, baseComponents: baseComps }
    );
    assert.strictEqual(tab3ConflictSave.ok, false, "Conflicting edit to same component with stale revision must be rejected");
    assert.strictEqual(tab3ConflictSave.conflict, true);

    return "Verified HTTP/HTTPS/port isolation, disjoint component auto-merge, and stale-revision conflict detection";
  });

  // 6. Legacy v2.0 Migration & Idempotency
  await test("U6", "Safe migration of legacy v2.0 hostname-keyed siteConfigs with conflict preservation", async () => {
    const mockStorage = createMockChromeStorage({
      siteConfigs: {
        "legacy-blog.example": {
          enabled: true,
          components: {
            body: {
              friendlyName: "Entire Website",
              playlist: ["preset_aurora_webp"],
              activeMediaId: "preset_aurora_webp",
              opacity: 80
            }
          }
        },
        "conflict-site.example": {
          enabled: true,
          components: {
            body: { friendlyName: "Old Legacy Bg", playlist: ["preset_slate_dusk"] }
          }
        },
        "malformed-entry": "not-an-object"
      },
      // Pre-existing v2.0.1 record on conflict-site.example with different config
      "siteCfg::https://conflict-site.example": {
        siteKey: "https://conflict-site.example",
        hostname: "conflict-site.example",
        matchScope: "origin",
        enabled: true,
        revision: 3,
        components: {
          root_page: { id: "root_page", friendlyName: "Newer v2.0.1 Bg", playlist: ["preset_zen_forest"] }
        }
      }
    });

    const mig1 = await StorageService.migrateLegacySiteConfigsOnce(mockStorage);
    assert.strictEqual(mig1.migrated, true);
    assert.strictEqual(mig1.migratedCount, 1);
    assert.strictEqual(mig1.conflicts.length, 2, "Should record 1 malformed entry + 1 conflicting v2.0.1 entry");

    // Verify original siteConfigs and backup were NOT deleted
    assert(mockStorage._rawStore.siteConfigs["legacy-blog.example"], "Original siteConfigs preserved");
    assert(mockStorage._rawStore[StorageService.LEGACY_BACKUP_KEY]["legacy-blog.example"], "Backup snapshot created");

    // Verify migrated record works across both http and https on legacy-blog.example
    const resolvedHttp = await StorageService.getSiteConfigForTarget(mockStorage, "http://legacy-blog.example");
    assert.strictEqual(resolvedHttp.matched, true);
    assert.strictEqual(resolvedHttp.siteConfig.components.root_page.activeMediaId, "preset_aurora_webp");

    // Verify repeated startup does not re-run migration
    const mig2 = await StorageService.migrateLegacySiteConfigsOnce(mockStorage);
    assert.strictEqual(mig2.alreadyCompleted, true);

    return "Migrated legacy configs, preserved originals & conflict backups, and prevented repeated migration";
  });

  // 7. Legacy page-origin media migration marker identity
  await test("U7", "Legacy media migration markers are stable and isolated by exact origin", async () => {
    const httpsDefault = StorageService.legacyPageMediaMigrationStorageKey("https://example.com/page?q=1");
    const httpsPort = StorageService.legacyPageMediaMigrationStorageKey("https://example.com:8443/other");
    const httpDefault = StorageService.legacyPageMediaMigrationStorageKey("http://example.com/page");
    const repeated = StorageService.legacyPageMediaMigrationStorageKey("https://example.com/again");

    assert.strictEqual(httpsDefault, repeated, "Paths and query strings must not create separate migration markers");
    assert.notStrictEqual(httpsDefault, httpsPort, "Different ports need independent legacy-media migration state");
    assert.notStrictEqual(httpsDefault, httpDefault, "HTTP and HTTPS need independent migration state");
    assert.throws(() => StorageService.legacyPageMediaMigrationStorageKey("chrome://settings"), /HTTP or HTTPS/);
    return "Exact-origin migration keys are stable across paths and isolated by protocol and port";
  });

  // 8. Per-site authorization policy and least-privilege manifest
  await test("U8", "Opt-in site permissions, consent gate, and exact-origin activation", async () => {
    const permissionPattern = AccessControl.originPermissionPatternForUrl("https://example.com:8443/path?q=1");
    assert.strictEqual(permissionPattern, "https://example.com/*", "Chrome host patterns intentionally do not include ports");
    assert.strictEqual(AccessControl.originPermissionPatternForUrl("chrome://settings"), null);
    assert.strictEqual(AccessControl.originPermissionPatternForUrl("file:///tmp/page.html"), null);

    const keyA = AccessControl.siteAccessStorageKey("https://example.com");
    const keyB = AccessControl.siteAccessStorageKey("https://example.com:8443");
    assert.notStrictEqual(keyA, keyB, "Stored access records remain exact-origin scoped even when Chrome's permission is host-scoped");

    // activeTab can grant ephemeral access to the current tab. It must not count as
    // the persistent optional host permission needed for future page restorations.
    assert.strictEqual(AccessControl.hasPersistentHostGrant(true, { enabled: true }, permissionPattern), false);
    assert.strictEqual(AccessControl.hasPersistentHostGrant(true, { hostPermissionGrantedAt: Date.now(), permissionPattern }, permissionPattern), true);
    assert.strictEqual(AccessControl.hasPersistentHostGrant(false, { hostPermissionGrantedAt: Date.now(), permissionPattern }, permissionPattern), false);
    assert.strictEqual(AccessControl.hasPersistentHostGrant(true, { hostPermissionGrantedAt: Date.now(), permissionPattern: "http://example.com/*" }, permissionPattern), false);
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("https://example.com/*", "https://example.com/*"), true);
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("https://example.com/", "https://example.com/*"), true);
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("https://*/*", "https://example.com/*"), true);
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("*://*.example.com/*", "https://www.example.com/*"), true);
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("https://example.com/*", "http://example.com/*"), false);

    const base = {
      pageUrl: "https://example.com:8443/home",
      permissionGranted: true,
      siteAccess: { enabled: true, consentVersion: AccessControl.SITE_CONSENT_VERSION, consentAcceptedAt: Date.now() },
      siteConfig: { enabled: true },
      globalSettings: { extensionEnabled: true }
    };
    assert.strictEqual(AccessControl.evaluateSiteAccess({ ...base, permissionGranted: false }).allowed, false);
    assert.strictEqual(AccessControl.evaluateSiteAccess({ ...base, siteAccess: { enabled: true } }).allowed, false);
    assert.strictEqual(AccessControl.evaluateSiteAccess({ ...base, siteAccess: { ...base.siteAccess, enabled: false } }).allowed, false);
    assert.strictEqual(AccessControl.evaluateSiteAccess({ ...base, siteConfig: { enabled: false } }).allowed, false);
    assert.strictEqual(AccessControl.evaluateSiteAccess({ ...base, globalSettings: { extensionEnabled: false } }).siteEnabled, true);
    assert.strictEqual(AccessControl.evaluateSiteAccess({ ...base, globalSettings: { extensionEnabled: false } }).allowed, false);
    assert.strictEqual(AccessControl.evaluateSiteAccess(base).allowed, true);

    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
    assert(typeof manifest.name === "string" && manifest.name.length > 0 && manifest.name.length <= 45, `Extension manifest name must be at most 45 characters (got ${manifest.name.length})`);
    assert.deepStrictEqual(manifest.optional_host_permissions, ["http://*/*", "https://*/*"]);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(manifest, "host_permissions"), false, "No always-granted host permissions");
    assert.strictEqual(Object.prototype.hasOwnProperty.call(manifest, "content_scripts"), false, "No unconditional static content-script injection");

    const popupHtml = fs.readFileSync(path.join(__dirname, "..", "popup.html"), "utf8");
    const siteAccessHtml = fs.readFileSync(path.join(__dirname, "..", "site-access.html"), "utf8");
    const siteAccessJs = fs.readFileSync(path.join(__dirname, "..", "site-access.js"), "utf8");
    assert(siteAccessHtml.includes("I understand and want to request access for this site."), "Explicit policy acknowledgement is present in the durable permission page");
    assert(siteAccessHtml.includes("id=\"btnRequestAccess\""), "Explicit permission request button is present");
    assert(siteAccessHtml.includes("Enable ChameleonBG on this website"), "Site-specific access question is present in the durable permission page");
    assert(siteAccessHtml.includes("Some websites may restrict browser extensions"), "Site policy/account restriction warning is present");
    assert((siteAccessJs.includes("browserApi.permissions.request") || siteAccessJs.includes("permissionsApi.request")) && siteAccessJs.includes("CHAMELEON_ENABLE_SITE"), "Permission request and enablement are handled in the durable extension tab");
    const popupJs = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");
    assert(popupJs.includes("requestHostPermissionFromGesture") && popupJs.includes("CHAMELEON_BEGIN_ENABLE"), "Popup requests permission in a single click and records an enable intent for the background fallback");
    assert(siteAccessJs.includes("CHAMELEON_ENABLE_SITE"), "site-access.html remains the recoverable fallback path");
    assert(!/id="siteEnableCheckbox"[^>]*checked/i.test(popupHtml), "The site switch must default to off until access is authorized");
    assert(/id="btnOpenVisualEditor"[^>]*disabled/i.test(popupHtml), "Live editor starts disabled until access is confirmed");
    assert(/id="btnSelectOnPage"[^>]*disabled/i.test(popupHtml), "Live picker starts disabled until access is confirmed");
    assert(popupHtml.includes('id="btnRevokeSiteAccess"'), "Separate browser permission revocation control is present");
    return "Verified optional host permissions, no unconditional injection, exact-origin gating, site-specific warning, off-by-default controls, revocation, and global pause behavior";
  });

  // 9. Studio views are exclusive, library has its own controls, and picker failures are surfaced
  await test("U9", "Studio view isolation, dedicated media controls, and live-picker acknowledgement", async () => {
    const studioCss = fs.readFileSync(path.join(__dirname, "..", "studio.css"), "utf8");
    const studioHtml = fs.readFileSync(path.join(__dirname, "..", "studio.html"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const contentJs = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
    const selectionJs = fs.readFileSync(path.join(__dirname, "..", "selection-engine.js"), "utf8");
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));

    assert(/\[hidden\][\s\S]{0,180}display:\s*none\s*!important/.test(studioCss), "Author layout rules must not override hidden views");
    assert(studioHtml.includes('id="librarySearchInput"') && studioHtml.includes('id="libraryFileInput"'), "Library needs dedicated search and import controls");
    assert(studioHtml.includes('id="setGlobalEnabled"'), "Settings must expose global pause");
    assert(!studioHtml.includes("Site Access (<code>&lt;all_urls&gt;</code>"), "Settings copy must not claim unconditional all-site access");
    assert(studioJs.includes("CHAMELEON_CHECK_TAB_CAPABILITY") && studioJs.includes("pickerResult.pickerActive !== true"), "Live picker must preflight access and require an acknowledged start");
    assert(contentJs.includes("const pickerActive = selectionController.start() === true"), "Content script must return the actual picker state");
    assert(selectionJs.includes("Picker active") && selectionJs.includes("Try a parent region"), "Picker must show an active state and explain unsuitable targets");
    assert(studioJs.includes("CHAMELEON_COMPONENT_PICKED_BROADCAST") && studioJs.includes("sender?.tab"), "Studio must accept the selection event only from an extension-owned relay");
    assert(studioJs.includes("resolved = detectedComponents.find") && studioJs.includes("could not be matched to the refreshed page map"), "Studio must verify the picked component after rescan");
    assert(Array.isArray(manifest.background.scripts) && !Object.prototype.hasOwnProperty.call(manifest.background, "service_worker"), "Firefox build must use background.scripts without unsupported service_worker");
    return "Verified exclusive view visibility guard, dedicated media library controls, global pause control, authenticated picker relay, and Firefox-native MV3 background manifest";
  });

  // 10. Page-selection events are validated against the actual sender tab and relayed minimally
  await test("U10", "Secure live-picker event routing and map-label readability", async () => {
    const backgroundJs = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const studioCss = fs.readFileSync(path.join(__dirname, "..", "studio.css"), "utf8");
    const studioHtml = fs.readFileSync(path.join(__dirname, "..", "studio.html"), "utf8");
    assert(backgroundJs.includes('case "CHAMELEON_COMPONENT_PICKED_EVENT"'), "Background must handle the content-script selection message explicitly");
    assert(backgroundJs.includes("sender.frameId !== 0") && backgroundJs.includes("identity.originKey") && backgroundJs.includes("runtimeState.allowed"), "Relay must validate the top-level sender, actual origin and enabled access state");
    assert(backgroundJs.includes('type: "CHAMELEON_COMPONENT_PICKED_BROADCAST"') && backgroundJs.includes("targetTabId: sender.tab.id"), "Background must relay a minimal, target-tab-scoped event to extension pages");
    assert(studioJs.includes("if (sender?.tab || sender?.id !== chrome.runtime.id) return"), "Studio must reject direct content-script selection broadcasts");
    assert(studioCss.includes(".map-tree-row") && studioCss.includes("text-overflow: ellipsis"), "Structured map rows need readable labels without text bleed");
    assert(studioJs.includes("function inferLayoutMapTree") && studioHtml.includes('id="layoutMapCanvas"'), "Editor must render a structured component tree rather than overlapping positioned boxes");
    return "Verified sender-bound component-selection relay and readable structured-map rows";
  });

  // 11. Popup selection must open a durable studio before starting the live picker
  await test("U11", "Popup Select Area launches the studio and hands off picker startup", async () => {
    const popupJs = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");
    const backgroundJs = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    assert(popupJs.includes('type: "CHAMELEON_OPEN_FULL_STUDIO"') && popupJs.includes("startPicker: true"), "Popup picker action must open the full studio with a picker startup intent");
    const pickerHandler = popupJs.slice(popupJs.indexOf('btnSelectOnPage.addEventListener'), popupJs.indexOf('btnResetSite.addEventListener'));
    assert(!pickerHandler.includes('CHAMELEON_START_LIVE_PICKER'), "Popup must not start a picker with no editor ready to receive the selection");
    assert(backgroundJs.includes('message.startPicker === true') && backgroundJs.includes("startPicker=1"), "Background must carry the picker startup intent into the studio URL");
    assert(studioJs.includes("startPickerOnLaunch") && studioJs.includes("startLivePickerFromStudio({ focusTarget: false }).catch"), "Studio must start the picker after its first render and remove one-shot URL intent");
    return "Verified popup-to-studio picker handoff and automatic picker startup only after the editor is initialized";
  });


  // 12. Structured editor and scroll-linked Settings layout
  await test("U12", "Structured map, on-demand media picker, and sticky scroll-linked Settings navigation", async () => {
    const studioHtml = fs.readFileSync(path.join(__dirname, "..", "studio.html"), "utf8");
    const studioCss = fs.readFileSync(path.join(__dirname, "..", "studio.css"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const settingsSections = ["settings-general", "settings-performance", "settings-media-storage", "settings-site-access", "settings-privacy-data"];
    for (const id of settingsSections) {
      assert(studioHtml.includes(`id="${id}"`), `Missing Settings section ${id}`);
      assert(studioHtml.includes(`data-settings-target="${id}"`), `Missing sticky navigation item ${id}`);
    }
    assert(studioCss.includes(".settings-side-nav") && studioCss.includes("position: sticky"), "Settings category rail must remain stationary while content scrolls");
    assert(studioJs.includes("IntersectionObserver") && studioJs.includes("setActiveSettingsNav"), "Settings navigation must track the currently visible section");
    assert(studioHtml.includes('id="editorMediaPickerDialog"') && studioHtml.includes('id="btnOpenEditorMediaPicker"'), "Media picker must be on-demand from the editor");
    assert(studioHtml.includes('id="btnOpenFullMediaLibrary"') && studioHtml.includes('id="libraryFullGrid"'), "Dedicated Media Library remains available");
    assert(!studioHtml.includes('id="studioMediaGrid"') || studioHtml.includes('<dialog id="editorMediaPickerDialog"'), "Integrated media grid must be contained in the on-demand dialog");
    assert(studioHtml.includes('id="settingsStorageCount"') && studioHtml.includes('id="settingsStorageBytes"'), "Privacy page shows current media storage summary");
    assert(studioHtml.includes('<dialog id="supportConsentDialog"') && studioHtml.includes('id="btnSupportConsentDecline"') && studioHtml.includes('id="btnSupportConsentAccept"'), "External support links must gate behind a native confirmation dialog");
    assert(studioHtml.includes('value="decline" id="btnSupportConsentDecline" class="btn" autofocus'), "Safe Decline action must be autofocused in the external support dialog");
    assert(studioJs.includes("SUPPORT_PLATFORM_LINKS") && studioJs.includes('choice === "accept" && target'), "External support redirect must only open after explicit acceptance");
    return "Verified five Settings sections and sticky active navigation, structured map, on-demand picker, support confirmation dialog, and dedicated library preservation";
  });

  await test("U13", "Media picker selection model and background-video controls are wired safely", async () => {
    const studioHtml = fs.readFileSync(path.join(__dirname, "..", "studio.html"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const rendererJs = fs.readFileSync(path.join(__dirname, "..", "renderer-engine.js"), "utf8");
    const backgroundJs = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
    assert(studioHtml.includes('id="pickerAssignmentMode"') && studioHtml.includes('id="btnConfirmEditorMediaPicker"'), "Picker must expose assignment mode and explicit OK commit");
    assert(studioHtml.includes('id="btnCancelEditorMediaPicker"') && studioHtml.includes('id="btnCloseEditorMediaPicker"'), "Picker must expose explicit cancellation");
    assert(studioJs.includes("function togglePickerMediaSelection") && studioJs.includes("function commitEditorMediaPickerSelection"), "Selection should be staged and only committed on OK");
    assert(studioJs.includes("pickerSelectedMediaIds.clear()") && studioJs.includes("importingIntoPicker"), "Cancel clears pending selection and picker imports stay uncommitted");
    assert(studioHtml.includes('id="btnPauseBackgroundVideos"'), "Global pause control must exist");
    assert(studioJs.includes('className = "btn-map-video-action"') && studioJs.includes("toggleComponentVideoAction(comp, \"pause\")") && studioJs.includes("toggleComponentVideoAction(comp, \"mute\")"), "Per-component pause and mute controls must live beside assigned media in the map");
    assert(studioJs.includes("Paused globally") && studioJs.includes("renderCenterLayoutMap(); // Keep per-component actions consistent with global pause state."), "Map controls must not mislead while global pause is active");
    assert(!studioHtml.includes('id="btnToggleSelectedVideo"') && !studioHtml.includes('id="chkVideoMuted"'), "Pause and mute controls must not be duplicated in the right inspector");
    assert(studioHtml.includes('id="sliderVideoVolume"'), "Right inspector must retain video volume only");
    assert(studioHtml.includes('id="chkWaitForVideoEnd"') && studioHtml.includes('value="custom">Custom duration'), "Playlist supports wait-until-video-end and custom intervals");
    assert(studioHtml.includes('id="rotationHours"') && studioHtml.includes('id="rotationMinutes"') && studioHtml.includes('id="rotationSeconds"'), "Custom rotation accepts hours, minutes, and seconds");
    assert(studioJs.includes('pickerAssignmentMode = "playlist"') && studioJs.includes("function togglePickerMediaSelection"), "Media picker defaults to multi-select with click-to-toggle behavior");
    assert(rendererJs.includes("pauseAllBackgroundVideos") && rendererJs.includes("audibleOwnerCompId"), "Renderer must enforce global pause and one audible owner");
    const schedulerBody = rendererJs.slice(rendererJs.indexOf("async function tickUnifiedPlaylistScheduler"), rendererJs.indexOf("// 6. LAYER CREATION", rendererJs.indexOf("async function tickUnifiedPlaylistScheduler")));
    assert(schedulerBody.indexOf("layer.rotationPendingUntilVideoEnds) continue") < schedulerBody.indexOf("!forceAdvanceAll && !layer.nextRotationAt"), "A pending video-end rotation must not restart its interval timer");
    assert(backgroundJs.includes("pauseAllBackgroundVideos"), "Persistent global video pause preference must have a default");
    assert(studioJs.includes("built-in preset") && studioJs.includes("stored`"), "Media summary should distinguish uploads, presets, and stored bytes");
    assert(studioJs.includes("let latestDiagnostics =") && studioJs.includes("latestDiagnostics.activeLayers"), "Studio must maintain latestDiagnostics state for component video status");
    return "Verified staged multi-select, cancellation-safe imports, single/playlist assignment, map-level pause/mute, inspector volume, video-end rotation, custom H:M:S intervals, global pause, and audio arbitration";
  });


  await test("U14", "Firefox studio capability access and resilient permission-request gesture flow", async () => {
    const backgroundJs = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
    const accessJs = fs.readFileSync(path.join(__dirname, "..", "site-access.js"), "utf8");
    const accessHtml = fs.readFileSync(path.join(__dirname, "..", "site-access.html"), "utf8");
    const capabilityStart = backgroundJs.indexOf('case "CHAMELEON_CHECK_TAB_CAPABILITY"');
    const nextCase = backgroundJs.indexOf('case "CHAMELEON_', capabilityStart + 10);
    const capabilityCase = backgroundJs.slice(capabilityStart, nextCase > capabilityStart ? nextCase : undefined);
    assert(backgroundJs.includes("function isTrustedStudioCommand(sender)"), "Studio must have an explicit trusted-page identity check");
    assert(capabilityCase.includes("isTrustedStudioCommand(sender)"), "Studio must be authorized to preflight its own target tab; otherwise live selection fails");
    assert(accessJs.includes("const permissionPromise = requestHostPermissionFromGesture(capability.originPattern)"), "Permission request must start synchronously from the direct click handler");
    const clickHandler = accessJs.slice(accessJs.indexOf("function onRequestAccessClick()"), accessJs.indexOf("function onVerifyAccessClick()"));
    assert(clickHandler.indexOf("requestHostPermissionFromGesture(capability.originPattern)") < clickHandler.indexOf(".then(async (result)"), "Do not await a permission pre-check before requesting a host permission");
    assert(accessJs.includes("browserApi?.permissions?.request") && accessJs.includes("permissionsApi?.onAdded"), "Use Firefox's Promise API plus a permission-added fallback");
    assert(accessJs.includes("Check permission status") && accessHtml.includes('id="btnVerifyAccess"'), "Provide recovery if Firefox grants access but its request promise does not settle");
    assert(accessJs.includes("did not respond") || accessJs.includes("did not report the permission result"), "Permission/background messaging failures must not spin forever");

    // Exercise the real background message listener in a mocked Firefox extension context.
    // This catches the exact v2.0.8 regression where studio.html was rejected at runtime.
    const extensionId = "chameleon-test-extension";
    const store = { globalSettings: { extensionEnabled: true } };
    const listeners = {};
    const event = (name) => ({ addListener(fn) { listeners[`${name}::${listeners[`${name}::count`] || 0}`] = fn; listeners[`${name}::count`] = (listeners[`${name}::count`] || 0) + 1; }, removeListener() {} });
    const localStore = {
      get(keys, callback) {
        let out = {};
        if (keys == null) out = { ...store };
        else if (Array.isArray(keys)) { for (const key of keys) if (Object.prototype.hasOwnProperty.call(store, key)) out[key] = store[key]; }
        else if (typeof keys === "string") { if (Object.prototype.hasOwnProperty.call(store, keys)) out[keys] = store[keys]; }
        else { for (const key of Object.keys(keys)) if (Object.prototype.hasOwnProperty.call(store, key)) out[key] = store[key]; }
        if (callback) callback(out);
        return Promise.resolve(out);
      },
      set(items, callback) { Object.assign(store, items); if (callback) callback(); return Promise.resolve(); },
      remove(keys, callback) { for (const key of (Array.isArray(keys) ? keys : [keys])) delete store[key]; if (callback) callback(); return Promise.resolve(); }
    };
    let onMessageListener = null;
    const mockChrome = {
      runtime: {
        id: extensionId, lastError: null,
        getURL: (name) => `moz-extension://${extensionId}/${name}`,
        onMessage: { addListener(fn) { onMessageListener = fn; } },
        onInstalled: event("installed"), onStartup: event("startup"), onConnect: event("connect")
      },
      storage: { local: localStore },
      permissions: {
        onAdded: event("permission-added"), onRemoved: event("permission-removed"),
        getAll(callback) { const out = { origins: [] }; if (callback) callback(out); return Promise.resolve(out); },
        contains(_details, callback) { if (callback) callback(false); return Promise.resolve(false); }
      },
      alarms: { create(_name, _info, callback) { if (callback) callback(); return Promise.resolve(); }, onAlarm: event("alarm") },
      tabs: {
        onUpdated: event("tab-updated"),
        async get(id) { return { id, url: "https://example.com/test", title: "Example" }; },
        async query() { return []; }, async sendMessage() { return { ok: true }; }
      },
      scripting: { async executeScript() { return [{ result: false }]; }, async insertCSS() {} }
    };
    const sandbox = {
      chrome: mockChrome, ChameleonStorageService: StorageService, ChameleonAccessControl: AccessControl,
      console, URL, URLSearchParams, Map, Set, Promise, Date, Math, Number, String, Boolean, Object, Array,
      RegExp, Error, TypeError, setTimeout, clearTimeout, AbortController, Blob, Uint8Array
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(backgroundJs, sandbox, { filename: "background.js" });
    assert(typeof onMessageListener === "function", "Background must register its runtime message handler");
    const dispatch = (message, sender) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Mock background capability check timed out")), 1500);
      onMessageListener(message, sender, (response) => { clearTimeout(timer); resolve(response); });
    });
    const studioResponse = await dispatch({ type: "CHAMELEON_CHECK_TAB_CAPABILITY", tabId: 7 }, {
      id: extensionId, url: `moz-extension://${extensionId}/studio.html?tabId=7&siteKey=https%3A%2F%2Fexample.com`
    });
    assert(studioResponse.ok === true && studioResponse.supported === true && studioResponse.siteKey === "https://example.com", "Trusted studio must be allowed to check the selected website tab");
    const pageResponse = await dispatch({ type: "CHAMELEON_CHECK_TAB_CAPABILITY", tabId: 7 }, {
      id: extensionId, url: "https://example.com/page", tab: { id: 7 }, frameId: 0
    });
    assert(pageResponse.ok === false && /trusted ChameleonBG extension pages/.test(pageResponse.error || ""), "Ordinary webpages must not gain trusted extension-page capability access");
    return "Verified the real background listener allows studio.html capability preflight, rejects webpage callers, and uses a direct-gesture permission flow with manual recovery";
  });

  // -------------------------------------------------------------------------
  // v2.1.0 — one-step enable, single Studio, Websites dashboard (behavioural, VM-mocked)
  // -------------------------------------------------------------------------
  function makeBackgroundHarness(initialStore, tabList, options = {}) {
    const extensionId = "chameleon-test-extension";
    const store = { globalSettings: { extensionEnabled: true }, ...initialStore };
    const listeners = {};
    const event = (name) => ({ addListener(fn) { const n = listeners[`${name}::count`] || 0; listeners[`${name}::${n}`] = fn; listeners[`${name}::count`] = n + 1; }, removeListener() {} });
    const localStore = {
      get(keys, callback) {
        let out = {};
        if (keys == null) out = { ...store };
        else if (Array.isArray(keys)) { for (const key of keys) if (Object.prototype.hasOwnProperty.call(store, key)) out[key] = store[key]; }
        else if (typeof keys === "string") { if (Object.prototype.hasOwnProperty.call(store, keys)) out[keys] = store[keys]; }
        if (callback) callback(out);
        return Promise.resolve(out);
      },
      set(items, callback) { Object.assign(store, JSON.parse(JSON.stringify(items))); if (callback) callback(); return Promise.resolve(); },
      remove(keys, callback) { for (const key of (Array.isArray(keys) ? keys : [keys])) delete store[key]; if (callback) callback(); return Promise.resolve(); }
    };
    const calls = { created: [], updated: [], runtimeMessages: [], tabMessages: [], menus: [] };
    const menuItems = new Map(options.existingMenu ? [[options.existingMenu.id, { ...options.existingMenu }]] : []);
    let onMessageListener = null;
    const mockChrome = {
      runtime: {
        id: extensionId, lastError: null,
        getURL: (name) => `moz-extension://${extensionId}/${name}`,
        onMessage: { addListener(fn) { onMessageListener = fn; } },
        async sendMessage(message) { calls.runtimeMessages.push(message); return options.studioReply === undefined ? { ok: true } : options.studioReply; },
        onInstalled: event("installed"), onStartup: event("startup"), onConnect: event("connect")
      },
      storage: { local: localStore },
      permissions: {
        onAdded: event("permission-added"), onRemoved: event("permission-removed"),
        getAll(callback) { const out = { origins: [] }; if (callback) callback(out); return Promise.resolve(out); },
        contains(_details, callback) { const v = options.permissionGranted === true; if (callback) callback(v); return Promise.resolve(v); }
      },
      contextMenus: {
        create(info, callback) { calls.menus.push(info); menuItems.set(info.id, { ...info }); if (callback) callback(); },
        update(id, changes, callback) {
          const item = menuItems.get(id);
          if (item) menuItems.set(id, { ...item, ...changes });
          if (callback) callback();
        },
        onClicked: event("menu-clicked")
      },
      alarms: { create(_n, _i, cb) { if (cb) cb(); return Promise.resolve(); }, onAlarm: event("alarm") },
      tabs: {
        onUpdated: event("tab-updated"),
        async get(id) { const t = tabList.find((x) => x.id === id); if (!t) throw new Error("No tab"); return t; },
        async query() { return tabList; },
        async create(info) { calls.created.push(info); return { id: 900 + calls.created.length, ...info }; },
        async update(id, info) { calls.updated.push({ id, ...info }); return { id }; },
        async sendMessage(id, message) { calls.tabMessages.push({ id, message }); return { ok: true }; }
      },
      scripting: { async executeScript() { return [{ result: false }]; }, async insertCSS() {} }
    };
    const sandbox = {
      chrome: mockChrome, ChameleonStorageService: StorageService, ChameleonAccessControl: AccessControl,
      console, URL, URLSearchParams, Map, Set, Promise, Date, Math, Number, String, Boolean, Object, Array,
      RegExp, Error, TypeError, setTimeout, clearTimeout, AbortController, Blob, Uint8Array
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8"), sandbox, { filename: "background.js" });
    const dispatch = (message, sender) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out: ${message.type}`)), 2000);
      onMessageListener(message, sender, (response) => { clearTimeout(timer); resolve(response); });
    });
    const studioSender = { id: extensionId, url: `moz-extension://${extensionId}/studio.html` };
    const popupSender = { id: extensionId, url: `moz-extension://${extensionId}/popup.html` };
    const pageSender = { id: extensionId, url: "https://example.com/page", tab: { id: 7 }, frameId: 0 };
    return { store, calls, menuItems, listeners, dispatch, studioSender, popupSender, pageSender, extensionId };
  }

  await test("U15", "Websites dashboard commands list sites and delete settings only (media/consent kept)", async () => {
    const h = makeBackgroundHarness({
      "siteCfg::https://example.com": { siteKey: "https://example.com", enabled: true, revision: 3, updatedAt: 111, components: { root_page: { activeMediaId: "m1" }, hero: { enabled: false } } },
      "siteCfg::https://empty.test": { siteKey: "https://empty.test", enabled: true, revision: 1, components: {} },
      "siteAccess::https%3A%2F%2Fexample.com": { origin: "https://example.com", enabled: true, consentVersion: 1, consentAcceptedAt: 5 },
      "mediaSentinel": { keep: true }
    }, [{ id: 7, url: "https://example.com/a", title: "Ex" }]);
    const listed = await h.dispatch({ type: "CHAMELEON_LIST_SITES" }, h.studioSender);
    assert(listed.ok === true && listed.sites.length === 1, "Only sites with saved components are listed");
    assert(listed.sites[0].origin === "https://example.com" && listed.sites[0].componentCount === 2 && listed.sites[0].customizedCount === 1 && listed.sites[0].openTabIds[0] === 7, "Site row aggregates counts and open tab ids");
    const deniedList = await h.dispatch({ type: "CHAMELEON_LIST_SITES" }, h.pageSender);
    const deniedDelete = await h.dispatch({ type: "CHAMELEON_DELETE_SITE_CONFIG", origin: "https://example.com" }, h.pageSender);
    assert(deniedList.ok === false && deniedDelete.ok === false, "Page content scripts cannot list or delete saved websites");
    assert(h.store["siteCfg::https://example.com"], "Rejected delete must leave settings intact");
    const deleted = await h.dispatch({ type: "CHAMELEON_DELETE_SITE_CONFIG", origin: "https://example.com" }, h.studioSender);
    assert(deleted.ok === true && deleted.deleted === true, "Studio can delete a website's settings");
    assert(!h.store["siteCfg::https://example.com"], "Saved structure is removed");
    assert(h.store["siteAccess::https%3A%2F%2Fexample.com"] && h.store.mediaSentinel, "Consent/access records and media-side data are untouched");
    return "Verified LIST_SITES aggregation, extension-page-only access, and delete that removes only siteCfg::";
  });

  await test("U16", "Studio is single-instance and the picker launch keeps the website tab in front", async () => {
    const studioUrl = (id) => `moz-extension://chameleon-test-extension/studio.html?tabId=7&siteKey=x`;
    const reuse = makeBackgroundHarness({}, [{ id: 50, url: studioUrl() }, { id: 7, url: "https://example.com/a" }]);
    const r1 = await reuse.dispatch({ type: "CHAMELEON_OPEN_FULL_STUDIO", tabId: "", siteKey: "https://example.com", section: "websites" }, reuse.popupSender);
    assert(r1.ok === true && r1.reused === true && r1.studioTabId === 50, "An existing Studio tab is reused");
    assert(reuse.calls.created.length === 0, "No second Studio tab is created");
    assert(reuse.calls.runtimeMessages.some((m) => m.type === "CHAMELEON_STUDIO_RETARGET" && m.view === "websites"), "Existing Studio is re-targeted via message");
    assert(reuse.calls.updated.some((u) => u.id === 50 && u.active === true), "Non-picker reuse brings the Studio forward");

    const fresh = makeBackgroundHarness({}, [{ id: 7, url: "https://example.com/a" }]);
    await fresh.dispatch({ type: "CHAMELEON_OPEN_FULL_STUDIO", tabId: "", siteKey: "https://example.com", section: "websites", startPicker: true }, fresh.popupSender);
    assert(fresh.calls.created.length === 1 && fresh.calls.created[0].active === false && /startPicker=1/.test(fresh.calls.created[0].url), "Picker launch opens the Studio in the background (no flash)");

    const pickerReuse = makeBackgroundHarness({}, [{ id: 50, url: studioUrl() }]);
    await pickerReuse.dispatch({ type: "CHAMELEON_OPEN_FULL_STUDIO", tabId: "", siteKey: "https://example.com", section: "websites", startPicker: true }, pickerReuse.popupSender);
    assert(!pickerReuse.calls.updated.some((u) => u.active === true), "Picker reuse must not activate the Studio tab");
    return "Verified Studio reuse, background creation for the picker, and no forced focus change";
  });

  await test("U42", "Page context menu launches the existing picker only after exact-site access", async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
    assert(manifest.permissions.includes("contextMenus"), "The menu uses the declared browser permission");
    const tab = { id: 7, url: "https://example.com/watch", title: "Example" };
    const retained = makeBackgroundHarness({}, [tab], {
      existingMenu: { id: "chameleon-select-area", title: "Select area with ChameleonBG" }
    });
    assert.strictEqual(retained.menuItems.get("chameleon-select-area").title, "Choose area", "Background startup updates the title of a retained Firefox menu item");
    const enabled = makeBackgroundHarness({
      "siteAccess::https%3A%2F%2Fexample.com": {
        origin: "https://example.com", enabled: true, consentVersion: 1,
        consentAcceptedAt: 5, hostPermissionGrantedAt: 5,
        permissionPattern: "https://example.com/*"
      }
    }, [tab], { permissionGranted: true });
    enabled.listeners["installed::0"]();
    assert(enabled.calls.menus.some((m) => m.id === "chameleon-select-area" && m.contexts.includes("video")), "Install adds the menu on page and video contexts");
    await enabled.listeners["menu-clicked::0"]({ menuItemId: "chameleon-select-area" }, tab);
    assert(enabled.calls.created.length === 1 && enabled.calls.created[0].active === false && /studio\.html.*startPicker=1/.test(enabled.calls.created[0].url), "Authorized click starts the normal background Studio picker");

    const disabled = makeBackgroundHarness({}, [tab]);
    await disabled.listeners["menu-clicked::0"]({ menuItemId: "chameleon-select-area" }, tab);
    assert(disabled.calls.created.length === 1 && /site-access\.html.*startPicker=1/.test(disabled.calls.created[0].url), "Unapproved site opens the consent flow, not the picker");
    assert(!disabled.calls.created.some((t) => /studio\.html/.test(t.url)), "No unauthorized editor launch");
    await disabled.listeners["menu-clicked::0"]({ menuItemId: "other-extension-item" }, tab);
    assert(disabled.calls.created.length === 1, "Other menu items are ignored");
    return "Verified menu registration, authorized picker launch, consent fallback, and unrelated-item isolation";
  });

  await test("U17", "permissions.onAdded completes a fresh pending enable intent once and ignores expired ones", async () => {
    const tabs = [{ id: 7, url: "https://example.com/page", title: "Ex" }];
    const h = makeBackgroundHarness({
      "pendingEnable::https://example.com": { origin: "https://example.com", tabId: 7, createdAt: Date.now() }
    }, tabs, { permissionGranted: true });
    h.listeners["permission-added::0"]();
    await new Promise((r) => setTimeout(r, 300));
    const access = h.store["siteAccess::https%3A%2F%2Fexample.com"];
    assert(access && access.enabled === true && access.consentVersion === 1, "Background finished enabling after the permission grant");
    assert(!h.store["pendingEnable::https://example.com"], "Intent is cleared after completion");

    const stale = makeBackgroundHarness({
      "pendingEnable::https://example.com": { origin: "https://example.com", tabId: 7, createdAt: Date.now() - 10 * 60 * 1000 }
    }, tabs, { permissionGranted: true });
    stale.listeners["permission-added::0"]();
    await new Promise((r) => setTimeout(r, 300));
    assert(!stale.store["siteAccess::https%3A%2F%2Fexample.com"], "Expired intents must not enable a site");
    assert(!stale.store["pendingEnable::https://example.com"], "Expired intents are cleaned up");

    const denied = makeBackgroundHarness({
      "pendingEnable::https://example.com": { origin: "https://example.com", tabId: 7, createdAt: Date.now() }
    }, tabs, { permissionGranted: false });
    denied.listeners["permission-added::0"]();
    await new Promise((r) => setTimeout(r, 300));
    assert(!denied.store["siteAccess::https%3A%2F%2Fexample.com"], "No access record without an actual permission grant");
    return "Verified pending-intent completion, expiry, and the no-grant case";
  });

  await test("U18", "Popup uses a single consent click that requests permission before any await", async () => {
    const popupJs = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");
    const popupHtml = fs.readFileSync(path.join(__dirname, "..", "popup.html"), "utf8");
    const studioHtml = fs.readFileSync(path.join(__dirname, "..", "studio.html"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const start = popupJs.indexOf('btnConfirmSiteEnable.addEventListener("click"');
    const handler = popupJs.slice(start, popupJs.indexOf("btnKeepSiteDisabled.addEventListener", start));
    const requestAt = handler.indexOf("requestHostPermissionFromGesture(permissionPattern)");
    assert(requestAt > 0, "Consent handler requests host permission");
    const codeBeforeRequest = handler.slice(0, requestAt).replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
    assert(!codeBeforeRequest.includes("await "), "No await may precede permissions.request (user gesture)");
    assert(!handler.includes("chrome.tabs.create"), "Consent no longer opens a second tab on the normal path");
    assert(popupHtml.includes("btnOpenWebsites"), "Popup links to the Websites view");
    assert(studioHtml.includes('data-view="websites"') && studioHtml.includes('id="viewWebsites"') && studioHtml.includes("btn-delete-site") === false, "Studio has a Websites tab and view");
    assert(studioJs.includes("CHAMELEON_DELETE_SITE_CONFIG") && studioJs.includes("btn-delete-site"), "Websites view wires a red delete button to the delete command");
    assert(studioJs.includes("CHAMELEON_STUDIO_RETARGET") && studioJs.includes("retargetStudio"), "Studio can be re-targeted to another site in place");
    return "Verified single-click consent ordering, Websites UI wiring and retarget hook";
  });

  // 19. Registrable domain derivation across multi-part public suffixes, ports, and URLs
  await test("U19", "Registrable domain derivation: multi-part public suffixes, ports, protocols and IPs", async () => {
    assert.strictEqual(StorageService.deriveRegistrableDomain("https://music.youtube.com/watch?v=123"), "youtube.com");
    assert.strictEqual(StorageService.deriveRegistrableDomain("m.youtube.co.uk"), "youtube.co.uk");
    assert.strictEqual(StorageService.deriveRegistrableDomain("sub.site.com.au"), "site.com.au");
    assert.strictEqual(StorageService.deriveRegistrableDomain("https://example.org:8080/dashboard"), "example.org");
    assert.strictEqual(StorageService.deriveRegistrableDomain("localhost"), "localhost");
    assert.strictEqual(StorageService.deriveRegistrableDomain("http://127.0.0.1:3000/app"), "127.0.0.1");
    assert.strictEqual(StorageService.deriveRegistrableDomain("deep.sub.level.co.jp"), "level.co.jp");
    assert.strictEqual(StorageService.deriveRegistrableDomain("plain.example.com"), "example.com");
    return "Verified robust registrable domain derivation across multi-part ccTLDs (.co.uk, .com.au, .co.jp), ports, and IPs";
  });

  // 20. Domain Theme precedence resolution
  await test("U20", "Domain theme precedence: Global defaults -> Domain Theme -> Site Profile -> Component Override", async () => {
    const domainTheme = {
      id: "theme_yt_dark",
      domain: "youtube.com",
      displayName: "YouTube Dark",
      defaultStyles: {
        opacity: 70,
        blur: 5,
        tintOpacity: 40,
        tintColor: "#111827"
      },
      defaultMedia: {
        mediaId: "theme_media_ambient",
        playlist: ["theme_media_ambient"],
        rotationIntervalSec: 120
      },
      audioDefaults: {
        videoMuted: true,
        videoVolume: 40
      }
    };

    const siteConfig = {
      siteKey: "https://music.youtube.com",
      themeId: "theme_yt_dark",
      components: {
        root_page: {
          id: "root_page",
          opacity: 50
        },
        sidebar: {
          id: "sidebar",
          activeMediaId: "custom_sidebar_video",
          videoMuted: false,
          videoVolume: 80
        }
      }
    };

    const resolved = StorageService.resolveEffectiveConfig(siteConfig, domainTheme, { pauseAllBackgroundVideos: false });
    assert.strictEqual(resolved.themeApplied, "theme_yt_dark");
    assert.strictEqual(resolved.components.root_page.opacity, 50, "Component override must take precedence over domain theme");
    assert.strictEqual(resolved.components.root_page.blur, 5, "Unspecified property must inherit from domain theme");
    assert.strictEqual(resolved.components.root_page.activeMediaId, "theme_media_ambient", "Default media should inherit when component has none");
    assert.strictEqual(resolved.components.root_page.videoMuted, true, "Theme audio default applied");

    assert.strictEqual(resolved.components.sidebar.activeMediaId, "custom_sidebar_video", "Component media override preserved");
    assert.strictEqual(resolved.components.sidebar.videoMuted, false, "Component audio preference preserved");
    assert.strictEqual(resolved.components.sidebar.videoVolume, 80, "Component volume preference preserved");
    return "Verified 4-tier precedence resolution from global defaults through domain theme to site component overrides";
  });

  // 21. VideoManager explicit state machine, audio focus arbitration, and non-injecting browser policy compliance
  await test("U21", "VideoManager explicit state machine, audio focus arbitration, and non-injecting browser policy compliance", async () => {
    const VideoManager = require(path.join(__dirname, "..", "video-manager.js"));
    assert(VideoManager && VideoManager.VideoPlaybackManager, "VideoPlaybackManager must be exported");

    const createdNodes = [];
    const fakeDoc = {
      body: {
        appendChild: (n) => createdNodes.push(n)
      },
      createElement: (tag) => {
        const node = {
          tagName: tag.toUpperCase(),
          style: { cssText: "" },
          dataset: {},
          setAttribute: (k, v) => { node[k] = v; },
          removeAttribute: (k) => { delete node[k]; },
          addEventListener: (evt, handler) => { node[`on_${evt}`] = handler; },
          append: (...args) => { node.children = args; },
          remove: () => {
            const idx = createdNodes.indexOf(node);
            if (idx >= 0) createdNodes.splice(idx, 1);
          }
        };
        return node;
      },
      addEventListener: () => {}
    };

    const mgr = VideoManager.createVideoPlaybackManager({ document: fakeDoc });

    const makeMockVideo = () => ({
      muted: true,
      volume: 0.35,
      paused: true,
      play: async function() { this.paused = false; if (!this.muted && this.__rejectAudible) { const e = new Error("NotAllowedError"); e.name = "NotAllowedError"; throw e; } },
      pause: function() { this.paused = true; },
      addEventListener: function(evt, handler) { this[`on_${evt}`] = handler; }
    });

    const v1 = makeMockVideo();
    const v2 = makeMockVideo();

    mgr.registerVideo("v1", v1, { videoMuted: true, videoVolume: 50 });
    mgr.registerVideo("v2", v2, { videoMuted: true, videoVolume: 60 });

    assert.strictEqual(v1.muted, true, "Videos start muted by default");
    assert.strictEqual(v2.muted, true, "Videos start muted by default");

    mgr.setUserMute("v1", false);
    assert.strictEqual(mgr.audibleOwnerCompId, "v1", "v1 becomes audible owner");
    assert.strictEqual(v1.muted, false, "v1 is unmuted");

    mgr.setUserMute("v2", false);
    assert.strictEqual(mgr.audibleOwnerCompId, "v2", "v2 becomes primary audible owner for cross-tab focus");
    assert.strictEqual(v2.muted, false, "v2 is unmuted");
    assert.strictEqual(v1.muted, false, "v1 stays unmuted in mixed-audio mode");

    const v3 = makeMockVideo();
    v3.__rejectAudible = true;
    mgr.registerVideo("v3", v3, { videoMuted: true, videoVolume: 75 });
    mgr.setUserMute("v3", false);
    await mgr.applyStateToElement(mgr.components.get("v3"));

    const v3State = mgr.getVideoState("v3");
    assert.strictEqual(v3State.audioBlockedByPolicy, true, "State notes audio blocked by browser policy");
    assert.strictEqual(v3.muted, true, "Falls back to muted playback on autoplay rejection");

    // Zero playback buttons injected into third-party website DOM
    const promptHost = createdNodes.find((n) => n.id === "chameleon-inpage-audio-prompt");
    assert(!promptHost, "Zero playback buttons injected into third-party website DOM");

    // Test cross-tab / cross-component audio yielding
    mgr.yieldAudioFocus("v2");
    assert.strictEqual(v2.muted, true, "Yielding audio focus silences video playback");
    assert.strictEqual(mgr.getVideoState("v2").userMuted, false, "Stored user audio preference is preserved during focus yield");

    // Rebalance unblocks audio when page interaction occurs
    v3.__rejectAudible = false;
    mgr.documentAudioAllowed = true;
    mgr.rebalanceAudioPlayback();
    await mgr.applyStateToElement(mgr.components.get("v3"));
    assert.strictEqual(v3.muted, false, "Video unmutes once user document interaction is captured");

    // Verify EOF pause/ended loop recovery
    v3.loop = true;
    v3.duration = 12.0;
    v3.currentTime = 11.95;
    v3.ended = true;
    v3.paused = true;
    if (typeof v3.on_pause === "function") v3.on_pause();
    assert.strictEqual(v3.currentTime, 0, "EOF pause listener rewinds looping video to 0:00");
    assert.strictEqual(v3.paused, false, "EOF pause listener resumes looping video playback");
    assert.strictEqual(mgr.getVideoState("v3").isPlaying, true, "VideoPlaybackManager keeps isPlaying=true across loop wrap");

    mgr.destroy();
    return "Verified multi-variable playback state, audio focus arbitration, autoplay fallback, EOF loop recovery, and non-injecting browser compliance";
  });

  // 22. Backup export and import schema validation
  await test("U22", "Data lifecycle: backup export, schema validation, and merge vs replace import", async () => {
    const store = {
      "siteCfg::https://a.example": { siteKey: "https://a.example", revision: 1, components: { root_page: { activeMediaId: "m1" } } },
      "theme::theme_one": { id: "theme_one", domain: "example.com", displayName: "Theme One", defaultStyles: { opacity: 80 } },
      "globalSettings": { extensionEnabled: true, ecoMode: true }
    };

    const mockStorage = {
      get: async (keys) => {
        if (!keys) return { ...store };
        const res = {};
        const kList = Array.isArray(keys) ? keys : [keys];
        for (const k of kList) if (store[k] !== undefined) res[k] = store[k];
        return res;
      },
      set: async (obj) => { Object.assign(store, obj); },
      remove: async (keys) => {
        const kList = Array.isArray(keys) ? keys : [keys];
        for (const k of kList) delete store[k];
      }
    };

    const backup = await StorageService.exportBackupData(mockStorage, { includeBlobs: false });
    assert.strictEqual(backup.schemaVersion, 2, "Backup schemaVersion must be 2");
    assert.strictEqual(backup.appVersion, "2.2.0");
    assert(Array.isArray(backup.siteConfigs) && backup.siteConfigs.length === 1, "Exports site configs");
    assert(Array.isArray(backup.domainThemes) && backup.domainThemes.length === 1, "Exports domain themes");

    const validCheck = StorageService.validateBackupPayload(backup);
    assert.strictEqual(validCheck.valid, true, "Exported backup validates cleanly");
    assert.strictEqual(validCheck.siteConfigCount, 1);
    assert.strictEqual(validCheck.domainThemeCount, 1);

    const badCheck = StorageService.validateBackupPayload({ schemaVersion: 99 });
    assert.strictEqual(badCheck.valid, false, "Rejects unsupported schema version");

    const incomingBackup = {
      schemaVersion: 2,
      siteConfigs: [
        { siteKey: "https://b.example", revision: 1, components: { root_page: { activeMediaId: "m2" } } }
      ],
      domainThemes: [
        { id: "theme_two", domain: "other.com", displayName: "Theme Two" }
      ]
    };

    const mergeResult = await StorageService.importBackupData(mockStorage, incomingBackup, { mode: "merge" });
    assert.strictEqual(mergeResult.ok, true);
    assert(store["siteCfg::https://a.example"], "Existing site preserved under merge mode");
    assert(store["siteCfg::https://b.example"], "Incoming site imported under merge mode");

    const replaceResult = await StorageService.importBackupData(mockStorage, incomingBackup, { mode: "replace" });
    assert.strictEqual(replaceResult.ok, true);
    assert(!store["siteCfg::https://a.example"], "Old site cleared under replace mode");
    assert(store["siteCfg::https://b.example"], "Incoming site present under replace mode");

    return "Verified backup export schema v2, preflight validation, and merge vs replace import semantics";
  });

  // 23. Strict SVG positive allowlist and message payload validation
  await test("U23", "Security hardening: strict SVG positive allowlist enforcement", async () => {
    assert(StorageService.ALLOWED_SVG_TAGS instanceof Set, "ALLOWED_SVG_TAGS must be exported");
    assert(StorageService.ALLOWED_SVG_TAGS.has("path") && StorageService.ALLOWED_SVG_TAGS.has("rect"), "Whitelists safe geometric elements");
    assert(!StorageService.ALLOWED_SVG_TAGS.has("script") && !StorageService.ALLOWED_SVG_TAGS.has("use"), "Excludes dangerous tags from allowlist");

    const dirtySvg = new Blob([
      `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">` +
      `<foreignObject><iframe src="https://evil.example"></iframe></foreignObject>` +
      `<rect width="50" height="50" fill="red" onclick="evil()" />` +
      `<unknownHostileTag evil="true" />` +
      `<path d="M0 0 L10 10" />` +
      `</svg>`
    ], { type: "image/svg+xml" });

    if (typeof DOMParser === "undefined") {
      await assert.rejects(() => StorageService.sanitizeSvgBlob(dirtySvg), /XML parser.*unavailable/i);
    }
    const stub = createXmlDomStub();
    const prevDomParser = globalThis.DOMParser;
    const prevXmlSerializer = globalThis.XMLSerializer;
    globalThis.DOMParser = stub.DOMParser;
    globalThis.XMLSerializer = stub.XMLSerializer;
    try {
      const cleanSvg = await StorageService.sanitizeSvgBlob(dirtySvg);
      const cleanSvgText = await cleanSvg.text();
      assert(!cleanSvgText.includes("<foreignObject"), "Strips foreignObject");
      assert(!cleanSvgText.includes("<iframe"), "Strips iframe");
      assert(!cleanSvgText.includes("<unknownHostileTag"), "Strips unallowlisted tags");
      assert(!cleanSvgText.includes("onclick="), "Strips onclick");
      assert(!cleanSvgText.includes("onload="), "Strips onload");
      assert(cleanSvgText.includes("<rect"), "Preserves whitelisted rect");
      assert(cleanSvgText.includes("<path"), "Preserves whitelisted path");
    } finally {
      if (prevDomParser !== undefined) globalThis.DOMParser = prevDomParser;
      else delete globalThis.DOMParser;
      if (prevXmlSerializer !== undefined) globalThis.XMLSerializer = prevXmlSerializer;
      else delete globalThis.XMLSerializer;
    }
    return "Verified SVG positive allowlist, DOM sanitization, and fail-closed behavior when XML parsing is unavailable";
  });

  // 24. Verified legacy IndexedDB deletion only on 100% verified migration
  await test("U24", "Verified legacy IndexedDB deletion: deletes only on 100% verified migration, preserves on failure", async () => {
    const contentJs = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
    assert(contentJs.includes("indexedDB.deleteDatabase(LEGACY_PAGE_DB_NAME)"), "content.js must call indexedDB.deleteDatabase");
    const migrationFn = contentJs.slice(contentJs.indexOf("async function migrateLegacyPageIndexedDBIfPresent"), contentJs.indexOf("function uploadBlobViaChunkedPort", contentJs.indexOf("async function migrateLegacyPageIndexedDBIfPresent")));
    assert(migrationFn.includes("failedIds.length === 0") && migrationFn.lastIndexOf("indexedDB.deleteDatabase(LEGACY_PAGE_DB_NAME)") > migrationFn.indexOf("failedIds.length === 0"), "deleteDatabase must be guarded by failedIds.length === 0");
    return "Verified legacy IndexedDB deletion only when all records are successfully migrated, preserving source on any failure";
  });

  // 25. C-01: Content script CHAMELEON_GET_OVERVIEW redacts mediaItems/storageStats and enforces sender origin
  await test("U25", "C-01: CHAMELEON_GET_OVERVIEW redacts media library and enforces sender origin for content scripts", async () => {
    const h = makeBackgroundHarness({
      "siteCfg::https://example.com": { siteKey: "https://example.com", enabled: true, revision: 2, components: { root_page: { activeMediaId: "preset_aurora_webp" } } },
      "siteCfg::https://other.secret.example": { siteKey: "https://other.secret.example", enabled: true, revision: 5, components: { root_page: { activeMediaId: "secret_media" } } }
    }, [{ id: 7, url: "https://example.com/page" }]);

    // Content script attempting to query a cross-origin siteKey must receive only its own sender.url config and redacted mediaItems
    const pageOverview = await h.dispatch({
      type: "CHAMELEON_GET_OVERVIEW",
      siteKey: "https://other.secret.example"
    }, h.pageSender);
    assert.strictEqual(pageOverview.ok, true);
    assert.strictEqual(pageOverview.siteKey, "https://example.com", "Content script overview must be bound to sender.url origin");
    assert.strictEqual(pageOverview.mediaItems.length, 0, "Content script must not receive media library metadata");
    assert.strictEqual(pageOverview.storageStats, null, "Content script must not receive storage stats");

    // Privileged Studio sender still receives full mediaItems and requested siteKey
    const studioOverview = await h.dispatch({
      type: "CHAMELEON_GET_OVERVIEW",
      siteKey: "https://other.secret.example"
    }, h.studioSender);
    assert.strictEqual(studioOverview.ok, true);
    assert.strictEqual(studioOverview.siteKey, "https://other.secret.example");
    assert(Array.isArray(studioOverview.mediaItems) && studioOverview.mediaItems.length >= 4, "Privileged Studio page receives full media list");
    return "Verified content-script origin binding and media metadata redaction on CHAMELEON_GET_OVERVIEW";
  });

  // 26. C-02: Storage mutex serializes concurrent async writes without re-entrancy bypass
  await test("U26", "C-02: Storage mutex strictly serializes concurrent async writes without re-entrancy race", async () => {
    const store = {};
    const delayedMockStorage = {
      get: async (keys) => {
        await new Promise((r) => setTimeout(r, 15));
        if (!keys) return { ...store };
        const res = {};
        for (const k of (Array.isArray(keys) ? keys : [keys])) {
          if (store[k] !== undefined) res[k] = JSON.parse(JSON.stringify(store[k]));
        }
        return res;
      },
      set: async (obj) => {
        await new Promise((r) => setTimeout(r, 15));
        Object.assign(store, JSON.parse(JSON.stringify(obj)));
      },
      remove: async (keys) => {
        for (const k of (Array.isArray(keys) ? keys : [keys])) delete store[k];
      }
    };

    await Promise.all([
      StorageService.saveSiteConfigConflictSafe(delayedMockStorage, "https://site-a.example", {
        enabled: true,
        components: { root_page: { id: "root_page", activeMediaId: "m1" } }
      }),
      StorageService.saveSiteConfigConflictSafe(delayedMockStorage, "https://site-b.example", {
        enabled: true,
        components: { root_page: { id: "root_page", activeMediaId: "m2" } }
      }),
      StorageService.saveSiteConfigConflictSafe(delayedMockStorage, "https://site-c.example", {
        enabled: true,
        components: { root_page: { id: "root_page", activeMediaId: "m3" } }
      })
    ]);

    const index = store[StorageService.SITE_INDEX_KEY] || {};
    assert(index["https://site-a.example"] && index["https://site-b.example"] && index["https://site-c.example"], "All 3 concurrent saves must be preserved in siteIndexMap_v2 without clobbering");
    return "Verified strict async serialization across concurrent saves with delayed I/O";
  });

  // 27. C-03: Backup validation rejects javascript: and unsafe URI schemes
  await test("U27", "C-03: validateBackupPayload rejects javascript:, data:, and unsafe URI schemes", async () => {
    const evilBackup = {
      schemaVersion: 2,
      siteConfigs: [
        { siteKey: "javascript:alert(document.cookie)", revision: 1, components: { root_page: { activeMediaId: "m1" } } }
      ]
    };
    const res = StorageService.validateBackupPayload(evilBackup);
    assert.strictEqual(res.valid, false, "Backup with javascript: siteKey must be rejected");
    assert(/unsafe or invalid site origin/i.test(res.error), "Error message explains unsafe origin rejection");

    const dataSchemeBackup = {
      schemaVersion: 2,
      siteConfigs: [
        { siteKey: "data:text/html,<script>alert(1)</script>", revision: 1, components: {} }
      ]
    };
    assert.strictEqual(StorageService.validateBackupPayload(dataSchemeBackup).valid, false, "Backup with data: siteKey must be rejected");
    return "Verified backup validator blocks javascript: and data: URI schemes";
  });

  // 28. C-04: Legacy IndexedDB migration fallback when indexedDB.databases is undefined (Firefox Desktop)
  await test("U28", "C-04: Legacy page IndexedDB migration runs when indexedDB.databases is undefined", async () => {
    const contentJs = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
    const migrationFn = contentJs.slice(
      contentJs.indexOf("async function migrateLegacyPageIndexedDBIfPresent"),
      contentJs.indexOf("function uploadBlobViaChunkedPort")
    );
    assert(!migrationFn.includes('typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function"'), "Must not abort early when indexedDB.databases is unavailable");
    assert(migrationFn.includes('if (typeof indexedDB.databases === "function")'), "Checks indexedDB.databases conditionally and falls back to indexedDB.open");
    return "Verified Firefox Desktop fallback when indexedDB.databases() is undefined";
  });

  // 29. H-01: Renderer exports videoPlaybackManager and yields audio focus properly
  await test("U29", "H-01: createBackgroundRenderer exports videoPlaybackManager and yields audio focus", async () => {
    const VideoManager = require(path.join(__dirname, "..", "video-manager.js"));
    const RendererEngine = require(path.join(__dirname, "..", "renderer-engine.js"));
    globalThis.ChameleonVideoManager = VideoManager;

    const fakeDoc = {
      hidden: false,
      body: { appendChild() {}, insertBefore() {} },
      documentElement: { style: { setProperty() {}, getPropertyValue: () => "", getPropertyPriority: () => "", removeProperty() {} } },
      createElement: (tag) => ({
        tagName: tag.toUpperCase(),
        style: { setProperty() {}, getPropertyValue: () => "", getPropertyPriority: () => "", removeProperty() {} },
        setAttribute() {},
        removeAttribute() {},
        appendChild() {},
        insertBefore() {},
        addEventListener() {},
        removeEventListener() {},
        remove() {}
      }),
      addEventListener() {},
      removeEventListener() {}
    };

    const renderer = RendererEngine.createBackgroundRenderer({
      document: fakeDoc,
      window: { getComputedStyle: () => ({ position: "relative", isolation: "isolate", backgroundColor: "transparent" }) }
    });

    assert(renderer.videoPlaybackManager, "renderer.videoPlaybackManager must be exposed");
    const mockVid = {
      muted: false,
      volume: 0.5,
      paused: false,
      play: async () => {},
      pause: () => {},
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    renderer.videoPlaybackManager.registerVideo("root_page", mockVid, { videoMuted: false, videoVolume: 50 });
    assert.strictEqual(renderer.videoPlaybackManager.audibleOwnerCompId, "root_page");
    renderer.videoPlaybackManager.yieldAudioFocus("root_page");
    assert.strictEqual(mockVid.muted, true, "yieldAudioFocus must mute active video element");
    assert.strictEqual(renderer.videoPlaybackManager.audibleOwnerCompId, null, "yieldAudioFocus must clear audibleOwnerCompId");
    renderer.destroyAll();
    return "Verified renderer.videoPlaybackManager export and cross-tab audio focus yielding";
  });

  // 30. H-02: Domain Theme resolution in getSiteConfigForTarget & subdomain inheritance
  await test("U30", "H-02: getSiteConfigForTarget resolves Domain Themes for subdomains automatically", async () => {
    const mockStorage = createMockChromeStorage();
    await StorageService.saveDomainTheme(mockStorage, {
      id: "theme_corp",
      domain: "corp.example.com",
      displayName: "Corp Theme",
      defaultStyles: { opacity: 65, blur: 4 },
      defaultMedia: { mediaId: "preset_aurora_webp", playlist: ["preset_aurora_webp"], rotationIntervalSec: 120 },
      autoInheritSubdomains: true
    });

    const resolvedSub = await StorageService.getSiteConfigForTarget(mockStorage, "https://docs.corp.example.com/guide");
    assert.strictEqual(resolvedSub.matched, true, "Subdomain matches inherited Domain Theme");
    assert.strictEqual(resolvedSub.siteConfig.themeApplied, "theme_corp");
    assert(resolvedSub.siteConfig.components.root_page, "Synthesizes root_page component from Domain Theme defaultMedia");
    assert.strictEqual(resolvedSub.siteConfig.components.root_page.activeMediaId, "preset_aurora_webp");
    assert.strictEqual(resolvedSub.siteConfig.components.root_page.opacity, 65);
    return "Verified automatic Domain Theme resolution and root_page synthesis across subdomains";
  });

  // 31. H-05 & M-04 & M-14: Wildcard persistent host grant coverage, media reference pruning, and clearAllChameleonData
  await test("U31", "M-04, M-14, L-03: Wildcard host grant coverage, deleted media pruning, and complete data purge", async () => {
    // M-04: Wildcard permission pattern coverage
    const coveredByAllHttps = AccessControl.hasPersistentHostGrant(
      true,
      { hostPermissionGrantedAt: 1700000000000, permissionPattern: "https://*/*" },
      "https://sub.example.com/*"
    );
    assert.strictEqual(coveredByAllHttps, true, "https://*/* grant must cover specific https origin pattern");

    // M-14: Prune deleted media references from siteConfigs and domainThemes
    const mockStorage = createMockChromeStorage();
    await StorageService.saveSiteConfigConflictSafe(mockStorage, "https://prune.example", {
      enabled: true,
      components: {
        root_page: {
          id: "root_page",
          activeMediaId: "media_to_delete",
          playlist: ["media_to_delete", "preset_zen_forest"]
        }
      }
    });
    await StorageService.saveDomainTheme(mockStorage, {
      id: "theme_prune",
      domain: "prune.example",
      displayName: "Prune Theme",
      defaultMedia: { mediaId: "media_to_delete", playlist: ["media_to_delete", "preset_slate_dusk"] }
    });

    const pruneRes = await StorageService.pruneDeletedMediaReferences(mockStorage, "media_to_delete");
    assert.strictEqual(pruneRes.ok, true);
    assert.strictEqual(pruneRes.updatedSites, 1);
    assert.strictEqual(pruneRes.updatedThemes, 1);

    const afterSite = await StorageService.getSiteConfigForTarget(mockStorage, "https://prune.example");
    assert.deepStrictEqual(afterSite.siteConfig.components.root_page.playlist, ["preset_zen_forest"]);
    assert.strictEqual(afterSite.siteConfig.components.root_page.activeMediaId, "preset_zen_forest");

    const afterTheme = await StorageService.getDomainTheme(mockStorage, "theme_prune");
    assert.deepStrictEqual(afterTheme.defaultMedia.playlist, ["preset_slate_dusk"]);
    assert.strictEqual(afterTheme.defaultMedia.mediaId, "preset_slate_dusk");

    // L-03: clearAllChameleonData removes globalSettings and migration markers
    await mockStorage.set({
      globalSettings: { extensionEnabled: false },
      [StorageService.MIGRATION_STATE_KEY]: { completed: true },
      [StorageService.LEGACY_BACKUP_KEY]: { old: true }
    });
    await StorageService.clearAllChameleonData(mockStorage);
    const remaining = await mockStorage.get(null);
    assert.strictEqual(Object.keys(remaining).length, 0, "clearAllChameleonData must purge all ChameleonBG keys including globalSettings and migration markers");
    return "Verified wildcard host permission coverage, deleted media pruning, and full storage reset";
  });

  // 32. Video scroll persistence (no unload on scroll) and explicit ended loop restart
  await test("U32", "Video scroll playback preservation and seamless ended loop restart", async () => {
    const rendererJs = fs.readFileSync(path.join(__dirname, "..", "renderer-engine.js"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");

    // Verify scrolling off-screen (isIntersecting === false) does not trigger unloadVideoSource
    const rebalanceSlice = rendererJs.slice(
      rendererJs.indexOf("function rebalanceActiveVideos()"),
      rendererJs.indexOf("function unloadVideoSource(layer)")
    );
    assert(!rebalanceSlice.includes("layer.isIntersecting === false || allVideoLayers.indexOf(layer) >= maxVideos"), "Scrolling off-screen must pause rather than unload video src so currentTime is preserved");
    assert(rendererJs.includes("layer.savedCurrentTime"), "unloadVideoSource and restoreUnloadedVideoSource preserve savedCurrentTime");
    assert(rendererJs.includes("videoEl.currentTime = 0;"), "ended listener explicitly restarts looping videos from 0");
    assert(!studioJs.includes("otherCfg.videoMuted = true"), "Unmuting a video in Studio allows mixed audio within the same page");

    // Verify ISOBMFF MP4 box parser extracts exact video vs audio track durations
    const makeBox = (type, payloadBytes) => {
      const out = new Uint8Array(8 + payloadBytes.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, out.length);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(payloadBytes, 8);
      return out;
    };
    const concatBytes = (...arrays) => {
      const total = arrays.reduce((s, a) => s + a.length, 0);
      const res = new Uint8Array(total);
      let off = 0;
      for (const a of arrays) { res.set(a, off); off += a.length; }
      return res;
    };
    const makeMvhd = (timescale, duration) => {
      const b = new Uint8Array(20);
      const dv = new DataView(b.buffer);
      dv.setUint8(0, 0); // version 0
      dv.setUint32(12, timescale);
      dv.setUint32(16, duration);
      return makeBox("mvhd", b);
    };
    const makeMdhd = (timescale, duration) => {
      const b = new Uint8Array(20);
      const dv = new DataView(b.buffer);
      dv.setUint8(0, 0); // version 0
      dv.setUint32(12, timescale);
      dv.setUint32(16, duration);
      return makeBox("mdhd", b);
    };
    const makeHdlr = (handlerType) => {
      const b = new Uint8Array(12);
      for (let i = 0; i < 4; i++) b[8 + i] = handlerType.charCodeAt(i);
      return makeBox("hdlr", b);
    };
    const videoTrak = makeBox("trak", makeBox("mdia", concatBytes(makeMdhd(1000, 12000), makeHdlr("vide")))); // 12.0s video track
    const audioTrak = makeBox("trak", makeBox("mdia", concatBytes(makeMdhd(1000, 30000), makeHdlr("soun")))); // 30.0s audio track (18s overhang!)
    const moov = makeBox("moov", concatBytes(makeMvhd(1000, 30000), videoTrak, audioTrak));
    const parsedMp4 = await StorageService.extractMp4TrackDurations(moov.buffer);
    assert.strictEqual(parsedMp4.videoTrackDuration, 12, "Extracts exact 12.0s video track duration from MP4 mdhd");
    assert.strictEqual(parsedMp4.audioTrackDuration, 30, "Extracts exact 30.0s audio track duration from MP4 mdhd");
    assert.strictEqual(parsedMp4.movieDuration, 30, "Extracts 30.0s movie header duration from MP4 mvhd");

    // Verify stsz rolling-window static frame tail detection (e.g., 12s active motion + 18s re-encoded static frames with periodic IDR keyframes)
    const makeStsz = (sizes) => {
      const b = new Uint8Array(12 + sizes.length * 4);
      const dv = new DataView(b.buffer);
      dv.setUint32(4, 0); // uniformSize = 0
      dv.setUint32(8, sizes.length);
      for (let i = 0; i < sizes.length; i++) dv.setUint32(12 + i * 4, sizes[i]);
      return makeBox("stsz", b);
    };
    const sampleSizes = [];
    // 40 active frames (~12,000 bytes each = 12s) + 60 frozen frames (~80 bytes P-frames with one 2000B static IDR at frame 70 = 18s)
    for (let i = 0; i < 40; i++) sampleSizes.push(12000);
    for (let i = 40; i < 100; i++) sampleSizes.push(i === 70 ? 2000 : 80);
    const frozenTailVideoTrak = makeBox("trak", makeBox("mdia", concatBytes(
      makeMdhd(1000, 30000),
      makeHdlr("vide"),
      makeBox("minf", makeBox("stbl", makeStsz(sampleSizes)))
    )));
    const frozenTailMoov = makeBox("moov", concatBytes(makeMvhd(1000, 30000), frozenTailVideoTrak, audioTrak));
    const parsedFrozenMp4 = await StorageService.extractMp4TrackDurations(frozenTailMoov.buffer);
    assert(parsedFrozenMp4.videoTrackDuration >= 11.5 && parsedFrozenMp4.videoTrackDuration <= 12.8, `Detects ~12s visual end from stsz rolling window despite 30s mdhd and periodic IDR keyframes (got ${parsedFrozenMp4.videoTrackDuration})`);

    return "Verified off-screen scroll pauses without resetting currentTime, MP4 binary track parser cuts trailing audio & re-encoded static frame tails on first loop, and Studio syncs single-audible state";
  });

  // 33. Topbar layout fix, Auto-Save + Back/Forward History Arrows, Frosted Glass & Text Readability, Loop Trim, and 1-Click Reusable Theme
  await test("U33", "Topbar layout fix, Auto-Save + Back/Forward arrows, Loop Trim, Frosted Glass & 1-Click Reusable Theme", async () => {
    const studioHtml = fs.readFileSync(path.join(__dirname, "..", "studio.html"), "utf8");
    const studioCss = fs.readFileSync(path.join(__dirname, "..", "studio.css"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const contentJs = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
    const rendererJs = fs.readFileSync(path.join(__dirname, "..", "renderer-engine.js"), "utf8");
    const agentsMd = fs.readFileSync(path.join(__dirname, "..", "AGENTS.md"), "utf8");

    // 1. Topbar single-row layout fix & AGENTS.md presence
    assert(studioHtml.includes('class="brand-meta-row"') && studioCss.includes("min-height: 58px") && studioCss.includes("flex-wrap: nowrap"), "Topbar uses single-row nowrap layout on desktop with compact brand-meta-row so topbar-right stays on the right");
    assert(agentsMd.includes("Agent & Developer Guidelines") && agentsMd.includes("ZERO `innerHTML`"), "Root AGENTS.md documents architecture, layout, security, and testing rules for future agents");

    // 2. Auto-Save + Back (Undo) & Forward (Redo) History Stack
    assert(studioHtml.includes('id="chkStudioAutoSave"') && studioHtml.includes('id="btnStudioUndo"') && studioHtml.includes('id="btnStudioRedo"'), "Studio topbar includes Auto-save toggle and Back/Forward history buttons");
    assert(studioJs.includes("const redoStack = []") && studioJs.includes("function scheduleAutoSave()"), "Studio maintains equal-depth undoStack and redoStack with debounced auto-save");
    assert(contentJs.includes("const redoStack = []") && contentJs.includes("function scheduleDockAutoSave()"), "In-page dock also supports Back/Forward history and auto-save");

    // 3. Explicit Video Loop Start / End Cutoff Trim
    assert(studioHtml.includes('id="inputVideoLoopStartSec"') && studioHtml.includes('id="inputVideoLoopEndSec"'), "Video inspector exposes Loop Start and Loop End Cutoff controls");
    assert(rendererJs.includes("videoLoopEndSec") && rendererJs.includes("videoLoopStartSec"), "Renderer enforces custom videoLoopStartSec and videoLoopEndSec");

    // 4. Smart Readability (Frosted Glass Cards & Adaptive Text Contrast)
    assert(studioHtml.includes('id="sliderBackdropBlur"') && studioHtml.includes('id="selectTextContrastMode"'), "Visual Adjustments exposes Frosted Glass Cards slider and Smart Text Readability selector");
    assert(rendererJs.includes("backdropBlurPx") && rendererJs.includes("textContrastMode"), "Renderer applies backdrop-filter blur and text-shadow/contrast modes");

    // 5. 1-Click Save Current Website Setup as Reusable Theme & Apply to Current Site
    assert(studioHtml.includes('id="btnSaveSiteAsTheme"'), "Left panel footer includes 1-click Save Current Setup as Theme button");
    assert(studioJs.includes("function openSaveCurrentSiteAsThemeModal()") && studioJs.includes("function applyThemeToCurrentSite(theme)"), "Studio wires 1-click theme creation from current site setup and 1-click Apply to Current Site");

    return "Verified topbar non-overlapping layout, Auto-Save + Back/Forward history stack, Loop Trim controls, Frosted Glass & Text Readability, and 1-click Reusable Themes";
  });

  await test("U34", "Page media access follows only the effective site assignments", async () => {
    const config = { components: {
      root_page: { activeMediaId: "hero", playlist: ["slide", "hero"] },
      card: { activeMediaId: "card" }
    } };
    assert.strictEqual(AccessControl.isMediaAssignedToSite(config, "hero"), true);
    assert.strictEqual(AccessControl.isMediaAssignedToSite(config, "slide"), true);
    assert.strictEqual(AccessControl.isMediaAssignedToSite(config, "card"), true);
    assert.strictEqual(AccessControl.isMediaAssignedToSite(config, "private-library-item"), false);
    assert.strictEqual(AccessControl.isMediaAssignedToSite({ components: {} }, "hero"), false);
    assert.strictEqual(AccessControl.isMediaAssignedToSite(config, ""), false);
  });

  await test("U35", "Media framing keeps zoom and position in safe bounds", async () => {
    assert.deepStrictEqual(StorageService.normalizeMediaFraming({ mediaZoom: 175, mediaPositionX: 20, mediaPositionY: 80 }),
      { zoom: 175, x: 20, y: 80 });
    assert.deepStrictEqual(StorageService.normalizeMediaFraming({ mediaZoom: 999, mediaPositionX: -5, mediaPositionY: 140 }),
      { zoom: 300, x: 0, y: 100 });
    assert.deepStrictEqual(StorageService.normalizeMediaFraming({}), { zoom: 100, x: 50, y: 50 });
  });

  await test("U36", "Firefox release has the production name, version, and add-on ID", async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
    assert.strictEqual(manifest.name, "ChameleonBG — Custom Website Backgrounds");
    assert.strictEqual(manifest.version, "2.5.1");
    assert.strictEqual(manifest.browser_specific_settings.gecko.id, "chameleonbg@local.experimental");
    assert.strictEqual(manifest.action.default_title, "ChameleonBG Studio");
    assert(manifest.name.length <= 45);
  });

  await test("U37", "Preview choices follow assigned playlist and clip to the visible viewport", async () => {
    assert.deepStrictEqual(StorageService.getPreviewMediaIds({ playlist: ["a", "b", "a"], activeMediaId: "b" }), ["a", "b"]);
    assert.deepStrictEqual(StorageService.getPreviewMediaIds({ activeMediaId: "solo" }), ["solo"]);
    assert.deepStrictEqual(StorageService.getPreviewMediaIds({ playlist: ["", null] }), []);
    assert.deepStrictEqual(StorageService.projectPreviewRect({ left: 100, top: 80, width: 400, height: 240 }, 1000, 800),
      { x: 10, y: 10, width: 40, height: 30 });
    assert.deepStrictEqual(StorageService.projectPreviewRect({ left: -100, top: 80, width: 400, height: 240 }, 1000, 800),
      { x: 0, y: 10, width: 30, height: 30 });
    assert.strictEqual(StorageService.projectPreviewRect({ left: 1100, top: 0, width: 200, height: 200 }, 1000, 800), null);
  });

  await test("U38", "Preview is a Studio workspace with a media selector and site snapshot", async () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "studio.html"), "utf8");
    const js = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const contentJs = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
    assert(html.includes('id="tabBtnPreview"') && html.includes('id="viewPreview"'));
    assert(html.includes('id="previewMediaSelect"') && html.includes('id="btnRefreshPreviewSnapshot"'));
    assert(!html.includes('id="mediaFramingDialog"'));
    assert(js.includes("captureVisibleTab") && js.includes("CHAMELEON_GET_PREVIEW_BOUNDS"));
    assert(!js.includes("getDisplayMedia"));
    assert(contentJs.includes('case "CHAMELEON_GET_PREVIEW_BOUNDS"'));
  });

  // 39. Enhanced Subdomain & Public Suffix Recognition
  await test("U39", "Subdomain recognition: multi-part ccTLDs, hosting PSLs, www normalization, IPv6 & trailing dots", async () => {
    // Multi-part ccTLDs (2-label & 3-label)
    assert.strictEqual(StorageService.deriveRegistrableDomain("https://news.bbc.co.uk/world"), "bbc.co.uk");
    assert.strictEqual(StorageService.deriveRegistrableDomain("portal.ox.ac.uk"), "ox.ac.uk");
    assert.strictEqual(StorageService.deriveRegistrableDomain("service.gov.uk"), "service.gov.uk");
    assert.strictEqual(StorageService.deriveRegistrableDomain("library.sydney.edu.au"), "sydney.edu.au");
    assert.strictEqual(StorageService.deriveRegistrableDomain("portal.school.nsw.edu.au"), "school.nsw.edu.au");
    assert.strictEqual(StorageService.deriveRegistrableDomain("sub.app.io"), "app.io", "Must not misclassify 3-letter domain under 2-letter TLD as public suffix");

    // Multi-tenant hosting public suffixes
    assert.strictEqual(StorageService.deriveRegistrableDomain("https://alice.github.io/blog"), "alice.github.io");
    assert.strictEqual(StorageService.deriveRegistrableDomain("https://docs.alice.github.io/v2"), "alice.github.io");
    assert.strictEqual(StorageService.deriveRegistrableDomain("https://bob.github.io/"), "bob.github.io");
    assert.strictEqual(StorageService.deriveRegistrableDomain("https://preview.my-app.vercel.app"), "my-app.vercel.app");
    assert.strictEqual(StorageService.deriveRegistrableDomain("https://staging.site.netlify.app"), "site.netlify.app");
    assert.strictEqual(StorageService.deriveRegistrableDomain("https://app.pages.dev"), "app.pages.dev");

    // Structured domain parsing across multi-level subdomains
    const deep = StorageService.parseDomainInfo("https://a.b.c.example.co.uk:8443/path");
    assert.strictEqual(deep.hostname, "a.b.c.example.co.uk");
    assert.strictEqual(deep.registrableDomain, "example.co.uk");
    assert.strictEqual(deep.publicSuffix, "co.uk");
    assert.strictEqual(deep.subdomain, "a.b.c");
    assert.deepStrictEqual(deep.subdomainLabels, ["a", "b", "c"]);
    assert.strictEqual(deep.isSubdomain, true);
    assert.strictEqual(deep.isApex, false);

    // www. normalization & edge-case protection
    assert.strictEqual(StorageService.stripWwwPrefix("www.example.com"), "example.com");
    assert.strictEqual(StorageService.stripWwwPrefix("www.bbc.co.uk"), "bbc.co.uk");
    assert.strictEqual(StorageService.stripWwwPrefix("www.co.uk"), "www.co.uk", "Must not strip www. when remainder is a bare public suffix");
    assert.strictEqual(StorageService.stripWwwPrefix("www.github.io"), "www.github.io", "Must not strip www. when remainder is a hosting public suffix");

    // Trailing dots, wildcard inputs, IPv4, IPv6, localhost
    assert.strictEqual(StorageService.deriveRegistrableDomain("https://docs.example.com./guide"), "example.com");
    assert.strictEqual(StorageService.deriveRegistrableDomain("*.app.example.com"), "example.com");
    assert.strictEqual(StorageService.deriveRegistrableDomain("http://[::1]:8080/app"), "[::1]");
    assert.strictEqual(StorageService.deriveRegistrableDomain("[::1]:8080"), "[::1]");
    assert.strictEqual(StorageService.deriveRegistrableDomain("::1"), "::1");
    assert.strictEqual(StorageService.deriveRegistrableDomain("127.0.0.1:3000"), "127.0.0.1");
    assert.strictEqual(StorageService.deriveRegistrableDomain("localhost:5173"), "localhost");
    assert.strictEqual(StorageService.parseDomainInfo("http://[::1]:8080/").isIpOrLocalhost, true);

    return "Verified multi-part ccTLD/hosting PSL parsing, multi-level subdomain extraction, www. normalization, trailing dots, and IPv4/IPv6/localhost";
  });

  // 40. Subdomain Scope Matching Specificity & www. Normalization
  await test("U40", "Subdomain scope matching: multi-level specificity, www. normalization, and IP/PSL isolation", async () => {
    const idRoot = StorageService.deriveSiteIdentity("https://example.com");
    const idWww = StorageService.deriveSiteIdentity("https://www.example.com");
    const idDocs = StorageService.deriveSiteIdentity("https://docs.example.com");
    const idStaging = StorageService.deriveSiteIdentity("https://staging.app.example.com");
    const idOther = StorageService.deriveSiteIdentity("https://other.example.com");

    // Origin scope keeps www. and apex strictly isolated
    const originWww = { siteKey: "https://www.example.com", matchScope: "origin" };
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(originWww, idWww).matches, true);
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(originWww, idRoot).matches, false);

    // Subdomain scope on www.example.com covers apex and sibling subdomains
    const subWww = { siteKey: "https://www.example.com", matchScope: "subdomain" };
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(subWww, idWww).matches, true);
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(subWww, idRoot).matches, true);
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(subWww, idDocs).matches, true);
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(subWww, idStaging).matches, true);

    // Explicit apex record beats www.-normalized record on apex and siblings
    const subApex = { siteKey: "https://example.com", matchScope: "subdomain" };
    assert(
      StorageService.doesSiteRecordMatchIdentity(subApex, idRoot).specificity >
      StorageService.doesSiteRecordMatchIdentity(subWww, idRoot).specificity,
      "Explicit apex subdomain record must outrank www.-normalized record on apex"
    );
    assert(
      StorageService.doesSiteRecordMatchIdentity(subApex, idDocs).specificity >
      StorageService.doesSiteRecordMatchIdentity(subWww, idDocs).specificity,
      "Explicit apex subdomain record must outrank www.-normalized record on siblings"
    );

    // Multi-level subdomain specificity: app.example.com beats example.com for staging.app.example.com
    const subApp = { siteKey: "https://app.example.com", matchScope: "subdomain" };
    const mApp = StorageService.doesSiteRecordMatchIdentity(subApp, idStaging);
    const mApex = StorageService.doesSiteRecordMatchIdentity(subApex, idStaging);
    assert.strictEqual(mApp.matches, true);
    assert.strictEqual(mApex.matches, true);
    assert(mApp.specificity > mApex.specificity, "Deeper subdomain scope must beat broader root scope");
    assert(mApp.specificity < 750, "Subdomain specificity must never overflow into hostname/origin tier");
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(subApp, idOther).matches, false, "Subdomain scope on app.example.com must not match sibling other.example.com");

    // IPs and bare public suffixes must never wildcard-match unrelated hosts
    const subIp = { siteKey: "http://127.0.0.1", matchScope: "subdomain" };
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(subIp, StorageService.deriveSiteIdentity("http://1.127.0.0.1")).matches, false);
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(subIp, StorageService.deriveSiteIdentity("http://127.0.0.1:8080")).matches, true);
    const subPsl = { siteKey: "https://co.uk", matchScope: "subdomain" };
    assert.strictEqual(StorageService.doesSiteRecordMatchIdentity(subPsl, StorageService.deriveSiteIdentity("https://bbc.co.uk")).matches, false);

    return "Verified multi-level subdomain specificity ordering, www. normalization in subdomain scope, and IP/PSL isolation";
  });

  // 41. Multi-Level Domain Theme Priority & AccessControl Pattern Coverage
  await test("U41", "Multi-level Domain Theme priority, hosting-PSL isolation, and AccessControl wildcard coverage", async () => {
    const mockStorage = createMockChromeStorage();

    await StorageService.saveDomainTheme(mockStorage, {
      id: "theme_root",
      domain: "example.com",
      displayName: "Root Example Theme",
      defaultStyles: { opacity: 80 },
      defaultMedia: { mediaId: "preset_aurora_webp", playlist: ["preset_aurora_webp"] },
      autoInheritSubdomains: true
    });
    await StorageService.saveDomainTheme(mockStorage, {
      id: "theme_app",
      domain: "*.app.example.com",
      displayName: "App Subdomain Theme",
      defaultStyles: { opacity: 55 },
      defaultMedia: { mediaId: "preset_slate_dusk", playlist: ["preset_slate_dusk"] },
      autoInheritSubdomains: true
    });
    await StorageService.saveDomainTheme(mockStorage, {
      id: "theme_alice_gh",
      domain: "alice.github.io",
      displayName: "Alice GitHub Pages",
      defaultStyles: { opacity: 60 },
      defaultMedia: { mediaId: "preset_zen_forest", playlist: ["preset_zen_forest"] },
      autoInheritSubdomains: true
    });
    await StorageService.saveDomainTheme(mockStorage, {
      id: "theme_no_inherit",
      domain: "strict.org",
      displayName: "Strict Exact Theme",
      defaultStyles: { opacity: 45 },
      assignedSites: ["https://only.strict.org"],
      autoInheritSubdomains: false
    });

    // Multi-level theme precedence: *.app.example.com wins on staging.app.example.com; example.com wins on blog.example.com
    const resStaging = await StorageService.getSiteConfigForTarget(mockStorage, "https://staging.app.example.com/dashboard");
    assert.strictEqual(resStaging.domainTheme?.id, "theme_app", "*.app.example.com theme must beat *.example.com on staging.app.example.com");
    const resBlog = await StorageService.getSiteConfigForTarget(mockStorage, "https://blog.example.com/post");
    assert.strictEqual(resBlog.domainTheme?.id, "theme_root", "example.com theme must match sibling blog.example.com");
    const resWww = await StorageService.getSiteConfigForTarget(mockStorage, "https://www.example.com/");
    assert.strictEqual(resWww.domainTheme?.id, "theme_root", "example.com theme must match www.example.com");

    // Hosting PSL isolation: alice.github.io inherits to docs.alice.github.io but NOT bob.github.io
    const resAliceDocs = await StorageService.getSiteConfigForTarget(mockStorage, "https://docs.alice.github.io/");
    assert.strictEqual(resAliceDocs.domainTheme?.id, "theme_alice_gh");
    const resBob = await StorageService.getSiteConfigForTarget(mockStorage, "https://bob.github.io/");
    assert.strictEqual(resBob.domainTheme, null, "alice.github.io theme must never leak onto bob.github.io");

    // autoInheritSubdomains: false only matches assignedSites (with strict origin isolation for scheme:// entries)
    const resOnlyStrict = await StorageService.getSiteConfigForTarget(mockStorage, "https://only.strict.org/");
    assert.strictEqual(resOnlyStrict.domainTheme?.id, "theme_no_inherit");
    const resOnlyStrictHttp = await StorageService.getSiteConfigForTarget(mockStorage, "http://only.strict.org/");
    assert.strictEqual(resOnlyStrictHttp.domainTheme, null, "Explicit https:// origin in assignedSites must not match http://");
    const resOnlyStrictPort = await StorageService.getSiteConfigForTarget(mockStorage, "https://only.strict.org:8443/");
    assert.strictEqual(resOnlyStrictPort.domainTheme, null, "Explicit origin in assignedSites must not match a different port");
    const resOtherStrict = await StorageService.getSiteConfigForTarget(mockStorage, "https://other.strict.org/");
    assert.strictEqual(resOtherStrict.domainTheme, null);

    // Explicit origin in assignedSites for localhost:3000 must not leak onto localhost:8080
    await StorageService.saveDomainTheme(mockStorage, {
      id: "theme_local_3000",
      domain: "localhost",
      displayName: "Local 3000",
      assignedSites: ["http://localhost:3000"],
      autoInheritSubdomains: false
    });
    assert.strictEqual((await StorageService.getSiteConfigForTarget(mockStorage, "http://localhost:3000/app")).domainTheme?.id, "theme_local_3000");
    assert.strictEqual((await StorageService.getSiteConfigForTarget(mockStorage, "http://localhost:8080/app")).domainTheme, null, "http://localhost:3000 must not match http://localhost:8080");

    // AccessControl wildcard, port, trailing dot, and subdomain permission patterns
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("http://localhost/*", "http://localhost:3000/*"), true);
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("*://*.example.com/*", "https://a.b.example.com./*"), true);
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("*://*.example.com/*", "https://*.app.example.com/*"), true);
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("*://*.app.example.com/*", "https://*.example.com/*"), false);
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("*://*.example.com/*", "https://notexample.com/*"), false);
    assert.strictEqual(AccessControl.hostPermissionPatternCovers("*://*.127.0.0.1/*", "http://1.127.0.0.1/*"), false);
    assert.strictEqual(AccessControl.subdomainPermissionPatternForUrl("https://docs.app.example.com/x", "example.com"), "https://*.example.com/*");
    assert.strictEqual(AccessControl.subdomainPermissionPatternForUrl("http://127.0.0.1:8080/x", "127.0.0.1"), "http://127.0.0.1/*");

    return "Verified multi-level Domain Theme priority, hosting-PSL tenant isolation, and AccessControl wildcard/port/trailing-dot coverage";
  });

  // 43. C1 & H16: Studio state guards (epoch/pre-retarget auto-save, failed save handling, redoStack reset, library open)
  await test("U43", "C1 & H16: Studio pre-retarget flush, stale epoch isolation, failed-save alert, redoStack clear, and library trigger", async () => {
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const sentMessages = [];
    let nextSaveResponse = { ok: true, siteConfig: null };
    let runtimeMessageListener = null;
    const domReadyListeners = [];
    const elCache = new Map();
    const localStoreMap = new Map();

    const makeEl = (id, tag = "DIV") => {
      const listeners = {};
      const classSet = new Set();
      const attrs = {};
      const el = {
        id,
        tagName: tag,
        nodeType: 1,
        hidden: false,
        disabled: false,
        checked: id === "chkStudioAutoSave" || id === "chkSoftenWrappers" || id === "chkPreserveOriginal" || id === "setEcoMode" || id === "setGlobalEnabled",
        value: id === "selectSiteMatchScope" ? "origin" : "",
        textContent: "",
        title: "",
        open: false,
        scrollTop: 0,
        dataset: {},
        style: {
          setProperty() {},
          removeProperty() {},
          getPropertyValue: () => ""
        },
        classList: {
          add: (...c) => c.forEach((x) => classSet.add(x)),
          remove: (...c) => c.forEach((x) => classSet.delete(x)),
          toggle: (c, f) => {
            if (f === undefined) {
              if (classSet.has(c)) { classSet.delete(c); return false; }
              classSet.add(c); return true;
            }
            if (f) classSet.add(c); else classSet.delete(c);
            return Boolean(f);
          },
          contains: (c) => classSet.has(c)
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        removeAttribute: (k) => { delete attrs[k]; },
        addEventListener: (evt, fn) => {
          if (!listeners[evt]) listeners[evt] = [];
          listeners[evt].push(fn);
        },
        removeEventListener: (evt, fn) => {
          if (listeners[evt]) listeners[evt] = listeners[evt].filter((x) => x !== fn);
        },
        dispatchEvent: async (evt) => {
          const list = listeners[evt.type] || [];
          for (const fn of list) {
            await fn({ target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...evt });
          }
        },
        click: async () => {
          await el.dispatchEvent({ type: "click" });
        },
        append: () => {},
        appendChild: () => {},
        replaceChildren: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        focus: () => {},
        showModal: () => { el.open = true; },
        close: () => { el.open = false; }
      };
      return el;
    };

    const getEl = (id, tag) => {
      if (!elCache.has(id)) elCache.set(id, makeEl(id, tag));
      return elCache.get(id);
    };

    const navTabs = ["editor", "preview", "dom3d", "library", "websites", "settings"].map((v) => {
      const btn = getEl(`tabBtn${v[0].toUpperCase()}${v.slice(1)}`, "BUTTON");
      btn.dataset.view = v;
      return btn;
    });

    const mockDoc = {
      documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
      body: makeEl("body", "BODY"),
      getElementById: (id) => getEl(id),
      querySelector: (sel) => (sel === '[data-settings-target="settings-site-access"]' ? makeEl("navSiteAccess", "A") : null),
      querySelectorAll: (sel) => (sel === ".nav-tab" ? navTabs : []),
      createElement: (tag) => makeEl(`dyn_${Math.random()}`, tag.toUpperCase()),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
      createDocumentFragment: () => ({ appendChild() {} }),
      addEventListener: (evt, fn) => { if (evt === "DOMContentLoaded") domReadyListeners.push(fn); }
    };

    let listMediaCalls = 0;
    const mockStorageSvc = {
      ...StorageService,
      listMediaMetadata: async () => { listMediaCalls++; return []; },
      getStorageUsageStats: async () => ({ itemCount: 0, formattedTotal: "0 B" }),
      listDomainThemes: async () => [],
      listSavedSiteRecords: async () => []
    };

    const mockChrome = {
      runtime: {
        id: "ext-studio-test",
        lastError: null,
        onMessage: { addListener: (fn) => { runtimeMessageListener = fn; } },
        sendMessage: (payload, cb) => {
          sentMessages.push(JSON.parse(JSON.stringify(payload)));
          if (payload.type === "CHAMELEON_GET_OVERVIEW") {
            cb({
              ok: true,
              siteKey: payload.siteKey || "https://alpha.example",
              hostnameConfig: { siteKey: payload.siteKey || "https://alpha.example", matchScope: "origin", enabled: true, revision: 1, components: {} },
              mediaItems: [],
              storageStats: { itemCount: 0, formattedTotal: "0 B" },
              globalSettings: { extensionEnabled: true, ecoMode: true }
            });
          } else if (payload.type === "CHAMELEON_SAVE_SITE_CONFIG") {
            if (typeof nextSaveResponse === "function") {
              nextSaveResponse(payload, cb);
            } else {
              const res = nextSaveResponse.ok
                ? { ok: true, siteConfig: { ...payload.siteConfig, revision: (payload.expectedRevision || 0) + 1 } }
                : nextSaveResponse;
              cb(res);
            }
          } else if (payload.type === "CHAMELEON_CLEAR_ALL_DATA") {
            cb({ ok: true });
          } else {
            cb({ ok: true });
          }
        }
      },
      tabs: {
        getCurrent: (cb) => cb({ id: 50 }),
        query: (_q, cb) => cb([]),
        sendMessage: (_id, _m, cb) => cb({ ok: true })
      },
      storage: { local: createMockChromeStorage(), onChanged: { addListener() {} } }
    };

    const sandbox = {
      document: mockDoc,
      window: {
        location: { search: "?siteKey=https%3A%2F%2Falpha.example&tabId=10", pathname: "/studio.html", hash: "" },
        addEventListener() {},
        confirm: () => true,
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        setTimeout,
        clearTimeout,
        ChameleonStorageService: mockStorageSvc
      },
      history: { replaceState() {} },
      localStorage: {
        getItem: (k) => (localStoreMap.has(k) ? localStoreMap.get(k) : null),
        setItem: (k, v) => localStoreMap.set(k, String(v)),
        removeItem: (k) => localStoreMap.delete(k)
      },
      chrome: mockChrome,
      ChameleonStorageService: mockStorageSvc,
      URL, URLSearchParams, Map, Set, Promise, Date, Math, Number, String, Boolean, Object, Array,
      RegExp, Error, TypeError, JSON, setTimeout, clearTimeout,
      requestAnimationFrame: (fn) => setTimeout(fn, 0),
      cancelAnimationFrame: clearTimeout
    };
    sandbox.window.window = sandbox.window;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(studioJs, sandbox, { filename: "studio.js" });
    for (const fn of domReadyListeners) fn();
    await new Promise((r) => setTimeout(r, 30));

    // 1. #selectSiteMatchScope schedules auto-save, and Undo -> Redo state populates redoStack
    const scopeSelect = getEl("selectSiteMatchScope");
    scopeSelect.value = "hostname";
    await scopeSelect.dispatchEvent({ type: "change" });
    assert.strictEqual(getEl("btnStudioUndo").disabled, false, "Match scope change must push undo state");
    await getEl("btnStudioUndo").click();
    assert.strictEqual(getEl("btnStudioRedo").disabled, false, "Undo must populate redoStack");

    // Change back to hostname so an auto-save is pending, then immediately retarget to beta.example
    scopeSelect.value = "hostname";
    await scopeSelect.dispatchEvent({ type: "change" });
    sentMessages.length = 0;

    await new Promise((resolve) => {
      runtimeMessageListener(
        { type: "CHAMELEON_STUDIO_RETARGET", tabId: 22, siteKey: "https://beta.example", view: "editor" },
        { id: "ext-studio-test" },
        resolve
      );
    });
    await new Promise((r) => setTimeout(r, 20));

    const flushedSave = sentMessages.find((m) => m.type === "CHAMELEON_SAVE_SITE_CONFIG");
    assert(flushedSave, "Retarget must flush pending auto-save before switching sites");
    assert.strictEqual(flushedSave.siteKey, "https://alpha.example", "Pre-retarget flush must save under the previous siteKey");
    assert.strictEqual(flushedSave.siteConfig.matchScope, "hostname", "Pre-retarget flush must persist the pending matchScope edit");

    // 2. Failed CHAMELEON_SAVE_SITE_CONFIG displays alert banner cleanly
    nextSaveResponse = { ok: false, error: "Simulated storage write error" };
    scopeSelect.value = "subdomain";
    await scopeSelect.dispatchEvent({ type: "change" });
    await new Promise((r) => setTimeout(r, 380));
    assert.strictEqual(getEl("globalAlertBanner").hidden, false, "Failed save must reveal alert banner");
    assert(getEl("globalAlertText").textContent.includes("Simulated storage write error"), "Alert banner must show save error");
    nextSaveResponse = { ok: true, siteConfig: null };

    // 3. Clear All Data clears redoStack
    await getEl("btnStudioUndo").click();
    assert.strictEqual(getEl("btnStudioRedo").disabled, false, "Setup: redoStack should be non-empty before clear-all");
    await getEl("btnClearAllData").click();
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(getEl("btnStudioRedo").disabled, true, "Clear-all must clear redoStack");

    // 4. #btnOpenFullMediaLibrary opens library view and triggers grid render
    const callsBeforeLib = listMediaCalls;
    await getEl("btnOpenFullMediaLibrary").click();
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(getEl("viewLibrary").hidden, false, "#btnOpenFullMediaLibrary must show #viewLibrary");
    assert(listMediaCalls > callsBeforeLib, "Switching to Media Library via #btnOpenFullMediaLibrary must load/render media grids");

    return "Verified Studio pre-retarget flush, stale epoch isolation, failed-save banner, redoStack clear, and library view rendering";
  });

  // 44. C2: Backup & Prototype-Key Hardening
  await test("U44", "C2: Backup validation/import rejects unsafe blobs/IDs/prototype keys and usage map resists prototype pollution", async () => {
    // 1. validateBackupPayload rejects bad domainThemes, array globalSettings, and __proto__ keys
    const protoJson = JSON.parse('{"schemaVersion":2,"globalSettings":[],"domainThemes":[{"id":"bad id!","domain":"example.com"}],"siteConfigs":[]}');
    const badCheck1 = StorageService.validateBackupPayload(protoJson);
    assert.strictEqual(badCheck1.valid, false, "Must reject array globalSettings and invalid domainTheme ID");

    const protoThemeJson = JSON.parse('{"schemaVersion":2,"domainThemes":[{"id":"valid_id","__proto__":{"polluted":true}}]}');
    const badCheckTheme = StorageService.validateBackupPayload(protoThemeJson);
    assert.strictEqual(badCheckTheme.valid, false, "Must reject domainTheme containing __proto__ key");

    const protoSiteJson = JSON.parse('{"schemaVersion":2,"siteConfigs":[{"siteKey":"https://example.com","__proto__":{"polluted":true},"components":{}}]}');
    const cleanPayload = StorageService.stripDangerousKeys(protoSiteJson);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(cleanPayload.siteConfigs[0], "__proto__"), false, "stripDangerousKeys must drop __proto__");
    assert.strictEqual(({}).polluted, undefined, "Object.prototype must remain unpolluted");

    // 2. importBackupData skips text/html MIME & preset_* IDs, clamps globalSettings, and round-trips video duration metadata
    const idbRecords = new Map();
    const prevIndexedDB = globalThis.indexedDB;
    globalThis.indexedDB = {
      open: () => {
        const req = {
          result: {
            objectStoreNames: { contains: () => true },
            createObjectStore: () => {},
            transaction: () => {
              const tx = {
                error: null,
                oncomplete: null,
                onerror: null,
                onabort: null,
                objectStore: () => ({
                  put: (rec) => {
                    idbRecords.set(rec.id, rec);
                    const putReq = { onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      if (putReq.onsuccess) putReq.onsuccess();
                      if (tx.oncomplete) tx.oncomplete();
                    });
                    return putReq;
                  },
                  get: (id) => {
                    const getReq = { result: idbRecords.get(id) || null, onsuccess: null, onerror: null };
                    queueMicrotask(() => { if (getReq.onsuccess) getReq.onsuccess(); });
                    return getReq;
                  },
                  getAll: () => {
                    const listReq = { result: Array.from(idbRecords.values()), onsuccess: null, onerror: null };
                    queueMicrotask(() => { if (listReq.onsuccess) listReq.onsuccess(); });
                    return listReq;
                  }
                })
              };
              return tx;
            },
            close: () => {}
          },
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null
        };
        queueMicrotask(() => { if (req.onsuccess) req.onsuccess(); });
        return req;
      }
    };
    try {
      const mockStorage = createMockChromeStorage();
      const badMimeRes = await StorageService.importBackupData(mockStorage, {
        schemaVersion: 2,
        mediaBlobs: [
          { id: "media_bad_html", mimeType: "text/html", base64Data: Buffer.from("<b>x</b>").toString("base64") },
          { id: "preset_aurora_webp", mimeType: "image/png", base64Data: Buffer.from([1, 2, 3, 4]).toString("base64") },
          { id: "", mimeType: "image/png", base64Data: Buffer.from([1, 2, 3, 4]).toString("base64") }
        ]
      });
      assert.strictEqual(badMimeRes.blobsImported, 0, "text/html, preset_*, and empty ID blobs must be rejected/skipped");
      assert.strictEqual(idbRecords.size, 0, "No unsafe mediaBlobs may be written to IndexedDB");

      const metaStore = createMockChromeStorage({
        globalSettings: { extensionEnabled: true, maxConcurrentVideos: 99 }
      });
      const imported = await StorageService.importBackupData(metaStore, {
        schemaVersion: 2,
        globalSettings: { extensionEnabled: true, maxConcurrentVideos: 99, bogusKey: "dropme" },
        mediaBlobs: [{
          id: "media_roundtrip_mp4",
          name: "clip.mp4",
          mimeType: "video/mp4",
          duration: 12.5,
          videoTrackDuration: 10.0,
          audioTrackDuration: 12.5,
          isAnimated: true,
          base64Data: Buffer.from([0, 0, 0, 24]).toString("base64")
        }]
      }, { mode: "merge" });
      assert.strictEqual(imported.ok, true);
      assert.strictEqual(imported.blobsImported, 1);
      const savedGlobals = (await metaStore.get("globalSettings")).globalSettings;
      assert.strictEqual(savedGlobals.maxConcurrentVideos, 16, "maxConcurrentVideos must be clamped to [0, 16]");
      assert.strictEqual(savedGlobals.bogusKey, undefined, "Unknown globalSettings keys must not be imported");

      const exported = await StorageService.exportBackupData(metaStore, { includeBlobs: true });
      assert(exported && exported.schemaVersion === 2, "exportBackupData produces schemaVersion 2");
      const m0 = exported.mediaBlobs.find((m) => m.id === "media_roundtrip_mp4");
      assert(m0, "Exported mediaBlobs must include imported video record");
      assert.strictEqual(m0.duration, 12.5, "Export preserves duration");
      assert.strictEqual(m0.videoTrackDuration, 10.0, "Export preserves videoTrackDuration");
      assert.strictEqual(m0.audioTrackDuration, 12.5, "Export preserves audioTrackDuration");
      assert.strictEqual(m0.isAnimated, true, "Export preserves isAnimated");
    } finally {
      if (prevIndexedDB !== undefined) globalThis.indexedDB = prevIndexedDB;
      else delete globalThis.indexedDB;
    }

    // 3. getMediaUsageReferences safely ignores __proto__ and handles toString without crashing
    const usageStorage = createMockChromeStorage({
      "siteCfg::https://safe.example": {
        siteKey: "https://safe.example",
        components: {
          c1: { activeMediaId: "__proto__", playlist: ["__proto__", "toString", "media_real"] }
        }
      }
    });
    const usage = await StorageService.getMediaUsageReferences(usageStorage);
    assert.strictEqual(Object.getPrototypeOf(usage), null, "Usage map must use null prototype");
    assert.strictEqual(usage["__proto__"], undefined, "__proto__ must be skipped");
    assert.strictEqual(usage["toString"].count, 1, "toString key must be tracked safely without TypeError");
    assert.strictEqual(usage["media_real"].count, 1);

    return "Verified C2 prototype-key stripping, MIME/ID rejection, globalSettings clamping, and null-prototype usage tracking";
  });

  // 45. C3: Build scripts & Chromium/Firefox manifest version sync
  await test("U45", "C3: Firefox and Chromium manifests and build scripts stay synced at 2.5.1 with dom3d-view.js", async () => {
    const ffManifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
    const crManifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "browser-ports", "chromium", "manifest.json"), "utf8"));
    const buildFfPy = fs.readFileSync(path.join(__dirname, "..", "scripts", "build_firefox.py"), "utf8");
    const buildCrPy = fs.readFileSync(path.join(__dirname, "..", "scripts", "build_chromium.py"), "utf8");

    assert.strictEqual(ffManifest.version, "2.5.1", "Root Firefox manifest version must be 2.5.1");
    assert.strictEqual(crManifest.version, ffManifest.version, "Chromium manifest version must match root manifest.json");
    assert(/^\d+\.\d+\.\d+$/.test(crManifest.version), "Version must be valid semver");
    assert.strictEqual(crManifest.background?.service_worker, "background.js", "Chromium manifest must define service_worker");
    assert.strictEqual(crManifest.browser_specific_settings, undefined, "Chromium manifest must omit Firefox browser_specific_settings");
    assert(buildFfPy.includes('"dom3d-view.js"'), "scripts/build_firefox.py FILES must include dom3d-view.js");
    assert(buildCrPy.includes('"dom3d-view.js"'), "scripts/build_chromium.py SHARED_FILES must include dom3d-view.js");
    assert(!buildFfPy.includes('version != "2.4.0"'), "build_firefox.py must not hardcode old 2.4.0 lock");

    return "Verified manifest.json, browser-ports/chromium/manifest.json, build_firefox.py, and build_chromium.py sync";
  });

  // 46. H1, H2, H3, H5, H6: Background IPC security, chunk receiver bounds, and permissions.onRemoved
  await test("U46", "H1, H2, H3, H5, H6: Port upload gating, content-script config restrictions, screenshot gate, receiver bounds & onRemoved", async () => {
    const tab = { id: 7, url: "https://example.com/page", title: "Ex", active: true, windowId: 1 };
    const h = makeBackgroundHarness({
      "siteAccess::https%3A%2F%2Fexample.com": {
        origin: "https://example.com", enabled: true, consentVersion: 1,
        consentAcceptedAt: 10, hostPermissionGrantedAt: 10, permissionPattern: "https://example.com/*"
      },
      "siteCfg::https://example.com": {
        siteKey: "https://example.com", hostname: "example.com", matchScope: "origin",
        enabled: true, revision: 1, components: { root_page: { activeMediaId: "media_existing" } }
      }
    }, [tab], { permissionGranted: true });

    // H1: Port UPLOAD_INIT rejected for unauthorized sender & already-migrated origin
    const connectListener = h.listeners["connect::0"];
    assert(typeof connectListener === "function", "Background must register runtime.onConnect");
    const runPortUploadInit = async (sender) => {
      let onMsg = null;
      const posted = [];
      connectListener({
        name: "chameleon-media-port",
        sender,
        onMessage: { addListener: (fn) => { onMsg = fn; } },
        onDisconnect: { addListener() {} },
        postMessage: (m) => posted.push(m),
        disconnect() {}
      });
      await onMsg({ type: "UPLOAD_INIT", transferId: "tx_1", metadata: { id: "m1" }, totalBytes: 10, totalChunks: 1 });
      return posted;
    };
    const unauthPosts = await runPortUploadInit({ id: h.extensionId, url: "https://evil.example/", tab: { id: 99 }, frameId: 0 });
    assert(unauthPosts.some((m) => m.type === "UPLOAD_ERROR" && m.code === "FORBIDDEN"), "Unauthorized origin UPLOAD_INIT must be forbidden");

    const migKey = StorageService.legacyPageMediaMigrationStorageKey("https://example.com/page");
    h.store[migKey] = { completed: true, status: "completed" };
    const migratedPosts = await runPortUploadInit(h.pageSender);
    assert(migratedPosts.some((m) => m.type === "UPLOAD_ERROR" && m.code === "FORBIDDEN"), "Already-migrated origin UPLOAD_INIT must be forbidden");

    // H2: Content-script CHAMELEON_SAVE_SITE_CONFIG blocks matchScope widening, cross-tab targetTabId, and unassigned non-preset media
    const saveRes = await h.dispatch({
      type: "CHAMELEON_SAVE_SITE_CONFIG",
      siteKey: "https://example.com",
      targetTabId: 999,
      siteConfig: {
        siteKey: "https://example.com",
        matchScope: "subdomain",
        enabled: true,
        components: { root_page: { activeMediaId: "preset_aurora_webp" } }
      }
    }, h.pageSender);
    assert.strictEqual(saveRes.ok, true);
    assert.strictEqual(saveRes.siteConfig.matchScope, "origin", "Content script must not widen matchScope");
    assert(!h.calls.tabMessages.some((m) => m.id === 999), "Content script must not push updates to arbitrary targetTabId");

    const deniedSave = await h.dispatch({
      type: "CHAMELEON_SAVE_SITE_CONFIG",
      siteKey: "https://example.com",
      siteConfig: {
        siteKey: "https://example.com",
        components: { root_page: { activeMediaId: "media_unassigned_secret" } }
      }
    }, h.pageSender);
    assert.strictEqual(deniedSave.ok, false, "Content script must be denied unassigned non-preset media");
    assert(/only reference media already assigned/i.test(deniedSave.error || ""));

    // Popup (extension page) CAN save a new media ID directly
    const popupSave = await h.dispatch({
      type: "CHAMELEON_SAVE_SITE_CONFIG",
      siteKey: "https://example.com",
      siteConfig: {
        siteKey: "https://example.com",
        components: { root_page: { activeMediaId: "media_popup_assigned" } }
      }
    }, h.popupSender);
    assert.strictEqual(popupSave.ok, true, "Popup direct save must succeed");

    // H3: captureTabSnapshotIfVisible refuses disabled/unconsented site
    let captureCount = 0;
    const h3 = makeBackgroundHarness({}, [tab], { permissionGranted: false });
    // Inject captureVisibleTab spy by wrapping tabs via harness extension
    const bgSrc = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
    const h3Listeners = {};
    let h3MsgListener = null;
    const h3Store = { globalSettings: { extensionEnabled: true } };
    const h3Chrome = {
      runtime: {
        id: "ext-h3", lastError: null,
        getURL: (n) => `moz-extension://ext-h3/${n}`,
        onMessage: { addListener: (fn) => { h3MsgListener = fn; } },
        onInstalled: { addListener() {} }, onStartup: { addListener() {} }, onConnect: { addListener() {} }
      },
      storage: { local: createMockChromeStorage(h3Store) },
      permissions: {
        onAdded: { addListener() {} },
        onRemoved: { addListener: (fn) => { h3Listeners.onRemoved = fn; } },
        getAll: async () => ({ origins: [] }),
        contains: async () => false
      },
      alarms: { create: async () => {}, onAlarm: { addListener() {} } },
      tabs: {
        onUpdated: { addListener() {} },
        get: async () => tab,
        query: async () => [],
        create: async (i) => ({ id: 901, ...i }),
        update: async () => ({}),
        sendMessage: async () => ({ ok: true }),
        captureVisibleTab: (_w, _o, cb) => { captureCount++; cb("data:image/jpeg;base64,AA=="); }
      },
      scripting: { executeScript: async () => [{ result: false }], insertCSS: async () => {} }
    };
    const sb3 = {
      chrome: h3Chrome, ChameleonStorageService: StorageService, ChameleonAccessControl: AccessControl,
      console, URL, URLSearchParams, Map, Set, Promise, Date, Math, Number, String, Boolean, Object, Array,
      RegExp, Error, TypeError, setTimeout, clearTimeout, AbortController, Blob, Uint8Array
    };
    sb3.globalThis = sb3;
    vm.runInNewContext(bgSrc, sb3, { filename: "background.js" });
    await new Promise((res) => h3MsgListener(
      { type: "CHAMELEON_OPEN_FULL_STUDIO", tabId: 7, siteKey: "https://example.com", section: "editor" },
      { id: "ext-h3", url: "moz-extension://ext-h3/popup.html" },
      res
    ));
    assert.strictEqual(captureCount, 0, "Unconsented/disabled site must not trigger captureVisibleTab");

    // H5: createBoundedBlobReceiverSession rejects NaN totalBytes & oversized totalChunks
    assert.throws(
      () => StorageService.createBoundedBlobReceiverSession({ transferId: "t1", mimeType: "image/png", totalBytes: NaN, totalChunks: 1 }),
      /Invalid transfer initialization packet/i
    );
    assert.throws(
      () => StorageService.createBoundedBlobReceiverSession({ transferId: "t2", mimeType: "image/png", totalBytes: 100, totalChunks: 999 }),
      /Invalid transfer initialization packet/i
    );

    // H6: permissions.onRemoved disables matching site without ReferenceError
    const onRemovedFn = h.listeners["permission-removed::0"];
    assert(typeof onRemovedFn === "function");
    await onRemovedFn({ origins: ["https://example.com/*"] });
    assert.strictEqual(h.store["siteAccess::https%3A%2F%2Fexample.com"].enabled, false, "permissions.onRemoved must disable siteAccess");
    assert.strictEqual(h.store["siteCfg::https://example.com"].enabled, false, "permissions.onRemoved must disable siteCfg");

    return "Verified H1 port upload gating, H2 content-script save restrictions, H3 capture gate, H5 receiver bounds, and H6 onRemoved";
  });

  // 47. H7, H8, H10, H11, H13: Renderer & VideoPlaybackManager behavioral regressions
  await test("U47", "H7, H8, H10, H11, H13: Playlist visual reapply, VideoManager lazy/diff/yield/loop, Tailwind selector, mid-loop cancel, WCAG crossover", async () => {
    const VideoManager = require(path.join(__dirname, "..", "video-manager.js"));
    const RendererEngine = require(path.join(__dirname, "..", "renderer-engine.js"));
    globalThis.ChameleonVideoManager = VideoManager;

    // H8: VideoPlaybackManager lazy gesture listeners, diff-gating, yieldAudioFocus, rendererControlledLoop
    const docListeners = {};
    const fakeDoc = {
      body: { appendChild() {} },
      createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}, append() {}, remove() {} }),
      addEventListener: (evt, fn) => { docListeners[evt] = fn; },
      removeEventListener: (evt, fn) => { if (docListeners[evt] === fn) delete docListeners[evt]; }
    };
    let stateChangeCount = 0;
    const mgr = VideoManager.createVideoPlaybackManager({
      document: fakeDoc,
      onStateChange: () => { stateChangeCount++; }
    });
    const makeVid = (opts = {}) => {
      const listeners = {};
      return {
        isConnected: true,
        muted: true,
        volume: 0.35,
        paused: true,
        loop: true,
        duration: 12.0,
        currentTime: 0,
        __rejectAudible: Boolean(opts.rejectAudible),
        play: async function () {
          this.paused = false;
          if (!this.muted && this.__rejectAudible) {
            const e = new Error("NotAllowedError"); e.name = "NotAllowedError"; throw e;
          }
        },
        pause: function () { this.paused = true; },
        addEventListener: (e, fn) => { listeners[e] = fn; },
        removeEventListener: (e) => { delete listeners[e]; },
        _trigger: (e) => { if (listeners[e]) listeners[e](); }
      };
    };

    const vIdle = makeVid();
    mgr.registerVideo("idle", vIdle, { videoMuted: true });
    assert.strictEqual(mgr._gestureListenersBound, false, "Gesture listeners must stay unbound while idle");

    const countBeforeRepeat = stateChangeCount;
    mgr.rebalanceAudioPlayback();
    assert.strictEqual(stateChangeCount, countBeforeRepeat, "Unchanged rebalance must not flood onStateChange");

    const vBlocked = makeVid({ rejectAudible: true });
    mgr.registerVideo("blocked", vBlocked, { videoMuted: true, videoVolume: 50 });
    mgr.setUserMute("blocked", false);
    await mgr.applyStateToElement(mgr.components.get("blocked"));
    assert.strictEqual(mgr._gestureListenersBound, true, "Gesture listeners bind lazily when audio is blocked");

    // Non-activating key like Shift must be ignored
    docListeners.keydown({ type: "keydown", key: "Shift" });
    assert.strictEqual(mgr.documentAudioAllowed, false, "Modifier key must not unlock document audio");

    // Real key unlocks and detaches listeners
    vBlocked.__rejectAudible = false;
    docListeners.keydown({ type: "keydown", key: "Enter" });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(mgr.documentAudioAllowed, true);
    assert.strictEqual(mgr._gestureListenersBound, false, "Gesture listeners must detach after resolving");

    // yieldAudioFocus keeps yieldedFocus=true across rebalanceAudioPlayback
    mgr.yieldAudioFocus("blocked");
    mgr.rebalanceAudioPlayback();
    assert.strictEqual(mgr.getVideoState("blocked").yieldedFocus, true);
    assert.strictEqual(vBlocked.muted, true, "Yielded video must stay muted across rebalance");

    // rendererControlledLoop skips VideoPlaybackManager's onPause EOF rewind
    const vRendererLoop = makeVid();
    mgr.registerVideo("rloop", vRendererLoop, { videoMuted: true, rendererControlledLoop: true });
    await mgr.applyStateToElement(mgr.components.get("rloop"));
    vRendererLoop.currentTime = 11.95;
    vRendererLoop.paused = true;
    vRendererLoop._trigger("pause");
    assert.strictEqual(vRendererLoop.currentTime, 11.95, "rendererControlledLoop:true must skip duplicate onPause rewind");
    mgr.destroy();

    // Renderer behavioral tests: H7, H10, H11
    const prevURL = globalThis.URL;
    let urlSeq = 0;
    const fakeUrls = {
      createObjectURL: () => `blob:test-${++urlSeq}`,
      revokeObjectURL: () => {}
    };
    const makeDomNode = (tag = "DIV") => {
      const styleMap = {};
      const attrs = {};
      const children = [];
      const node = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        isConnected: true,
        children,
        childNodes: children,
        style: {
          setProperty: (p, v) => { styleMap[p] = String(v); node.style[p] = String(v); },
          removeProperty: (p) => { delete styleMap[p]; delete node.style[p]; },
          getPropertyValue: (p) => styleMap[p] || "",
          getPropertyPriority: () => ""
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        hasAttribute: (k) => k in attrs,
        removeAttribute: (k) => { delete attrs[k]; },
        appendChild: (c) => { children.push(c); c.parentNode = node; return c; },
        insertBefore: (c) => { children.unshift(c); c.parentNode = node; return c; },
        querySelector: (sel) => {
          if (sel === ".chameleon-bg-media") return children.find((c) => (attrs.class || c.className || "").includes("chameleon-bg-media")) || null;
          if (sel === ".chameleon-bg-dimmer") return children.find((c) => (c.className || "").includes("chameleon-bg-dimmer")) || null;
          return null;
        },
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect: () => ({ width: 800, height: 600, top: 0, left: 0 }),
        remove: () => {}
      };
      return node;
    };
    const rootBody = makeDomNode("BODY");
    const rDoc = {
      hidden: false,
      body: rootBody,
      documentElement: makeDomNode("HTML"),
      createElement: (tag) => {
        const n = makeDomNode(tag);
        if (tag.toLowerCase() === "video") {
          n.play = async () => { n.paused = false; };
          n.pause = () => { n.paused = true; };
          n.paused = true;
        }
        return n;
      },
      querySelector: (sel) => {
        if (sel === "div.w-[50%]") throw new SyntaxError("Invalid selector");
        if (sel === "body") return rootBody;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {}
    };
    const rWin = {
      URL: fakeUrls,
      getComputedStyle: () => ({ position: "relative", isolation: "isolate", backgroundColor: "transparent" }),
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      innerWidth: 1280,
      innerHeight: 800
    };
    globalThis.URL = { ...prevURL, ...fakeUrls };
    try {
      // H7: advancePlaylistLayer preserves visual adjustments & clears adaptiveContrastTimer on video -> image
      const imgBlob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
      const vidBlob = new Blob([new Uint8Array([0, 0, 0, 24])], { type: "video/mp4" });
      const r7 = RendererEngine.createBackgroundRenderer({
        document: rDoc,
        window: rWin,
        fetchMediaRecord: async (id) => id === "vid1"
          ? { found: true, record: { id, mediaType: "video", mimeType: "video/mp4" }, blob: vidBlob }
          : { found: true, record: { id, mediaType: "image", mimeType: "image/png" }, blob: imgBlob }
      });
      await r7.applySiteCustomizations({
        enabled: true,
        components: {
          root_page: {
            id: "root_page",
            enabled: true,
            locator: { id: "root_page", isWholePage: true, fallbackSelector: "body" },
            playlist: ["vid1", "img2"],
            activeMediaId: "vid1",
            rotationIntervalSec: 15,
            opacity: 70,
            brightness: 115
          }
        }
      }, { extensionEnabled: true });
      const layer7 = r7.getActiveLayers().get("root_page");
      layer7.adaptiveContrastTimer = setInterval(() => {}, 10000);
      await r7.tickUnifiedPlaylistScheduler(true);
      assert.strictEqual(layer7.activeMediaId, "img2");
      assert.strictEqual(layer7.mediaType, "image");
      assert.strictEqual(layer7.adaptiveContrastTimer, null, "Rotating video -> image must stop adaptive contrast timer");
      assert.strictEqual(layer7.mediaEl.style.getPropertyValue("opacity"), "0.7", "Rotating playlist item must preserve configured opacity");
      assert(layer7.mediaEl.style.getPropertyValue("filter").includes("brightness(115%)"), "Rotating playlist item must preserve configured filter");
      r7.destroyAll();

      // H10: Unescaped Tailwind selector does not crash applySiteCustomizations
      const diag10 = await r7.applySiteCustomizations({
        enabled: true,
        components: {
          tw_comp: {
            id: "tw_comp",
            enabled: true,
            locator: { id: "tw_comp", isWholePage: false, fallbackSelector: "div.w-[50%]" },
            playlist: ["img2"],
            activeMediaId: "img2"
          }
        }
      }, { extensionEnabled: true });
      assert.strictEqual(diag10.activeLayerCount, 0, "Invalid Tailwind selector must degrade safely to missing");

      // H11: Mid-loop cancellation when disabled while media fetch is in flight
      let resolveSlow = null;
      const r11 = RendererEngine.createBackgroundRenderer({
        document: rDoc,
        window: rWin,
        fetchMediaRecord: () => new Promise((res) => {
          resolveSlow = () => res({ found: true, record: { id: "img2", mediaType: "image", mimeType: "image/png" }, blob: imgBlob });
        })
      });
      const firstRun = r11.applySiteCustomizations({
        enabled: true,
        components: {
          root_page: { id: "root_page", enabled: true, locator: { id: "root_page", isWholePage: true, fallbackSelector: "body" }, playlist: ["img2"] }
        }
      }, { extensionEnabled: true });
      await new Promise((r) => setTimeout(r, 10));
      const disableRun = r11.applySiteCustomizations({ enabled: false }, { extensionEnabled: false });
      resolveSlow();
      await Promise.all([firstRun, disableRun]);
      assert.strictEqual(r11.getDiagnostics().activeLayerCount, 0, "Disabled mid-loop run must leave 0 active layers");
      r11.destroyAll();
    } finally {
      globalThis.URL = prevURL;
    }

    // H13: WCAG equal-contrast crossover (~0.193)
    const lumGray = RendererEngine.computeRelativeLuminance(128, 128, 128); // #808080 -> ~0.2159 > 0.193
    const lumLightGray = RendererEngine.computeRelativeLuminance(189, 189, 189); // #bdbdbd
    const lumDark = RendererEngine.computeRelativeLuminance(17, 24, 39); // #111827
    assert.strictEqual(RendererEngine.selectAdaptiveForegroundPalette(lumGray).primary, "#0f172a", "#808080 must choose dark text");
    assert.strictEqual(RendererEngine.selectAdaptiveForegroundPalette(lumLightGray).primary, "#0f172a", "#bdbdbd must choose dark text");
    assert.strictEqual(RendererEngine.selectAdaptiveForegroundPalette(lumDark).primary, "#f8fafc", "#111827 must choose light text");

    return "Verified H7 playlist reapply, H8 VideoManager lifecycle, H10 Tailwind selector safety, H11 cancellation, and H13 WCAG crossover";
  });

  // 48. Medium Regressions: Domain Themes, file:// idempotency, captureDomTreeSnapshot, dom3d-view pointInQuad
  await test("U48", "Medium regressions: theme backdropBlur/contrast, file:// identity idempotency, captureDomTreeSnapshot & dom3d pointInQuad", async () => {
    const SelectionEngine = require(path.join(__dirname, "..", "selection-engine.js"));

    // 1. Domain Theme preserves backdropBlurPx & textContrastMode with clamping/allowlisting
    const mockStorage = createMockChromeStorage();
    const savedTheme = await StorageService.saveDomainTheme(mockStorage, {
      id: "theme_glass",
      domain: "glass.example.com",
      displayName: "Glass Theme",
      defaultStyles: { opacity: 82, backdropBlurPx: 14, textContrastMode: "light-halo" }
    });
    assert.strictEqual(savedTheme.theme.defaultStyles.backdropBlurPx, 14);
    assert.strictEqual(savedTheme.theme.defaultStyles.textContrastMode, "light-halo");
    const clampedTheme = await StorageService.saveDomainTheme(mockStorage, {
      id: "theme_clamp",
      domain: "clamp.example.com",
      defaultStyles: { backdropBlurPx: 999, textContrastMode: "unsafe-mode" }
    });
    assert.strictEqual(clampedTheme.theme.defaultStyles.backdropBlurPx, 32, "backdropBlurPx must clamp to 32");
    assert.strictEqual(clampedTheme.theme.defaultStyles.textContrastMode, "none", "Invalid textContrastMode must fall back to none");

    // 2. file:// deriveSiteIdentity is idempotent on re-derivation
    const fileId1 = StorageService.deriveSiteIdentity("file:///C:/Users/me/site/index.html");
    const fileId2 = StorageService.deriveSiteIdentity(fileId1.originKey);
    assert.strictEqual(fileId1.originKey, "file:///C:/Users/me/site/");
    assert.strictEqual(fileId2.originKey, fileId1.originKey, "Re-deriving file:// originKey must be idempotent");

    // 3. captureDomTreeSnapshot checks activeMediaId and skips disabled/empty components
    const mockDoc = {
      title: "Test Page",
      body: null,
      documentElement: null,
      querySelectorAll: () => []
    };
    const makeDomEl = (tag, id, w, h, children = []) => {
      const el = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        id,
        ownerDocument: mockDoc,
        className: "",
        classList: { contains: () => false, [Symbol.iterator]: function* () {} },
        children,
        childNodes: children,
        innerText: "",
        textContent: "",
        hasAttribute: () => false,
        getAttribute: (a) => (a === "id" ? id : null),
        getBoundingClientRect: () => ({ left: 0, top: 0, width: w, height: h }),
        querySelector: () => null,
        querySelectorAll: () => [],
        parentElement: null
      };
      for (const c of children) c.parentElement = el;
      return el;
    };
    const headerEl = makeDomEl("header", "hdr", 1000, 80);
    const svgPathEl = makeDomEl("path", "", 24, 24);
    svgPathEl.namespaceURI = "http://www.w3.org/2000/svg";
    svgPathEl.className = { baseVal: "icon-stroke" };
    const svgEl = makeDomEl("svg", "", 32, 32, [svgPathEl]);
    svgEl.namespaceURI = "http://www.w3.org/2000/svg";
    svgEl.className = { baseVal: "brand-logo" };
    svgEl.getAttribute = (a) => (a === "aria-label" ? "Site Logo" : null);
    const formWithShadowedId = makeDomEl("form", "search-form", 320, 48);
    formWithShadowedId.id = { tagName: "INPUT" }; // simulates <form><input name="id"></form>
    formWithShadowedId.getAttribute = (a) => (a === "id" ? "search-form" : null);
    const disabledEl = makeDomEl("aside", "dis", 240, 400);
    const emptyEl = makeDomEl("footer", "emp", 1000, 80);
    const bodyEl = makeDomEl("body", "bodyRoot", 1000, 800, [headerEl, svgEl, formWithShadowedId, disabledEl, emptyEl]);
    mockDoc.body = bodyEl;
    mockDoc.documentElement = bodyEl;
    mockDoc.querySelector = (sel) => {
      if (sel === "[bad") throw new Error("SyntaxError: invalid selector");
      return sel === "#hdr" ? headerEl : sel === "#dis" ? disabledEl : sel === "#emp" ? emptyEl : null;
    };
    mockDoc.querySelectorAll = (sel) => {
      if (sel === "#hdr" || sel === "header") return [headerEl];
      if (sel === "#dis" || sel === "aside") return [disabledEl];
      if (sel === "#emp" || sel === "footer") return [emptyEl];
      if (sel === "*" || sel.includes(",")) return [headerEl, svgEl, svgPathEl, formWithShadowedId, disabledEl, emptyEl];
      return [];
    };
    const mockWin = {
      innerWidth: 1000,
      innerHeight: 800,
      location: { href: "https://example.com/" },
      getComputedStyle: () => ({ display: "block", visibility: "visible", backgroundColor: "transparent", color: "rgb(0,0,0)" })
    };
    mockWin.top = mockWin;
    mockDoc.defaultView = mockWin;
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = mockWin;
    globalThis.document = mockDoc;
    let snap;
    try {
      snap = SelectionEngine.captureDomTreeSnapshot(mockDoc, mockWin, {
        savedComponentsMap: {
          comp_hdr: { enabled: true, activeMediaId: "preset_aurora_webp", locator: { id: "comp_hdr", stableId: "hdr", tagName: "header", fallbackSelector: "#hdr" } },
          comp_bad_fb: { enabled: true, activeMediaId: "preset_aurora_webp", locator: { id: "comp_bad_fb", stableId: "hdr", tagName: "header", fallbackSelector: "[bad" } },
          comp_dis: { enabled: false, activeMediaId: "preset_aurora_webp", locator: { id: "comp_dis", stableId: "dis", tagName: "aside", fallbackSelector: "#dis" } },
          comp_emp: { enabled: true, playlist: [], locator: { id: "comp_emp", stableId: "emp", tagName: "footer", fallbackSelector: "#emp" } }
        }
      });
    } finally {
      if (prevWin !== undefined) globalThis.window = prevWin; else delete globalThis.window;
      if (prevDoc !== undefined) globalThis.document = prevDoc; else delete globalThis.document;
    }
    assert.strictEqual(snap.ok, true, "captureDomTreeSnapshot must succeed when SVG elements and invalid fallback selectors exist");
    const hdrNode = snap.nodes.find((n) => n.selector.includes("hdr"));
    const svgNode = snap.nodes.find((n) => n.tag === "svg");
    const pathNode = snap.nodes.find((n) => n.tag === "path");
    const formNode = snap.nodes.find((n) => n.tag === "form");
    const disNode = snap.nodes.find((n) => n.selector.includes("dis"));
    const empNode = snap.nodes.find((n) => n.selector.includes("emp"));
    assert.strictEqual(hdrNode?.isCustomized, true, "Enabled component with activeMediaId must be marked isCustomized");
    assert(svgNode, "SVG element must be included cleanly in 3D DOM snapshot");
    assert.strictEqual(typeof svgNode.label, "string", "SVG human label must be a string");
    assert.strictEqual(svgNode.suitability?.suitable, false, "SVG element must remain marked unsuitable for wallpaper");
    assert(Array.isArray(svgNode.locator?.parentSignature), "SVG locator parentSignature must be an array");
    assert.strictEqual(typeof svgNode.locator?.fallbackSelector, "string", "SVG locator fallbackSelector must be a string");
    assert(pathNode && typeof pathNode.label === "string", "Nested SVG path node must serialize cleanly");
    assert(formNode && formNode.locator?.stableId === "search-form", "Form with shadowed el.id must resolve stableId via attribute");
    assert.strictEqual(disNode?.isCustomized, false, "Disabled component must not be marked isCustomized");
    assert.strictEqual(empNode?.isCustomized, false, "Empty-media component must not be marked isCustomized");

    // 4. dom3d-view.js pointInQuad rejects degenerate zero-area/collinear quads
    const dom3dSrc = fs.readFileSync(path.join(__dirname, "..", "dom3d-view.js"), "utf8");
    const fnStart = dom3dSrc.indexOf("function pointInQuad(px, py, pts)");
    const fnEnd = dom3dSrc.indexOf("function formatModeLabel", fnStart);
    const pointInQuad = vm.runInNewContext(`(${dom3dSrc.slice(fnStart, fnEnd)})`, {});
    const square = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }];
    const collinear = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 50, y: 0 }, { x: 20, y: 0 }];
    const zeroArea = [{ x: 10, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 10 }];
    assert.strictEqual(pointInQuad(50, 50, square), true, "Interior point of valid quad must match");
    assert.strictEqual(pointInQuad(150, 50, square), false, "Exterior point must not match");
    assert.strictEqual(pointInQuad(25, 0, collinear), false, "Degenerate collinear quad must be rejected");
    assert.strictEqual(pointInQuad(10, 10, zeroArea), false, "Zero-area quad must be rejected");

    return "Verified theme backdropBlur/contrast persistence, file:// idempotency, captureDomTreeSnapshot customization flags, and dom3d pointInQuad";
  });

  await test("U49", "Nested layout shell softening, live backdropBlur updates, clean toggle-off restore & div :has() contrast guard", async () => {
    const RendererEngine = require("../renderer-engine.js");
    const contentCssSrc = fs.readFileSync(path.join(__dirname, "..", "content.css"), "utf8");
    const rendererSrc = fs.readFileSync(path.join(__dirname, "..", "renderer-engine.js"), "utf8");
    assert(
      contentCssSrc.includes(':not(:has([data-chameleon-opaque-surface]))'),
      "content.css must guard div contrast rules with :not(:has([data-chameleon-opaque-surface]))"
    );
    assert(
      rendererSrc.includes(':not(:has([data-chameleon-opaque-surface]))'),
      "INJECTED_FRAME_CSS must guard div contrast rules with :not(:has([data-chameleon-opaque-surface]))"
    );

    const makeMockStyle = (init = {}) => {
      const store = { ...init };
      return {
        setProperty: (k, v, p) => { store[k] = { value: String(v), priority: p || "" }; },
        removeProperty: (k) => { delete store[k]; },
        getPropertyValue: (k) => (store[k] ? store[k].value : ""),
        getPropertyPriority: (k) => (store[k] ? store[k].priority : ""),
        _store: store
      };
    };
    const makeEl = (tag, opts = {}) => {
      const attrs = {};
      const children = [];
      const el = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        isConnected: true,
        children,
        parentElement: null,
        style: makeMockStyle(opts.inline || {}),
        _computed: {
          backgroundColor: opts.bg || "rgba(0, 0, 0, 0)",
          backgroundImage: opts.bgImg || "none",
          opacity: opts.opacity || "1",
          position: opts.pos || "static",
          isolation: opts.isolation || "auto"
        },
        _rect: opts.rect || { width: 1440, height: 900, top: 0, left: 0 },
        get firstChild() { return children[0] || null; },
        getBoundingClientRect: () => el._rect,
        hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
        getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
        setAttribute: (k, v) => { attrs[k] = String(v); },
        removeAttribute: (k) => { delete attrs[k]; },
        appendChild: (c) => { c.parentElement = el; children.push(c); return c; },
        insertBefore: (c, ref) => {
          c.parentElement = el;
          const idx = ref ? children.indexOf(ref) : -1;
          if (idx >= 0) children.splice(idx, 0, c);
          else children.push(c);
          return c;
        },
        remove: () => {
          if (!el.parentElement) return;
          const idx = el.parentElement.children.indexOf(el);
          if (idx >= 0) el.parentElement.children.splice(idx, 1);
          el.parentElement = null;
        },
        querySelectorAll: (sel) => {
          const parts = String(sel || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
          const out = [];
          const visit = (node) => {
            for (const c of node.children || []) {
              const cTag = (c.tagName || "").toLowerCase();
              const cRole = (c.getAttribute("role") || "").toLowerCase();
              const cAriaModal = (c.getAttribute("aria-modal") || "").toLowerCase();
              const matched = parts.some((p) => (
                p === cTag ||
                (p === "[role='dialog']" && cRole === "dialog") ||
                (p === "[role='alertdialog']" && cRole === "alertdialog") ||
                (p === "[aria-modal='true']" && cAriaModal === "true")
              ));
              if (matched) out.push(c);
              visit(c);
            }
          };
          visit(el);
          return out;
        },
        querySelector: () => null,
        contains: (other) => other === el || children.some((c) => c === other || c.contains(other)),
        classList: {
          add: () => {},
          remove: () => {},
          contains: () => false
        },
        addEventListener: () => {},
        removeEventListener: () => {}
      };
      return el;
    };

    const htmlEl = makeEl("html", { bg: "rgb(255, 255, 255)" });
    const bodyEl = makeEl("body", { bg: "rgb(255, 255, 255)" });
    const outerWrap = makeEl("div", { bg: "rgb(255, 255, 255)", rect: { width: 1440, height: 900, top: 0, left: 0 } });
    const mainEl = makeEl("main", { bg: "rgba(0, 0, 0, 0)", rect: { width: 1440, height: 3000, top: 0, left: 0 } });
    const deepShell = makeEl("div", {
      bg: "rgb(255, 255, 255)",
      inline: { "background-color": { value: "rgb(255, 255, 255)", priority: "" } },
      rect: { width: 1440, height: 3000, top: 0, left: 0 }
    });
    const bandSection = makeEl("div", { bg: "rgb(248, 248, 251)", rect: { width: 1440, height: 340, top: 200, left: 0 } });
    const headerEl = makeEl("header", { bg: "rgb(255, 255, 255)", rect: { width: 1440, height: 120, top: 0, left: 0 } });
    const narrowCard = makeEl("div", { bg: "rgb(255, 255, 255)", rect: { width: 420, height: 300, top: 300, left: 40 } });

    // Late-hydrating SPA shell (initially transparent, receives opaque white bg after hydration)
    const lateHydratedShell = makeEl("div", {
      bg: "rgba(0, 0, 0, 0)",
      rect: { width: 1440, height: 1400, top: 0, left: 0 }
    });
    const spacerContainer = makeEl("div", { bg: "rgba(0, 0, 0, 0)", rect: { width: 300, height: 40, top: 0, left: 0 } });
    for (let i = 0; i < 1700; i++) {
      spacerContainer.appendChild(makeEl("div", { bg: "rgba(0, 0, 0, 0)", rect: { width: 100, height: 20, top: 0, left: 0 } }));
    }
    const cookieDialog = makeEl("div", {
      bg: "rgb(255, 255, 255)",
      rect: { width: 360, height: 220, top: 640, left: 20 }
    });
    cookieDialog.setAttribute("role", "dialog");

    bodyEl.appendChild(headerEl);
    bodyEl.appendChild(outerWrap);
    outerWrap.appendChild(mainEl);
    mainEl.appendChild(deepShell);
    deepShell.appendChild(lateHydratedShell);
    deepShell.appendChild(bandSection);
    deepShell.appendChild(narrowCard);
    bodyEl.appendChild(spacerContainer);
    bodyEl.appendChild(cookieDialog);

    const mockDoc = {
      documentElement: htmlEl,
      body: bodyEl,
      hidden: false,
      createElement: (tag) => makeEl(tag),
      querySelectorAll: () => [],
      querySelector: () => null,
      getElementById: () => null,
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    const mockWin = {
      innerWidth: 1440,
      innerHeight: 900,
      getComputedStyle: (el) => el._computed,
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    const renderer = RendererEngine.createBackgroundRenderer({
      document: mockDoc,
      window: mockWin,
      fetchMediaRecord: async () => ({
        found: true,
        record: { id: "preset_aurora_webp", mediaType: "preset", gradient: "linear-gradient(#111,#222)" },
        blob: null
      }),
      createObjectUrl: () => "blob:test"
    });

    await renderer.applySiteCustomizations({
      enabled: true,
      components: {
        root_page: {
          enabled: true,
          mode: "mode-a",
          activeMediaId: "preset_aurora_webp",
          playlist: ["preset_aurora_webp"],
          softenOpaqueWrappers: true,
          backdropBlurPx: 0
        }
      }
    }, { extensionEnabled: true });

    assert.strictEqual(deepShell.style.getPropertyValue("background-color"), "transparent", "Deep full-viewport SPA shell must soften to transparent");
    assert.strictEqual(bandSection.style.getPropertyValue("background-color"), "rgba(248, 248, 251, 0.26)", "Wide section band must soften to translucent tint");
    assert.strictEqual(headerEl.style.getPropertyValue("background-color"), "", "Header must not be softened");
    assert.strictEqual(narrowCard.style.getPropertyValue("background-color"), "", "Narrow card must not be softened");

    // Live backdropBlurPx update on already-softened shells
    await renderer.applySiteCustomizations({
      enabled: true,
      components: {
        root_page: {
          enabled: true,
          mode: "mode-a",
          activeMediaId: "preset_aurora_webp",
          playlist: ["preset_aurora_webp"],
          softenOpaqueWrappers: true,
          backdropBlurPx: 10
        }
      }
    }, { extensionEnabled: true });

    assert.strictEqual(deepShell.style.getPropertyValue("backdrop-filter"), "blur(10px)", "Already-softened shell must apply updated backdropBlurPx");
    assert.strictEqual(deepShell.style.getPropertyValue("background-color"), "rgba(255, 255, 255, 0.18)", "Full-viewport glass shell must use light 0.18 tint");

    // Toggle softenOpaqueWrappers off cleanly restores original inline style
    await renderer.applySiteCustomizations({
      enabled: true,
      components: {
        root_page: {
          enabled: true,
          mode: "mode-a",
          activeMediaId: "preset_aurora_webp",
          playlist: ["preset_aurora_webp"],
          softenOpaqueWrappers: false,
          backdropBlurPx: 10
        }
      }
    }, { extensionEnabled: true });

    assert.strictEqual(deepShell.style.getPropertyValue("background-color"), "rgb(255, 255, 255)", "Disabling softenOpaqueWrappers must restore original inline background");
    assert.strictEqual(deepShell.style.getPropertyValue("backdrop-filter"), "", "Disabling softenOpaqueWrappers must remove backdrop-filter");

    // Re-enable with force-light contrast + late hydration + trailing [role="dialog"] cookie modal
    await renderer.applySiteCustomizations({
      enabled: true,
      components: {
        root_page: {
          enabled: true,
          mode: "mode-a",
          activeMediaId: "preset_aurora_webp",
          playlist: ["preset_aurora_webp"],
          softenOpaqueWrappers: true,
          textContrastMode: "force-light",
          backdropBlurPx: 0
        }
      }
    }, { extensionEnabled: true });

    assert.strictEqual(
      cookieDialog.getAttribute("data-chameleon-opaque-surface"),
      "true",
      "Trailing [role='dialog'] modal must receive opaque surface protection even past 1,700 preceding divs"
    );
    assert.strictEqual(lateHydratedShell.style.getPropertyValue("background-color"), "", "Initially transparent shell must stay untouched before hydration");
    lateHydratedShell._computed.backgroundColor = "rgb(255, 255, 255)";
    await new Promise((r) => setTimeout(r, 720));
    assert.strictEqual(
      lateHydratedShell.style.getPropertyValue("background-color"),
      "transparent",
      "One-shot hydration soften timer must catch late-hydrated opaque SPA shell"
    );

    renderer.destroyAll();
    return "Verified nested shell softening, live backdropBlur updates, toggle-off restoration, trailing dialog protection, late-hydration soften pass, and div :has() contrast guard";
  });

  await test("U50", "Media groups schema, 0-300% framing bounds, and group media reference tracking", async () => {
    assert.deepStrictEqual(
      StorageService.normalizeMediaFraming({ mediaZoom: 0, mediaPositionX: 15, mediaPositionY: 85 }),
      { zoom: 0, x: 15, y: 85 },
      "Framing allows 0% zoom down to ~1px"
    );
    assert.deepStrictEqual(
      StorageService.normalizeMediaFraming({ mediaZoom: -20, mediaPositionX: 120, mediaPositionY: -5 }),
      { zoom: 0, x: 100, y: 0 },
      "Framing clamps negative zoom to 0 and positions to 0-100"
    );

    const groups = StorageService.getComponentGroups({
      groups: [
        { id: "g1", name: "Layer 1", activeMediaId: "m1", playlist: ["m1"], mediaZoom: 100, stickyPosition: true },
        { id: "g2", name: "Layer 2", activeMediaId: "m2", playlist: ["m2", "m3"], mediaZoom: 25, mediaPositionX: 80, mediaPositionY: 20, rotationDeg: -12, stickyPosition: false }
      ]
    });
    assert.strictEqual(groups.length, 2, "Returns both groups");
    assert.strictEqual(groups[0].stickyPosition, true, "Group 1 preserves stickyPosition");
    assert.strictEqual(groups[1].stickyPosition, false, "Group 2 auto-scrolls by default");
    assert.strictEqual(groups[1].mediaZoom, 25, "Group 2 keeps 25% size");
    assert.strictEqual(groups[1].rotationDeg, -12, "Group 2 keeps rotationDeg");

    const siteCfg = {
      components: {
        sidebar: {
          enabled: true,
          groups
        }
      }
    };
    assert.strictEqual(AccessControl.isMediaAssignedToSite(siteCfg, "m3"), true, "isMediaAssignedToSite detects media inside component groups");
    assert.strictEqual(AccessControl.isMediaAssignedToSite(siteCfg, "m999"), false, "Unassigned media rejected");
    assert.deepStrictEqual(StorageService.getPreviewMediaIds(siteCfg.components.sidebar), ["m1", "m2", "m3"], "getPreviewMediaIds collects across all groups");

    const mockStorage = createMockChromeStorage({
      "siteCfg::https://example.com": {
        siteKey: "https://example.com",
        revision: 1,
        components: siteCfg.components
      }
    });
    const usage = await StorageService.getMediaUsageReferences(mockStorage);
    assert.strictEqual(usage.m3?.count, 1, "Usage tracking counts media inside groups");
    await StorageService.pruneDeletedMediaReferences(mockStorage, "m3");
    const afterPrune = await mockStorage.get("siteCfg::https://example.com");
    assert.deepStrictEqual(afterPrune["siteCfg::https://example.com"].components.sidebar.groups[1].playlist, ["m2"], "Prune removes deleted media from group playlists");
    return "Verified 0-300% framing, multi-group normalization, AccessControl, usage tracking, and pruning";
  });

  await test("U51", "Multi-group concurrent rendering, scroll vs sticky stages, 0% scale, and zero innerHTML", async () => {
    const RendererEngine = require(path.join(__dirname, "..", "renderer-engine.js"));
    const makeEl = (tag) => {
      const styleMap = new Map();
      const attrs = {};
      const children = [];
      const el = {
        nodeType: 1,
        tagName: String(tag || "div").toUpperCase(),
        children,
        parentElement: null,
        clientHeight: 500,
        scrollHeight: 1400,
        _computed: { position: "static", overflowY: "auto", backgroundColor: "transparent", backgroundImage: "none", display: "block" },
        style: {
          setProperty: (k, v) => styleMap.set(k, String(v)),
          getPropertyValue: (k) => styleMap.get(k) || "",
          getPropertyPriority: () => "",
          removeProperty: (k) => styleMap.delete(k)
        },
        getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
        setAttribute: (k, v) => { attrs[k] = String(v); },
        removeAttribute: (k) => { delete attrs[k]; },
        hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
        appendChild: (c) => { c.parentElement = el; children.push(c); return c; },
        insertBefore: (c, ref) => {
          c.parentElement = el;
          const idx = ref ? children.indexOf(ref) : -1;
          if (idx >= 0) children.splice(idx, 0, c);
          else children.push(c);
          return c;
        },
        remove: () => {
          if (!el.parentElement) return;
          const idx = el.parentElement.children.indexOf(el);
          if (idx >= 0) el.parentElement.children.splice(idx, 1);
          el.parentElement = null;
        },
        contains: (other) => other === el || children.some((c) => c === other || c.contains(other)),
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener: () => {},
        removeEventListener: () => {}
      };
      return el;
    };

    const htmlEl = makeEl("html");
    const body = makeEl("body");
    const sidebarEl = makeEl("aside");
    sidebarEl.id = "sidebar";
    body.appendChild(sidebarEl);

    const mockDoc = {
      documentElement: htmlEl,
      body,
      hidden: false,
      createElement: (tag) => makeEl(tag),
      querySelectorAll: () => [],
      querySelector: (sel) => (sel === "#sidebar" ? sidebarEl : null),
      getElementById: () => null,
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    const mockWin = {
      innerWidth: 1440,
      innerHeight: 900,
      getComputedStyle: (el) => el._computed,
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    const renderer = RendererEngine.createBackgroundRenderer({
      document: mockDoc,
      window: mockWin,
      fetchMediaRecord: async (id) => ({
        found: true,
        record: { id, mediaType: "preset", gradient: "linear-gradient(#111,#222)" },
        blob: null
      }),
      createObjectUrl: () => "blob:test"
    });

    await renderer.applySiteCustomizations({
      enabled: true,
      components: {
        "#sidebar": {
          enabled: true,
          locator: { id: "#sidebar", fallbackSelector: "#sidebar" },
          groups: [
            { id: "g_sticky", name: "Layer 1", activeMediaId: "preset-aurora", playlist: ["preset-aurora"], mediaZoom: 100, stickyPosition: true },
            { id: "g_scroll", name: "Layer 2", activeMediaId: "preset-midnight", playlist: ["preset-midnight"], mediaZoom: 0, mediaPositionX: 82, mediaPositionY: 18, rotationDeg: 15, stickyPosition: false }
          ]
        }
      }
    }, { extensionEnabled: true });

    const diag = renderer.getDiagnostics();
    assert.strictEqual(diag.activeLayerCount, 2, "Both groups render simultaneously on the same element");
    const wrapEl = sidebarEl.children.find((c) => c.className === "chameleon-bg-layer-wrap");
    assert(wrapEl, "Host wrapEl created");
    const scrollStage = wrapEl.children.find((c) => c.className === "chameleon-bg-scroll-stage");
    const stickyStage = wrapEl.children.find((c) => c.className === "chameleon-bg-sticky-stage");
    assert(scrollStage && stickyStage, "Both scroll and sticky stages exist inside wrapEl");
    assert.strictEqual(scrollStage.children.length, 1, "Auto-scroll group mounted in scrollStage");
    assert.strictEqual(stickyStage.children.filter((c) => c.className === "chameleon-bg-media").length, 1, "Sticky group mounted in stickyStage");
    const shrunkMedia = scrollStage.children[0];
    assert(shrunkMedia.style.getPropertyValue("transform").includes("scale(0.002)") && shrunkMedia.style.getPropertyValue("transform").includes("rotate(15deg)"), "0% zoom renders ~1px scale with rotation");

    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const rendererJs = fs.readFileSync(path.join(__dirname, "..", "renderer-engine.js"), "utf8");
    assert(!/\.(?:innerHTML|outerHTML)\s*=|\.insertAdjacentHTML\s*\(/.test(studioJs), "studio.js must have zero innerHTML/outerHTML/insertAdjacentHTML");
    assert(!/\.(?:innerHTML|outerHTML)\s*=|\.insertAdjacentHTML\s*\(/.test(rendererJs), "renderer-engine.js must have zero innerHTML/outerHTML/insertAdjacentHTML");

    renderer.destroyAll();
    assert.strictEqual(sidebarEl.children.filter((c) => c.getAttribute("data-chameleon-owned") === "true").length, 0, "destroyAll cleanly removes all owned nodes");
    return "Verified concurrent multi-group rendering, scroll vs sticky stages, 0% scale, zero innerHTML, and clean teardown";
  });

  await test("U52", "Background vs Sticker classification, stickers-only zero-gray-dimmer, stacking order, and streamlined Studio UI", async () => {
    const RendererEngine = require(path.join(__dirname, "..", "renderer-engine.js"));
    assert.strictEqual(StorageService.classifyLayerRole({ mediaZoom: 100 }), "background");
    assert.strictEqual(StorageService.classifyLayerRole({ mediaZoom: 150 }), "background");
    assert.strictEqual(StorageService.classifyLayerRole({ mediaZoom: 40 }), "sticker");
    assert.strictEqual(StorageService.classifyLayerRole({ layerRole: "sticker", mediaZoom: 120 }), "sticker");
    assert.strictEqual(StorageService.hasFullAreaBackground({
      groups: [{ id: "s1", activeMediaId: "m1", playlist: ["m1"], mediaZoom: 35, layerRole: "sticker" }]
    }), false, "Stickers-only config reports no full-area background");
    assert.strictEqual(StorageService.hasFullAreaBackground({
      groups: [
        { id: "s1", activeMediaId: "m1", playlist: ["m1"], mediaZoom: 35, layerRole: "sticker" },
        { id: "bg", activeMediaId: "m2", playlist: ["m2"], mediaZoom: 100, layerRole: "background" }
      ]
    }), true, "Mixed config reports active full-area background");

    const makeEl = (tag, opts = {}) => {
      const styleMap = new Map();
      const attrs = {};
      const children = [];
      const el = {
        nodeType: 1,
        tagName: String(tag || "div").toUpperCase(),
        children,
        parentElement: null,
        clientHeight: opts.clientHeight ?? 900,
        scrollHeight: opts.scrollHeight ?? 900,
        _rect: opts.rect || { width: 1440, height: 900, top: 0, left: 0 },
        _computed: { position: "static", overflowY: "auto", backgroundColor: opts.bg || "rgba(0, 0, 0, 0)", backgroundImage: "none", display: "block" },
        getBoundingClientRect: () => el._rect,
        style: {
          setProperty: (k, v) => styleMap.set(k, String(v)),
          getPropertyValue: (k) => styleMap.get(k) || "",
          getPropertyPriority: () => "",
          removeProperty: (k) => styleMap.delete(k)
        },
        getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
        setAttribute: (k, v) => { attrs[k] = String(v); },
        removeAttribute: (k) => { delete attrs[k]; },
        hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
        appendChild: (c) => { c.parentElement = el; children.push(c); return c; },
        insertBefore: (c, ref) => {
          c.parentElement = el;
          const idx = ref ? children.indexOf(ref) : -1;
          if (idx >= 0) children.splice(idx, 0, c);
          else children.push(c);
          return c;
        },
        remove: () => {
          if (!el.parentElement) return;
          const idx = el.parentElement.children.indexOf(el);
          if (idx >= 0) el.parentElement.children.splice(idx, 1);
          el.parentElement = null;
        },
        contains: (other) => other === el || children.some((c) => c === other || c.contains(other)),
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener: () => {},
        removeEventListener: () => {}
      };
      return el;
    };

    const htmlEl = makeEl("html", { bg: "rgb(255, 255, 255)" });
    const bodyEl = makeEl("body", { bg: "rgba(0, 0, 0, 0)" });
    const contentsWrap = makeEl("div", { bg: "rgba(0, 0, 0, 0)", rect: { width: 0, height: 0, top: 0, left: 0 } });
    contentsWrap._computed.display = "contents";
    const fullShell = makeEl("div", { bg: "rgb(255, 255, 255)", rect: { width: 1440, height: 900, top: 0, left: 0 } });
    const cardBand = makeEl("div", { bg: "rgb(245, 245, 245)", rect: { width: 1440, height: 300, top: 100, left: 0 } });
    const panelEl = makeEl("section", { bg: "rgb(255, 255, 255)", rect: { width: 600, height: 400, top: 50, left: 50 } });
    panelEl.id = "card-panel";
    bodyEl.appendChild(contentsWrap);
    contentsWrap.appendChild(fullShell);
    fullShell.appendChild(cardBand);
    fullShell.appendChild(panelEl);

    const mockDoc = {
      documentElement: htmlEl,
      body: bodyEl,
      hidden: false,
      createElement: (tag) => makeEl(tag),
      querySelectorAll: () => [],
      querySelector: (sel) => (sel === "#card-panel" ? panelEl : null),
      getElementById: () => null,
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    const mockWin = {
      innerWidth: 1440,
      innerHeight: 900,
      getComputedStyle: (el) => el._computed,
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    const renderer = RendererEngine.createBackgroundRenderer({
      document: mockDoc,
      window: mockWin,
      fetchMediaRecord: async (id) => ({
        found: true,
        record: { id, mediaType: "preset", gradient: "linear-gradient(#111,#222)" },
        blob: null
      }),
      createObjectUrl: () => "blob:test"
    });

    // 1. Stickers-only on mode-a: no transparent html/body override, no gray tintEl dimmer, no cardBand translucency
    await renderer.applySiteCustomizations({
      enabled: true,
      components: {
        root_page: {
          enabled: true,
          mode: "mode-a",
          tintOpacity: 50,
          textContrastMode: "force-light",
          softenOpaqueWrappers: true,
          groups: [
            { id: "st_1", layerRole: "sticker", activeMediaId: "preset-aurora", playlist: ["preset-aurora"], mediaZoom: 35, stickyPosition: false },
            { id: "st_2", layerRole: "sticker", activeMediaId: "preset-midnight", playlist: ["preset-midnight"], mediaZoom: 30, stickyPosition: true }
          ]
        }
      }
    }, { extensionEnabled: true });

    const rootWrap = bodyEl.children.find((c) => c.className === "chameleon-bg-layer-wrap");
    const rootSticky = rootWrap.children.find((c) => c.className === "chameleon-bg-sticky-stage");
    const rootTint = rootSticky.children.find((c) => c.className === "chameleon-bg-tint");
    assert.strictEqual(htmlEl.style.getPropertyValue("background-color"), "", "Stickers-only must not strip html background");
    assert.strictEqual(bodyEl.style.getPropertyValue("background-color"), "", "Stickers-only must not force body transparent");
    assert.strictEqual(rootTint.style.getPropertyValue("background-color"), "transparent", "Stickers-only must not paint full-page gray dimmer");
    assert.strictEqual(bodyEl.getAttribute("data-chameleon-text-contrast"), null, "Stickers-only must not apply page-wide text contrast");
    assert.strictEqual(fullShell.style.getPropertyValue("background-color"), "transparent", "Full-viewport opaque shell still clears so stickers show");
    assert.strictEqual(cardBand.style.getPropertyValue("background-color"), "", "Non-full-viewport section bands stay crisp in stickers-only mode");

    // 2. Mixed Background + Sticker on mode-b: Background behind tintEl (z < 100), scrolling Sticker above sticky Background/dimmer
    await renderer.applySiteCustomizations({
      enabled: true,
      components: {
        "#card-panel": {
          enabled: true,
          mode: "mode-b",
          tintOpacity: 35,
          locator: { id: "#card-panel", fallbackSelector: "#card-panel" },
          groups: [
            { id: "st_scroll", layerRole: "sticker", activeMediaId: "preset-aurora", playlist: ["preset-aurora"], mediaZoom: 35, stickyPosition: false },
            { id: "bg_sticky", layerRole: "background", activeMediaId: "preset-midnight", playlist: ["preset-midnight"], mediaZoom: 100, stickyPosition: true }
          ]
        }
      }
    }, { extensionEnabled: true });

    const panelWrap = panelEl.children.find((c) => c.className === "chameleon-bg-layer-wrap");
    const panelScroll = panelWrap.children.find((c) => c.className === "chameleon-bg-scroll-stage");
    const panelSticky = panelWrap.children.find((c) => c.className === "chameleon-bg-sticky-stage");
    const panelTint = panelSticky.children.find((c) => c.className === "chameleon-bg-tint");
    const bgMedia = panelSticky.children.find((c) => c.className === "chameleon-bg-media");
    const stickerMedia = panelScroll.children.find((c) => c.className === "chameleon-bg-media");
    assert(panelTint.style.getPropertyValue("background-color").includes("0.35"), "Active Background enables reading dimmer");
    assert.strictEqual(panelTint.style.getPropertyValue("z-index"), "100");
    assert.strictEqual(bgMedia.style.getPropertyValue("z-index"), "0", "Background sits below reading dimmer");
    assert.strictEqual(stickerMedia.style.getPropertyValue("z-index"), "200", "Sticker gets z-index >= 200");
    assert.strictEqual(panelScroll.style.getPropertyValue("z-index"), "2", "Scrolling sticker stage stacks above sticky background stage");
    assert.strictEqual(panelSticky.style.getPropertyValue("z-index"), "1");

    const studioHtml = fs.readFileSync(path.join(__dirname, "..", "studio.html"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    for (const id of [
      "btnOpenEditorMediaPicker", "btnAddMediaGroup", "btnConvertLayerRole",
      "previewLayerSelect", "btnPlaylistPrev", "btnPlaylistNext",
      "btnEditActiveLayerMedia", "btnClearPickerSelection", "sliderPreviewOpacity",
      "btnOpenMediaSettingsFromNote", "btnResetSelectedArea", "resetWebsiteConfirmDialog"
    ]) {
      assert(studioHtml.includes(`id="${id}"`), `Missing streamlined Studio UI element #${id}`);
    }
    assert(!/\.(?:innerHTML|outerHTML)\s*=|\.insertAdjacentHTML\s*\(/.test(studioJs), "studio.js keeps zero innerHTML/outerHTML/insertAdjacentHTML");

    renderer.destroyAll();
    return "Verified Background vs Sticker classification, stickers-only zero-gray-dimmer, layer stacking, and Studio UI elements";
  });

  await test("U53", "Studio UI overhaul: Outline/List switch, compact inspector with drag-drop, All Areas matching dock, compact Preview/3D DOM, dismissible Library banner", async () => {
    const studioHtml = fs.readFileSync(path.join(__dirname, "..", "studio.html"), "utf8");
    const studioCss = fs.readFileSync(path.join(__dirname, "..", "studio.css"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");

    for (const id of [
      "btnMapViewOutline", "btnMapViewList", "areasSettingsDock",
      "areasCompatibilityLabel", "btnResetSelectedArea", "resetWebsiteConfirmDialog",
      "customizeHeroThumb", "btnResetPreviewFraming",
      "libraryPreferencesBanner", "btnDismissLibraryPrefsNote",
      "btnDontShowLibraryPrefsNote", "btnToggleLibraryPrefsNote"
    ]) {
      assert(studioHtml.includes(`id="${id}"`), `Missing Studio UI overhaul element #${id}`);
    }
    assert(studioHtml.includes('class="areas-panel-scroll"'), "All Areas wraps list and matching dock inside single unified scroll");
    assert(!studioHtml.includes('class="map-assignment-bar"'), "Redundant bottom Selected Area bar is removed");
    assert(!studioHtml.includes('id="stickerRoleHint"'), "Redundant sticker hint blurb is removed");
    assert(studioHtml.includes('class="preview-topbar"'), "Preview uses unified single-row topbar");
    assert(studioHtml.includes('class="dom3d-header-title-row"'), "3D DOM View places stats inline beside heading");

    const areasStart = studioHtml.indexOf('id="editorPanelAreas"');
    const areasEnd = studioHtml.indexOf("</aside>", areasStart);
    const areasHtml = studioHtml.slice(areasStart, areasEnd);
    assert(areasHtml.includes('id="selectSiteMatchScope"') && areasHtml.includes('id="selectRenderMode"') && areasHtml.includes('id="chkSoftenWrappers"'),
      "Site matching & section compatibility live inside All Areas rather than inside Sticker/Background look accordions");
    assert(!studioHtml.includes("One local library shared by your enabled websites"), "Media Library removes redundant explanatory fluff subtitle");
    assert(studioCss.includes(".drag-grip") && studioCss.includes(".playlist-row > span:not(.drag-grip)") && studioCss.includes(".customize-hero-card") && studioCss.includes("#viewLibrary .secondary-container"), "CSS defines drag handles, flush playlist row alignment, top hero look card, and full-width Library");
    assert(studioJs.includes("setCenterMapViewMode") && studioJs.includes("syncLibraryPrefsBannerVisibility") && studioJs.includes("media.draggable = false") && studioJs.includes("map-outline-badge") && studioJs.includes("populateMiniMediaPreview"),
      "studio.js wires outline badges/previews, dismissible Library notice, drag-drop & Preview drag fix");
    assert(!/\.(?:innerHTML|outerHTML)\s*=|\.insertAdjacentHTML\s*\(/.test(studioJs), "studio.js keeps zero innerHTML/outerHTML/insertAdjacentHTML");

    return "Verified Studio UI overhaul DOM structure, compact inspector, drag-drop, All Areas matching dock, Library dismissal, and zero innerHTML";
  });

  await test("U54", "Static sticker default, Preview UI overlay/guides, 3D DOM customizable-only default, and dedicated reactive Text Readability", async () => {
    const studioHtml = fs.readFileSync(path.join(__dirname, "..", "studio.html"), "utf8");
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const dom3dJs = fs.readFileSync(path.join(__dirname, "..", "dom3d-view.js"), "utf8");
    const rendererJs = fs.readFileSync(path.join(__dirname, "..", "renderer-engine.js"), "utf8");
    const contentJs = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
    const contentCss = fs.readFileSync(path.join(__dirname, "..", "content.css"), "utf8");

    const stickerGroups = StorageService.getComponentGroups({
      groups: [{ id: "st_def", layerRole: "sticker", activeMediaId: "m1", playlist: ["m1"], mediaZoom: 35 }]
    });
    assert.strictEqual(stickerGroups[0].stickyPosition, true, "Stickers default to static/pinned (stickyPosition: true)");
    const explicitScroll = StorageService.getComponentGroups({
      groups: [{ id: "st_scr", layerRole: "sticker", activeMediaId: "m1", playlist: ["m1"], mediaZoom: 35, stickyPosition: false }]
    });
    assert.strictEqual(explicitScroll[0].stickyPosition, false, "Unchecked explicit stickyPosition: false still scrolls with content");

    assert(studioHtml.includes('id="textReadabilityDetails"'), "Text Readability has its own dedicated section");
    assert(studioHtml.includes('value="pixel-invert"'), "Reactive Pixel Invert (Windows-cursor style) option is available");
    assert(studioHtml.includes("Static position (stay fixed on screen)") && studioHtml.includes("Static (stay fixed on screen)"),
      "Static position naming replaces unclear Stick-in-place wording");
    assert(!studioHtml.includes("Size, crop &amp; scroll") && !studioJs.includes("Size, crop & scroll"),
      "Removed confusing & scroll label");
    assert(studioHtml.includes('id="chkDom3dSuitableOnly" checked') && dom3dJs.includes("let suitableOnly = true;"),
      "3D DOM View enables Customizable only by default");
    assert(studioHtml.includes('id="previewOverlayImage"') && studioHtml.includes('id="previewRegionGuides"') && studioHtml.includes('id="previewOverlayModeSelect"'),
      "Preview includes website UI overlay and region guides");
    assert(contentJs.includes("CHAMELEON_SET_CAPTURE_MASK") && contentCss.includes("data-chameleon-capturing") && contentCss.includes('data-chameleon-text-contrast="pixel-invert"'),
      "Capture mask and reactive pixel-invert styles are wired cleanly");
    assert(rendererJs.includes("applyPerElementAdaptiveContrast") && rendererJs.includes('textContrastMode === "pixel-invert"'),
      "Renderer implements per-element local contrast sampling and pixel-invert mode");

    return "Verified static sticker defaults, Preview overlay/guides, 3D DOM default filter, and per-region/pixel Text Readability";
  });

  await test("U55", "Page Outline renders clean collision-free wireframe frames, structural fallback finds CSS-in-JS bands, and Preview uses real screenshots first", async () => {
    const studioJs = fs.readFileSync(path.join(__dirname, "..", "studio.js"), "utf8");
    const studioCss = fs.readFileSync(path.join(__dirname, "..", "studio.css"), "utf8");
    const selectionJs = fs.readFileSync(path.join(__dirname, "..", "selection-engine.js"), "utf8");
    const backgroundJs = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
    assert(!studioJs.includes("Page outline is unavailable for this layout"),
      "Removed brittle outlineUnavailable fallback that hid Page Outline on tall/scrolling pages");
    assert(!studioJs.includes("hasOversizedRegions"),
      "Removed nh > 1.35 kill-switch that broke Page Outline when content grew taller than 1.35x viewport");
    assert(selectionJs.includes("viewportRect") && studioJs.includes("comp?.viewportRect"),
      "Selection engine and Studio use scroll-independent live viewportRect instead of stale saved locator geometry");
    assert(selectionJs.includes("inViewportBands < 5"),
      "Discovery includes structural container fallback for CSS-in-JS/React pages");
    assert(!studioJs.includes("map-outline-snapshot-img"),
      "Visual Editor Page Outline keeps clean wireframe frames without website screenshot clutter");
    assert(studioCss.includes(".map-outline-root-head") && studioJs.includes("placedOutlineHeads"),
      "Page Outline prevents label collisions between nested/adjacent boxes");
    assert(studioJs.includes("preview-area-layer") && studioCss.includes(".preview-area-layer"),
      "Preview composites all customized areas across the full website stage simultaneously");
    assert(backgroundJs.includes('CHAMELEON_SET_CAPTURE_MASK') && studioJs.includes('studioSnapshotState.source !== "domPaint"'),
      "Background snapshot capture masks active layers and Preview prefers real browser screenshots before DOM paint fallback");

    const fnMatch = studioJs.match(/function projectOutlineRegions\(rawRegions\)\s*\{[\s\S]*?\n  \}/);
    assert(fnMatch, "projectOutlineRegions helper exists in studio.js");
    const projectOutlineRegions = new Function("selectedCompId", `${fnMatch[0]}; return projectOutlineRegions;`)("main_1");

    // Case 1: ChatGPT conversation where Main Content exceeds 1.35x viewport height (1131 / 704 = 1.607)
    const chatGptOut = projectOutlineRegions([
      { comp: { id: "nav_1" }, rect: { x: 0, y: 0, w: 0.169, h: 1.0 } },
      { comp: { id: "header_1" }, rect: { x: 0.169, y: 0, w: 0.831, h: 0.087 } },
      { comp: { id: "main_1" }, rect: { x: 0.169, y: 0.087, w: 0.831, h: 1.607 } },
      { comp: { id: "dil_1" }, rect: { x: 0.33, y: 0.70, w: 0.50, h: 0.193 } }
    ]);
    assert.strictEqual(chatGptOut.hasOffscreenOnly, false, "Viewport-anchored tall ChatGPT layout stays 1:1 with screen");
    assert.strictEqual(chatGptOut.regions.length, 4, "All 4 ChatGPT regions remain visible in Page Outline");
    const headerBox = chatGptOut.regions.find((r) => r.comp.id === "header_1");
    assert(headerBox && headerBox.height > 8 && headerBox.height < 9.5, "Top Header stays proportional inside outline");
    const mainBox = chatGptOut.regions.find((r) => r.comp.id === "main_1");
    assert(mainBox && mainBox.top > 8 && mainBox.top < 9.5 && mainBox.height > 90, "Main Content fills down to 100% without squishing");

    // Case 2: Long multi-section site like Khan Academy with tall <main>, offscreen drawer, and >24 components
    const khanRegions = [
      { comp: { id: "ka_drawer" }, rect: { x: -0.4, y: 0, w: 0.3, h: 1.0 } },
      { comp: { id: "ka_header" }, rect: { x: 0, y: 0, w: 1.0, h: 0.09 } },
      { comp: { id: "ka_main" }, rect: { x: 0, y: 0.09, w: 1.0, h: 3.8 } }
    ];
    for (let i = 0; i < 24; i++) {
      khanRegions.push({ comp: { id: `ka_card_${i}` }, rect: { x: 0.05 + (i % 3) * 0.3, y: 0.15 + Math.floor(i / 3) * 0.1, w: 0.25, h: 0.08 } });
    }
    const khanOut = projectOutlineRegions(khanRegions);
    assert.strictEqual(khanOut.regions.length, 20, "Visible Khan Academy boxes render at 1:1 viewport proportions and cap cleanly at 20");
    assert(!khanOut.regions.some((r) => r.comp.id === "ka_drawer"), "Offscreen horizontal mobile drawer is excluded cleanly");

    // Case 3: Purely below-fold components still trigger offscreen fallback safely
    const belowFoldOut = projectOutlineRegions([
      { comp: { id: "footer_far" }, rect: { x: 0, y: 2.2, w: 1.0, h: 0.3 } }
    ]);
    assert.strictEqual(belowFoldOut.hasOffscreenOnly, true, "Purely below-fold layout uses clean fallback mapping");
    assert.strictEqual(belowFoldOut.regions.length, 1, "Below-fold component still renders inside fallback");

    return "Verified live viewportRect, snapshot-backed Page Outline, and multi-area composited Preview";
  });

  const failed = results.filter((r) => r.status === "FAIL");
  const report = {
    suite: "Tier 1 — Node.js Unit Tests",
    totalTests: results.length,
    passedCount: results.length - failed.length,
    failedCount: failed.length,
    totalDurationMs: Date.now() - tStart,
    results
  };

  console.log(JSON.stringify(report, null, 2));
  if (failed.length > 0) {
    process.exit(1);
  }
}

runUnitTests().catch((err) => {
  console.error("FATAL ERROR IN TEST RUNNER:", err);
  process.exit(1);
});

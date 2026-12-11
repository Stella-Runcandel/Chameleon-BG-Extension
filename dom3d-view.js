(function (globalScope) {
  "use strict";

  const DEFAULT_CAMERA = {
    yaw: -0.58,
    pitch: 0.62,
    zoom: 0.88,
    panX: 0,
    panY: 22
  };

  const CAMERA_PRESETS = {
    iso: { yaw: -0.58, pitch: 0.62, zoom: 0.88, panX: 0, panY: 22 },
    top: { yaw: 0.0, pitch: 1.42, zoom: 0.9, panX: 0, panY: 16 },
    side: { yaw: -1.18, pitch: 0.24, zoom: 0.95, panX: 0, panY: 16 },
    front: { yaw: 0.0, pitch: 0.05, zoom: 0.9, panX: 0, panY: 16 }
  };

  const LANDMARK_TAGS = new Set(["header", "nav", "main", "aside", "footer", "section", "article"]);
  const INTERACTIVE_TAGS = new Set(["button", "a", "input", "select", "textarea", "form", "label"]);
  const MEDIA_TAGS = new Set(["img", "video", "picture", "svg", "canvas", "audio", "iframe"]);

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function parseRgba(str) {
    if (!str || typeof str !== "string") return null;
    const m = str.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!m) return null;
    return {
      r: Number(m[1]),
      g: Number(m[2]),
      b: Number(m[3]),
      a: m[4] === undefined ? 1 : Number(m[4])
    };
  }

  function depthColor(depth, isLight) {
    const hue = (195 + depth * 28) % 360;
    const sat = isLight ? 68 : 74;
    const light = isLight ? Math.max(38, 62 - depth * 2) : Math.min(68, 42 + depth * 2.5);
    return {
      fill: `hsla(${hue}, ${sat}%, ${light}%, 0.44)`,
      side: `hsla(${hue}, ${sat}%, ${Math.max(18, light - 16)}%, 0.68)`,
      stroke: `hsla(${hue}, ${Math.min(95, sat + 14)}%, ${isLight ? Math.max(24, light - 18) : Math.min(82, light + 20)}%, 0.88)`
    };
  }

  function suitabilityColor(node, isLight) {
    const mode = node?.suitability?.recommendedMode || "none";
    if (mode === "mode-a") {
      return isLight
        ? { fill: "rgba(16, 185, 129, 0.34)", side: "rgba(5, 150, 105, 0.58)", stroke: "rgba(4, 120, 87, 0.9)" }
        : { fill: "rgba(16, 185, 129, 0.36)", side: "rgba(5, 150, 105, 0.62)", stroke: "rgba(52, 211, 153, 0.92)" };
    }
    if (mode === "mode-b") {
      return isLight
        ? { fill: "rgba(124, 58, 237, 0.30)", side: "rgba(109, 40, 217, 0.56)", stroke: "rgba(91, 33, 182, 0.88)" }
        : { fill: "rgba(139, 92, 246, 0.36)", side: "rgba(109, 40, 217, 0.64)", stroke: "rgba(167, 139, 250, 0.92)" };
    }
    if (mode === "mode-c") {
      return isLight
        ? { fill: "rgba(217, 119, 6, 0.30)", side: "rgba(180, 83, 9, 0.56)", stroke: "rgba(146, 64, 14, 0.9)" }
        : { fill: "rgba(245, 158, 11, 0.34)", side: "rgba(217, 119, 6, 0.60)", stroke: "rgba(251, 191, 36, 0.92)" };
    }
    return isLight
      ? { fill: "rgba(148, 163, 184, 0.22)", side: "rgba(100, 116, 139, 0.42)", stroke: "rgba(100, 116, 139, 0.62)" }
      : { fill: "rgba(100, 116, 139, 0.22)", side: "rgba(71, 85, 105, 0.44)", stroke: "rgba(148, 163, 184, 0.48)" };
  }

  function typeColor(node, isLight) {
    const tag = node?.tag || "div";
    if (tag === "body") {
      return isLight
        ? { fill: "rgba(16, 185, 129, 0.24)", side: "rgba(5, 150, 105, 0.5)", stroke: "rgba(4, 120, 87, 0.85)" }
        : { fill: "rgba(16, 185, 129, 0.24)", side: "rgba(5, 150, 105, 0.5)", stroke: "rgba(52, 211, 153, 0.88)" };
    }
    if (LANDMARK_TAGS.has(tag)) {
      return isLight
        ? { fill: "rgba(2, 132, 199, 0.32)", side: "rgba(3, 105, 161, 0.58)", stroke: "rgba(3, 105, 161, 0.9)" }
        : { fill: "rgba(56, 189, 248, 0.32)", side: "rgba(2, 132, 199, 0.58)", stroke: "rgba(125, 211, 252, 0.92)" };
    }
    if (INTERACTIVE_TAGS.has(tag)) {
      return isLight
        ? { fill: "rgba(219, 39, 119, 0.28)", side: "rgba(190, 24, 93, 0.54)", stroke: "rgba(157, 23, 77, 0.88)" }
        : { fill: "rgba(244, 114, 182, 0.34)", side: "rgba(219, 39, 119, 0.6)", stroke: "rgba(249, 168, 212, 0.92)" };
    }
    if (MEDIA_TAGS.has(tag)) {
      return isLight
        ? { fill: "rgba(217, 119, 6, 0.30)", side: "rgba(180, 83, 9, 0.56)", stroke: "rgba(146, 64, 14, 0.9)" }
        : { fill: "rgba(251, 191, 36, 0.32)", side: "rgba(217, 119, 6, 0.58)", stroke: "rgba(253, 224, 71, 0.92)" };
    }
    return depthColor(node.depth || 0, isLight);
  }

  function liveColor(node, isLight) {
    const parsed = parseRgba(node?.bgColor);
    if (parsed && parsed.a > 0.05) {
      const alpha = clamp(parsed.a * 0.72, 0.26, 0.78);
      return {
        fill: `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${alpha.toFixed(2)})`,
        side: `rgba(${Math.max(0, parsed.r - 35)}, ${Math.max(0, parsed.g - 35)}, ${Math.max(0, parsed.b - 35)}, 0.72)`,
        stroke: isLight ? "rgba(30, 41, 59, 0.58)" : "rgba(226, 232, 240, 0.62)"
      };
    }
    return isLight
      ? { fill: "rgba(148, 163, 184, 0.16)", side: "rgba(100, 116, 139, 0.32)", stroke: "rgba(71, 85, 105, 0.45)" }
      : { fill: "rgba(148, 163, 184, 0.14)", side: "rgba(71, 85, 105, 0.34)", stroke: "rgba(148, 163, 184, 0.42)" };
  }

  function pointInQuad(px, py, pts) {
    // Winding / cross-product test for convex projected 2D quad [p0, p1, p2, p3]
    let pos = 0;
    let neg = 0;
    let twiceArea = 0;
    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      twiceArea += a.x * b.y - b.x * a.y;
      const cross = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
      if (cross > 0) pos++;
      else if (cross < 0) neg++;
      if (pos > 0 && neg > 0) return false;
    }
    if (Math.abs(twiceArea) < 1e-3) return false;
    return pos > 0 || neg > 0;
  }

  function formatModeLabel(suitability) {
    if (!suitability) return "Unknown";
    if (suitability.recommendedMode === "mode-a") return "Whole Website · Full Backdrop";
    if (suitability.recommendedMode === "mode-b") return "Layered Section · Recommended";
    if (suitability.recommendedMode === "mode-c") return "Simple Section · Images Only";
    return suitability.badgeText || "Not Suitable";
  }

  function createDom3dController() {
    let bridge = null;
    let initialized = false;
    let isViewActive = false;
    let snapshot = null;
    let nodeByUid = new Map();
    let childrenByUid = new Map();
    let hoveredUid = null;
    let selectedUid = null;
    let projectedRenderList = [];

    let camera = { ...DEFAULT_CAMERA };
    let animTargetCamera = null;
    let animFrameId = null;

    let explodeSpacing = 24;
    let colorMode = "depth";
    let searchQuery = "";
    let minDepth = 0;
    let maxDepth = 20;
    let suitableOnly = true;

    let isDragging = false;
    let dragMode = "orbit"; // "orbit" | "pan"
    let dragStartX = 0;
    let dragStartY = 0;
    let dragLastX = 0;
    let dragLastY = 0;
    let dragDistance = 0;
    let pointerX = 0;
    let pointerY = 0;

    let resizeObserver = null;
    let canvasWidth = 800;
    let canvasHeight = 520;
    let captureInFlight = false;
    let captureRequestSeq = 0;
    let lastTooltipUid = null;

    function getEl(id) {
      return document.getElementById(id);
    }

    function isLightTheme() {
      return document.documentElement.dataset.studioTheme === "light";
    }

    function indexSnapshot(snap) {
      nodeByUid = new Map();
      childrenByUid = new Map();
      if (!snap || !Array.isArray(snap.nodes)) return;
      for (const node of snap.nodes) {
        nodeByUid.set(node.uid, node);
        if (!childrenByUid.has(node.uid)) childrenByUid.set(node.uid, []);
      }
      for (const node of snap.nodes) {
        if (node.parentUid && childrenByUid.has(node.parentUid)) {
          childrenByUid.get(node.parentUid).push(node.uid);
        }
      }
    }

    function syncDepthControls() {
      const snapMax = snapshot ? Math.max(0, Number(snapshot.maxDepth) || 0) : 12;
      const minSlider = getEl("dom3dMinDepth");
      const maxSlider = getEl("dom3dMaxDepth");
      if (minSlider) {
        minSlider.max = String(snapMax);
        minDepth = clamp(minDepth, 0, snapMax);
        minSlider.value = String(minDepth);
      }
      if (maxSlider) {
        maxSlider.max = String(snapMax);
        maxDepth = snapshot ? snapMax : 12;
        maxSlider.value = String(maxDepth);
      }
      updateFilterReadouts();
    }

    function updateFilterReadouts() {
      const explodeVal = getEl("dom3dExplodeVal");
      if (explodeVal) explodeVal.textContent = `${explodeSpacing}px`;
      const depthVal = getEl("dom3dDepthRangeVal");
      if (depthVal) depthVal.textContent = `${minDepth}–${maxDepth}`;
    }

    function setEmptyState(visible, title, detail, showRefresh = true) {
      const emptyEl = getEl("dom3dEmptyState");
      const titleEl = getEl("dom3dEmptyTitle");
      const detailEl = getEl("dom3dEmptyDetail");
      const retryBtn = getEl("btnDom3dEmptyRefresh");
      if (!emptyEl) return;
      emptyEl.hidden = !visible;
      if (titleEl && title) titleEl.textContent = title;
      if (detailEl && detail) detailEl.textContent = detail;
      if (retryBtn) retryBtn.hidden = !showRefresh;
    }

    function updateHeaderMeta() {
      const metaEl = getEl("dom3dSnapshotMeta");
      if (!metaEl) return;
      if (!snapshot || !Array.isArray(snapshot.nodes) || snapshot.nodes.length === 0) {
        const ctx = bridge?.getContext ? bridge.getContext() : null;
        metaEl.textContent = ctx?.targetSiteKey
          ? `Target: ${ctx.targetSiteKey} • No snapshot captured yet`
          : "Attach a live website tab to inspect its 3D DOM hierarchy.";
        return;
      }
      const suitableCount = snapshot.nodes.filter((n) => n.suitability?.suitable).length;
      const timeStr = new Date(snapshot.capturedAt || Date.now()).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      });
      const truncNote = snapshot.truncated ? ` (top ${snapshot.nodes.length} of ${snapshot.totalVisited}+)` : "";
      metaEl.textContent = `${snapshot.nodes.length} elements${truncNote} • ${suitableCount} customizable • Max depth ${snapshot.maxDepth} • Captured ${timeStr}`;
    }

    function nodeMatchesSearch(node, query) {
      if (!query) return true;
      const hay = `${node.tag} ${node.id} ${(node.classes || []).join(" ")} ${node.selector} ${node.label} ${node.textSnippet || ""}`.toLowerCase();
      return hay.includes(query);
    }

    function getVisibleFilteredNodes() {
      if (!snapshot || !Array.isArray(snapshot.nodes)) return [];
      const q = searchQuery.trim().toLowerCase();
      const out = [];
      for (const node of snapshot.nodes) {
        if (node.depth < minDepth || node.depth > maxDepth) continue;
        if (suitableOnly && !node.suitability?.suitable) continue;
        const matched = nodeMatchesSearch(node, q);
        if (q && !matched && node.uid !== selectedUid && node.depth > 0) continue;
        out.push({ node, searchMatched: matched });
      }
      return out;
    }

    function projectPoint(wx, wy, wz, halfW, halfH, cosY, sinY, cosP, sinP) {
      // Rotate around Y (yaw), then X (pitch)
      const x1 = wx * cosY - wz * sinY;
      const z1 = wx * sinY + wz * cosY;
      const y2 = wy * cosP - z1 * sinP;
      const z2 = wy * sinP + z1 * cosP;

      const fov = 980;
      const camDist = 920 / Math.max(0.25, camera.zoom);
      const depth = camDist - z2;
      if (depth < 40) return null;
      const scale = fov / depth;
      return {
        x: halfW + camera.panX + x1 * scale,
        y: halfH + camera.panY + y2 * scale,
        z: z2,
        scale
      };
    }

    function draw3dScene() {
      const canvas = getEl("dom3dCanvas");
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.max(200, Math.round(canvasWidth));
      const targetH = Math.max(200, Math.round(canvasHeight));
      if (canvas.width !== Math.round(targetW * dpr) || canvas.height !== Math.round(targetH * dpr)) {
        canvas.width = Math.round(targetW * dpr);
        canvas.height = Math.round(targetH * dpr);
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, targetW, targetH);

      const light = isLightTheme();
      // Subtle spatial grid backdrop
      const grad = ctx.createRadialGradient(
        targetW * 0.5, targetH * 0.45, 30,
        targetW * 0.5, targetH * 0.5, Math.max(targetW, targetH) * 0.72
      );
      if (light) {
        grad.addColorStop(0, "#eef3f8");
        grad.addColorStop(1, "#dce5ee");
      } else {
        grad.addColorStop(0, "#152232");
        grad.addColorStop(1, "#0b111b");
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, targetW, targetH);

      if (!snapshot || !Array.isArray(snapshot.nodes) || snapshot.nodes.length === 0) {
        projectedRenderList = [];
        ctx.restore();
        return;
      }

      const vp = snapshot.viewport || { width: 1280, height: 800, docWidth: 1280, docHeight: 1600 };
      const refW = Math.max(vp.width || 1280, 320);
      const rawDocH = Math.max(vp.height || 800, vp.docHeight || vp.height || 800);
      const refH = Math.min(rawDocH, Math.max((vp.height || 800) * 2.6, 2000));

      const worldW = 560;
      const worldH = worldW * clamp(refH / refW, 0.52, 1.9);
      const halfW = targetW * 0.5;
      const halfH = targetH * 0.5;
      const cosY = Math.cos(camera.yaw);
      const sinY = Math.sin(camera.yaw);
      const cosP = Math.cos(camera.pitch);
      const sinP = Math.sin(camera.pitch);

      // Draw subtle base plane grid under depth 0
      const gridZ = -((snapshot.maxDepth || 4) * explodeSpacing) * 0.45;
      ctx.strokeStyle = light ? "rgba(71, 85, 105, 0.14)" : "rgba(148, 163, 184, 0.10)";
      ctx.lineWidth = 1;
      const gridStep = 80;
      const gridHalfW = worldW * 0.6;
      const gridHalfH = worldH * 0.6;
      for (let gx = -gridHalfW; gx <= gridHalfW + 1; gx += gridStep) {
        const a = projectPoint(gx, -gridHalfH, gridZ - 14, halfW, halfH, cosY, sinY, cosP, sinP);
        const b = projectPoint(gx, gridHalfH, gridZ - 14, halfW, halfH, cosY, sinY, cosP, sinP);
        if (a && b) {
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
      for (let gy = -gridHalfH; gy <= gridHalfH + 1; gy += gridStep) {
        const a = projectPoint(-gridHalfW, gy, gridZ - 14, halfW, halfH, cosY, sinY, cosP, sinP);
        const b = projectPoint(gridHalfW, gy, gridZ - 14, halfW, halfH, cosY, sinY, cosP, sinP);
        if (a && b) {
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }

      const items = getVisibleFilteredNodes();
      const slabThickness = clamp(explodeSpacing * 0.24, 2.5, 9);
      const zCenterOffset = ((snapshot.maxDepth || 4) * explodeSpacing) * 0.45;
      const qActive = Boolean(searchQuery.trim());

      const drawList = [];
      for (const { node, searchMatched } of items) {
        const r = node.rect || { left: 0, top: 0, width: refW, height: refH };
        const nx1 = clamp(r.left / refW, -0.15, 1.15);
        const ny1 = clamp(r.top / refH, -0.1, 1.05);
        const nx2 = clamp((r.left + r.width) / refW, nx1 + 0.008, 1.15);
        const ny2 = clamp((r.top + r.height) / refH, ny1 + 0.008, 1.08);

        const x0 = (nx1 - 0.5) * worldW;
        const x1 = (nx2 - 0.5) * worldW;
        const y0 = (ny1 - 0.5) * worldH;
        const y1 = (ny2 - 0.5) * worldH;
        const zTop = node.depth * explodeSpacing - zCenterOffset;
        const zBot = zTop - slabThickness;

        const t0 = projectPoint(x0, y0, zTop, halfW, halfH, cosY, sinY, cosP, sinP);
        const t1 = projectPoint(x1, y0, zTop, halfW, halfH, cosY, sinY, cosP, sinP);
        const t2 = projectPoint(x1, y1, zTop, halfW, halfH, cosY, sinY, cosP, sinP);
        const t3 = projectPoint(x0, y1, zTop, halfW, halfH, cosY, sinY, cosP, sinP);
        if (!t0 || !t1 || !t2 || !t3) continue;

        const b0 = projectPoint(x0, y0, zBot, halfW, halfH, cosY, sinY, cosP, sinP);
        const b1 = projectPoint(x1, y0, zBot, halfW, halfH, cosY, sinY, cosP, sinP);
        const b2 = projectPoint(x1, y1, zBot, halfW, halfH, cosY, sinY, cosP, sinP);
        const b3 = projectPoint(x0, y1, zBot, halfW, halfH, cosY, sinY, cosP, sinP);

        const avgZ = (t0.z + t1.z + t2.z + t3.z) * 0.25;
        drawList.push({
          node,
          searchMatched,
          top: [t0, t1, t2, t3],
          bot: (b0 && b1 && b2 && b3) ? [b0, b1, b2, b3] : null,
          avgZ
        });
      }

      // Painter's algorithm: draw farthest (smallest z) first, tie-break by DOM depth
      drawList.sort((a, b) => {
        if (Math.abs(a.avgZ - b.avgZ) > 0.5) return a.avgZ - b.avgZ;
        return a.node.depth - b.node.depth;
      });

      for (const item of drawList) {
        const { node, top, bot, searchMatched } = item;
        const isSelected = node.uid === selectedUid;
        const isHovered = node.uid === hoveredUid;

        let palette;
        if (colorMode === "suitability") palette = suitabilityColor(node, light);
        else if (colorMode === "type") palette = typeColor(node, light);
        else if (colorMode === "live") palette = liveColor(node, light);
        else palette = depthColor(node.depth, light);

        const dimmed = qActive && !searchMatched && !isSelected;

        ctx.save();
        if (dimmed) ctx.globalAlpha = 0.22;

        // Draw subtle extruded side walls for 3D thickness
        if (bot && explodeSpacing >= 8) {
          ctx.fillStyle = isSelected
            ? "rgba(56, 189, 248, 0.55)"
            : palette.side;
          // Draw bottom/right/left/top walls when visible
          const sideEdges = [[0, 1], [1, 2], [2, 3], [3, 0]];
          for (const [i, j] of sideEdges) {
            ctx.beginPath();
            ctx.moveTo(top[i].x, top[i].y);
            ctx.lineTo(top[j].x, top[j].y);
            ctx.lineTo(bot[j].x, bot[j].y);
            ctx.lineTo(bot[i].x, bot[i].y);
            ctx.closePath();
            ctx.fill();
          }
        }

        // Draw top face
        ctx.beginPath();
        ctx.moveTo(top[0].x, top[0].y);
        ctx.lineTo(top[1].x, top[1].y);
        ctx.lineTo(top[2].x, top[2].y);
        ctx.lineTo(top[3].x, top[3].y);
        ctx.closePath();

        if (isSelected) {
          ctx.fillStyle = light ? "rgba(112, 68, 170, 0.42)" : "rgba(56, 189, 248, 0.44)";
        } else if (isHovered) {
          ctx.fillStyle = light ? "rgba(112, 68, 170, 0.28)" : "rgba(167, 139, 250, 0.42)";
        } else {
          ctx.fillStyle = palette.fill;
        }
        ctx.fill();

        // Border stroke
        if (isSelected) {
          ctx.lineWidth = 2.6;
          ctx.strokeStyle = light ? "#6d28d9" : "#38bdf8";
        } else if (isHovered) {
          ctx.lineWidth = 2.0;
          ctx.strokeStyle = light ? "#7c3aed" : "#e0e7ff";
        } else if (node.isCustomized) {
          ctx.lineWidth = 2.0;
          ctx.strokeStyle = "#10b981";
        } else {
          ctx.lineWidth = node.depth === 0 ? 1.5 : 1.0;
          ctx.strokeStyle = palette.stroke;
        }
        ctx.stroke();

        // Draw compact label on larger/selected/hovered cards
        const edgeW = Math.hypot(top[1].x - top[0].x, top[1].y - top[0].y);
        const edgeH = Math.hypot(top[3].x - top[0].x, top[3].y - top[0].y);
        if ((edgeW > 72 && edgeH > 26 && (node.depth <= 3 || node.isCustomized)) || isSelected || isHovered) {
          const cx = (top[0].x + top[1].x + top[2].x + top[3].x) * 0.25;
          const cy = (top[0].y + top[1].y + top[2].y + top[3].y) * 0.25;
          const labelText = node.isCustomized
            ? `★ ${node.selector}`
            : (isSelected || isHovered ? node.selector : node.tag);
          ctx.font = isSelected || isHovered
            ? "600 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif"
            : "500 10px -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif";
          const metrics = ctx.measureText(labelText);
          const padX = 5;
          const boxW = Math.min(180, metrics.width + padX * 2);
          const boxH = 17;
          ctx.fillStyle = isSelected
            ? (light ? "rgba(76, 29, 149, 0.92)" : "rgba(15, 23, 42, 0.92)")
            : (light ? "rgba(255, 255, 255, 0.84)" : "rgba(15, 23, 42, 0.78)");
          ctx.fillRect(cx - boxW * 0.5, cy - boxH * 0.5, boxW, boxH);
          ctx.fillStyle = isSelected
            ? "#ffffff"
            : (node.isCustomized ? "#10b981" : (light ? "#0f172a" : "#f1f5f9"));
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(labelText.slice(0, 26), cx, cy + 0.5);
        }

        ctx.restore();
      }

      projectedRenderList = drawList;
      ctx.restore();
    }

    function hitTestCanvas(localX, localY) {
      // Iterate in reverse painter's order (front-to-back)
      for (let i = projectedRenderList.length - 1; i >= 0; i--) {
        const item = projectedRenderList[i];
        if (pointInQuad(localX, localY, item.top)) {
          return item.node;
        }
      }
      return null;
    }

    function updateHoverTooltip(node, localX, localY) {
      const tip = getEl("dom3dTooltip");
      if (!tip) return;
      if (!node || isDragging) {
        tip.hidden = true;
        lastTooltipUid = null;
        return;
      }
      tip.hidden = false;
      if (node.uid !== lastTooltipUid) {
        lastTooltipUid = node.uid;
        tip.replaceChildren();

        const selEl = document.createElement("strong");
        selEl.className = "dom3d-tip-selector";
        selEl.textContent = node.selector || `<${node.tag}>`;

        const metaEl = document.createElement("span");
        metaEl.className = "dom3d-tip-meta";
        metaEl.textContent = `${node.rect?.width || 0}×${node.rect?.height || 0}px • Depth ${node.depth}`;

        const suitEl = document.createElement("span");
        suitEl.className = `dom3d-tip-badge ${node.suitability?.suitable ? "is-suitable" : "is-unsuitable"}`;
        suitEl.textContent = formatModeLabel(node.suitability);

        tip.append(selEl, metaEl, suitEl);
      }

      const left = clamp(localX + 16, 10, Math.max(10, canvasWidth - 250));
      const top = clamp(localY + 14, 10, Math.max(10, canvasHeight - 84));
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    }

    function findNearestSuitableAncestor(node) {
      let curr = node?.parentUid ? nodeByUid.get(node.parentUid) : null;
      while (curr) {
        if (curr.suitability?.suitable) return curr;
        curr = curr.parentUid ? nodeByUid.get(curr.parentUid) : null;
      }
      return nodeByUid.get("n_0") || null;
    }

    function renderInspector() {
      const emptyBox = getEl("dom3dInspectorEmpty");
      const detailBox = getEl("dom3dInspectorDetail");
      if (!emptyBox || !detailBox) return;

      const node = selectedUid ? nodeByUid.get(selectedUid) : null;
      if (!node) {
        emptyBox.hidden = false;
        detailBox.hidden = true;
        return;
      }

      emptyBox.hidden = true;
      detailBox.hidden = false;

      const labelEl = getEl("dom3dSelLabel");
      const selectorEl = getEl("dom3dSelSelector");
      const suitBadgeEl = getEl("dom3dSelSuitBadge");
      const suitReasonEl = getEl("dom3dSelSuitReason");
      const dimsEl = getEl("dom3dSelDims");
      const depthEl = getEl("dom3dSelDepth");
      const catEl = getEl("dom3dSelCategory");
      const bgSwatchEl = getEl("dom3dSelBgSwatch");
      const bgValEl = getEl("dom3dSelBgVal");
      const txtSwatchEl = getEl("dom3dSelTextSwatch");
      const txtValEl = getEl("dom3dSelTextVal");
      const snippetRow = getEl("dom3dSelSnippetRow");
      const snippetEl = getEl("dom3dSelSnippet");
      const locatorEl = getEl("dom3dSelLocator");
      const navContainer = getEl("dom3dSelHierarchyNav");
      const btnTarget = getEl("btnDom3dTargetElement");
      const btnJumpSuitable = getEl("btnDom3dJumpSuitable");

      if (labelEl) labelEl.textContent = node.label || `<${node.tag}>`;
      if (selectorEl) selectorEl.textContent = node.selector || `<${node.tag}>`;

      const suitable = Boolean(node.suitability?.suitable);
      if (suitBadgeEl) {
        suitBadgeEl.textContent = node.isCustomized
          ? `${formatModeLabel(node.suitability)} • Customized`
          : formatModeLabel(node.suitability);
        suitBadgeEl.className = `dom3d-suit-pill ${suitable ? "suitable" : "unsuitable"}`;
      }
      if (suitReasonEl) {
        suitReasonEl.textContent = node.suitability?.reason || "";
      }

      if (dimsEl) dimsEl.textContent = `${node.rect?.width || 0} × ${node.rect?.height || 0} px (x:${node.rect?.left || 0}, y:${node.rect?.top || 0})`;
      if (depthEl) depthEl.textContent = `Level ${node.depth}`;
      if (catEl) catEl.textContent = node.category || "Element";

      if (bgSwatchEl) bgSwatchEl.style.backgroundColor = node.bgColor || "transparent";
      if (bgValEl) bgValEl.textContent = node.bgColor || "transparent";
      if (txtSwatchEl) txtSwatchEl.style.backgroundColor = node.textColor || "transparent";
      if (txtValEl) txtValEl.textContent = node.textColor || "inherit";

      if (snippetRow && snippetEl) {
        if (node.textSnippet) {
          snippetRow.hidden = false;
          snippetEl.textContent = `"${node.textSnippet}"`;
        } else {
          snippetRow.hidden = true;
        }
      }

      if (locatorEl) {
        locatorEl.textContent = node.locator?.fallbackSelector || node.selector || node.compId || "";
      }

      if (btnTarget) {
        btnTarget.disabled = !suitable;
        btnTarget.textContent = node.isCustomized ? "Edit Customized Element" : "Target & Customize Element";
      }

      if (btnJumpSuitable) {
        if (!suitable) {
          const ancestor = findNearestSuitableAncestor(node);
          if (ancestor && ancestor.uid !== node.uid) {
            btnJumpSuitable.hidden = false;
            btnJumpSuitable.textContent = `Select parent container (${ancestor.selector})`;
            btnJumpSuitable.dataset.targetUid = ancestor.uid;
          } else {
            btnJumpSuitable.hidden = true;
          }
        } else {
          btnJumpSuitable.hidden = true;
        }
      }

      // Build Parent & Children quick navigation pills
      if (navContainer) {
        navContainer.replaceChildren();
        const parentNode = node.parentUid ? nodeByUid.get(node.parentUid) : null;
        if (parentNode) {
          const pBtn = document.createElement("button");
          pBtn.type = "button";
          pBtn.className = "btn btn-sm dom3d-nav-chip";
          pBtn.textContent = `↑ Parent: ${parentNode.selector}`;
          pBtn.addEventListener("click", () => selectNode(parentNode.uid, true));
          navContainer.appendChild(pBtn);
        }
        const childUids = childrenByUid.get(node.uid) || [];
        for (const cuid of childUids.slice(0, 6)) {
          const child = nodeByUid.get(cuid);
          if (!child) continue;
          const cBtn = document.createElement("button");
          cBtn.type = "button";
          cBtn.className = "btn btn-sm dom3d-nav-chip";
          cBtn.textContent = `↓ ${child.selector}`;
          cBtn.addEventListener("click", () => selectNode(child.uid, true));
          navContainer.appendChild(cBtn);
        }
        if (childUids.length > 6) {
          const more = document.createElement("span");
          more.className = "dom3d-nav-more";
          more.textContent = `+${childUids.length - 6} more children`;
          navContainer.appendChild(more);
        }
      }
    }

    function selectNode(uid, flashLive = false) {
      selectedUid = uid || null;
      renderInspector();
      draw3dScene();
      if (flashLive && selectedUid && bridge?.highlightNode) {
        const node = nodeByUid.get(selectedUid);
        if (node) bridge.highlightNode(node, false);
      }
    }

    function animateCameraTo(target) {
      animTargetCamera = { ...target };
      if (animFrameId) return;
      const step = () => {
        if (!animTargetCamera) {
          animFrameId = null;
          return;
        }
        let done = true;
        for (const key of ["yaw", "pitch", "zoom", "panX", "panY"]) {
          const diff = animTargetCamera[key] - camera[key];
          if (Math.abs(diff) > 0.004) {
            camera[key] += diff * 0.22;
            done = false;
          } else {
            camera[key] = animTargetCamera[key];
          }
        }
        draw3dScene();
        if (done) {
          animTargetCamera = null;
          animFrameId = null;
        } else {
          animFrameId = requestAnimationFrame(step);
        }
      };
      animFrameId = requestAnimationFrame(step);
    }

    async function refreshSnapshot() {
      if (captureInFlight || !bridge?.captureSnapshot) return;
      captureInFlight = true;
      const reqSeq = ++captureRequestSeq;
      const btnRefresh = getEl("btnDom3dRefresh");
      if (btnRefresh) {
        btnRefresh.disabled = true;
        btnRefresh.textContent = "Capturing…";
      }
      setEmptyState(true, "Capturing live 3D DOM tree…", "Walking visible elements, hierarchy depth, and ChameleonBG suitability.", false);

      try {
        const res = await bridge.captureSnapshot({ maxNodes: 340 });
        if (reqSeq !== captureRequestSeq) return;
        if (!res || res.ok === false || !Array.isArray(res.nodes) || res.nodes.length === 0) {
          snapshot = null;
          lastTooltipUid = null;
          indexSnapshot(null);
          selectedUid = null;
          hoveredUid = null;
          updateHeaderMeta();
          renderInspector();
          draw3dScene();
          setEmptyState(
            true,
            "Live 3D DOM snapshot unavailable",
            res?.reason || "Open Studio from an enabled website tab (or switch to an open site in the top bar) and click Refresh Snapshot.",
            true
          );
          return;
        }

        snapshot = res;
        lastTooltipUid = null;
        indexSnapshot(snapshot);
        syncDepthControls();
        setEmptyState(false);

        // Preserve selection if matching compId exists, otherwise select root_page
        const prevCompId = bridge?.getContext ? bridge.getContext()?.selectedCompId : null;
        const matchingNode = prevCompId
          ? snapshot.nodes.find((n) => n.compId === prevCompId)
          : null;
        selectedUid = matchingNode ? matchingNode.uid : (snapshot.nodes[0]?.uid || null);

        updateHeaderMeta();
        renderInspector();
        measureCanvas();
        draw3dScene();
      } catch (err) {
        if (reqSeq !== captureRequestSeq) return;
        snapshot = null;
        lastTooltipUid = null;
        indexSnapshot(null);
        updateHeaderMeta();
        renderInspector();
        draw3dScene();
        setEmptyState(
          true,
          "Could not capture DOM snapshot",
          err?.message || "Reload the target website tab and try again.",
          true
        );
      } finally {
        if (reqSeq === captureRequestSeq) {
          captureInFlight = false;
          if (btnRefresh) {
            btnRefresh.disabled = false;
            btnRefresh.textContent = "Refresh Snapshot";
          }
        }
      }
    }

    function measureCanvas() {
      const stage = getEl("dom3dStageWrap");
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      if (rect.width > 40 && rect.height > 40) {
        canvasWidth = rect.width;
        canvasHeight = rect.height;
      }
    }

    function bindCanvasEvents() {
      const canvas = getEl("dom3dCanvas");
      if (!canvas) return;

      canvas.addEventListener("contextmenu", (e) => e.preventDefault());

      canvas.addEventListener("pointerdown", (e) => {
        if (!snapshot) return;
        animTargetCamera = null;
        isDragging = true;
        dragMode = (e.button === 2 || e.button === 1 || e.shiftKey) ? "pan" : "orbit";
        dragStartX = e.clientX;
        dragStartY = e.clientY;
        dragLastX = e.clientX;
        dragLastY = e.clientY;
        dragDistance = 0;
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
        canvas.classList.add("is-dragging");
        updateHoverTooltip(null, 0, 0);
      });

      canvas.addEventListener("pointermove", (e) => {
        const rect = canvas.getBoundingClientRect();
        pointerX = e.clientX - rect.left;
        pointerY = e.clientY - rect.top;

        if (isDragging) {
          const dx = e.clientX - dragLastX;
          const dy = e.clientY - dragLastY;
          dragLastX = e.clientX;
          dragLastY = e.clientY;
          dragDistance += Math.hypot(dx, dy);

          if (dragMode === "pan") {
            camera.panX += dx;
            camera.panY += dy;
          } else {
            camera.yaw += dx * 0.0075;
            camera.pitch = clamp(camera.pitch + dy * 0.0075, -1.45, 1.45);
          }
          draw3dScene();
          return;
        }

        if (!snapshot) return;
        const hit = hitTestCanvas(pointerX, pointerY);
        const nextHover = hit ? hit.uid : null;
        if (nextHover !== hoveredUid) {
          hoveredUid = nextHover;
          canvas.style.cursor = hoveredUid ? "pointer" : "grab";
          draw3dScene();
        }
        updateHoverTooltip(hit, pointerX, pointerY);
      });

      const finishPointer = (e) => {
        if (!isDragging) return;
        isDragging = false;
        canvas.classList.remove("is-dragging");
        try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}

        if (e.type === "pointerup" && dragDistance < 6 && snapshot) {
          const rect = canvas.getBoundingClientRect();
          const lx = e.clientX - rect.left;
          const ly = e.clientY - rect.top;
          const hit = hitTestCanvas(lx, ly);
          if (hit) {
            selectNode(hit.uid, true);
          }
        }
      };

      canvas.addEventListener("pointerup", finishPointer);
      canvas.addEventListener("pointercancel", finishPointer);
      canvas.addEventListener("pointerleave", () => {
        if (!isDragging) {
          hoveredUid = null;
          updateHoverTooltip(null, 0, 0);
          draw3dScene();
        }
      });

      canvas.addEventListener("wheel", (e) => {
        if (!snapshot) return;
        e.preventDefault();
        animTargetCamera = null;
        const factor = e.deltaY < 0 ? 1.1 : 0.91;
        camera.zoom = clamp(camera.zoom * factor, 0.35, 3.4);
        draw3dScene();
      }, { passive: false });

      canvas.addEventListener("dblclick", () => {
        if (!snapshot) return;
        animateCameraTo(DEFAULT_CAMERA);
      });

      canvas.addEventListener("keydown", (e) => {
        if (!snapshot) return;
        let handled = true;
        if (e.key === "ArrowLeft") camera.yaw -= 0.12;
        else if (e.key === "ArrowRight") camera.yaw += 0.12;
        else if (e.key === "ArrowUp") camera.pitch = clamp(camera.pitch - 0.1, -1.45, 1.45);
        else if (e.key === "ArrowDown") camera.pitch = clamp(camera.pitch + 0.1, -1.45, 1.45);
        else if (e.key === "+" || e.key === "=") camera.zoom = clamp(camera.zoom * 1.12, 0.35, 3.4);
        else if (e.key === "-") camera.zoom = clamp(camera.zoom * 0.89, 0.35, 3.4);
        else if (e.key === "0" || e.key.toLowerCase() === "r") { animateCameraTo(DEFAULT_CAMERA); return; }
        else if (e.key === "Escape") { selectNode(null, false); return; }
        else handled = false;
        if (handled) {
          animTargetCamera = null;
          if (animFrameId) {
            cancelAnimationFrame(animFrameId);
            animFrameId = null;
          }
          e.preventDefault();
          draw3dScene();
        }
      });
    }

    function bindToolbarEvents() {
      getEl("btnDom3dRefresh")?.addEventListener("click", () => refreshSnapshot());
      getEl("btnDom3dEmptyRefresh")?.addEventListener("click", () => refreshSnapshot());
      getEl("btnDom3dResetCamera")?.addEventListener("click", () => animateCameraTo(DEFAULT_CAMERA));

      getEl("dom3dSearchInput")?.addEventListener("input", (e) => {
        searchQuery = e.target.value || "";
        draw3dScene();
      });

      getEl("dom3dColorMode")?.addEventListener("change", (e) => {
        colorMode = e.target.value || "depth";
        draw3dScene();
      });

      getEl("dom3dExplodeSlider")?.addEventListener("input", (e) => {
        explodeSpacing = clamp(Number(e.target.value) || 24, 4, 64);
        updateFilterReadouts();
        draw3dScene();
      });

      getEl("dom3dMinDepth")?.addEventListener("input", (e) => {
        minDepth = Number(e.target.value) || 0;
        if (minDepth > maxDepth) {
          maxDepth = minDepth;
          const maxEl = getEl("dom3dMaxDepth");
          if (maxEl) maxEl.value = String(maxDepth);
        }
        updateFilterReadouts();
        draw3dScene();
      });

      getEl("dom3dMaxDepth")?.addEventListener("input", (e) => {
        maxDepth = Number(e.target.value) || 0;
        if (maxDepth < minDepth) {
          minDepth = maxDepth;
          const minEl = getEl("dom3dMinDepth");
          if (minEl) minEl.value = String(minDepth);
        }
        updateFilterReadouts();
        draw3dScene();
      });

      const suitableCheckEl = getEl("chkDom3dSuitableOnly");
      if (suitableCheckEl) {
        suitableOnly = Boolean(suitableCheckEl.checked);
        suitableCheckEl.addEventListener("change", (e) => {
          suitableOnly = Boolean(e.target.checked);
          draw3dScene();
        });
      }

      document.querySelectorAll("[data-dom3d-preset]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const preset = CAMERA_PRESETS[btn.dataset.dom3dPreset];
          if (preset) animateCameraTo(preset);
        });
      });

      getEl("btnDom3dZoomIn")?.addEventListener("click", () => {
        animateCameraTo({ ...camera, zoom: clamp(camera.zoom * 1.25, 0.35, 3.4) });
      });
      getEl("btnDom3dZoomOut")?.addEventListener("click", () => {
        animateCameraTo({ ...camera, zoom: clamp(camera.zoom * 0.8, 0.35, 3.4) });
      });

      getEl("btnDom3dTargetElement")?.addEventListener("click", () => {
        const node = selectedUid ? nodeByUid.get(selectedUid) : null;
        if (!node || !node.suitability?.suitable || !bridge?.targetElement) return;
        bridge.targetElement(node);
      });

      getEl("btnDom3dHighlightLive")?.addEventListener("click", () => {
        const node = selectedUid ? nodeByUid.get(selectedUid) : null;
        if (!node || !bridge?.highlightNode) return;
        bridge.highlightNode(node, true);
      });

      getEl("btnDom3dJumpSuitable")?.addEventListener("click", (e) => {
        const targetUid = e.currentTarget.dataset.targetUid;
        if (targetUid && nodeByUid.has(targetUid)) {
          selectNode(targetUid, true);
        }
      });
    }

    function init(bridgeApi) {
      bridge = bridgeApi;
      if (initialized) return;
      initialized = true;
      bindCanvasEvents();
      bindToolbarEvents();
      updateFilterReadouts();

      const stage = getEl("dom3dStageWrap");
      if (stage && typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(() => {
          if (!isViewActive) return;
          measureCanvas();
          draw3dScene();
        });
        resizeObserver.observe(stage);
      }
    }

    function onViewActivated() {
      isViewActive = true;
      requestAnimationFrame(() => {
        measureCanvas();
        if (!snapshot) {
          refreshSnapshot();
        } else {
          draw3dScene();
        }
      });
    }

    function onViewDeactivated() {
      isViewActive = false;
      animTargetCamera = null;
      if (animFrameId) {
        cancelAnimationFrame(animFrameId);
        animFrameId = null;
      }
      updateHoverTooltip(null, 0, 0);
    }

    function onSiteRetargeted() {
      captureRequestSeq += 1;
      captureInFlight = false;
      snapshot = null;
      lastTooltipUid = null;
      indexSnapshot(null);
      selectedUid = null;
      hoveredUid = null;
      updateHoverTooltip(null, 0, 0);
      updateHeaderMeta();
      renderInspector();
      if (isViewActive) {
        refreshSnapshot();
      }
    }

    function onThemeChanged() {
      if (isViewActive) draw3dScene();
    }

    return {
      init,
      onViewActivated,
      onViewDeactivated,
      onSiteRetargeted,
      onThemeChanged,
      refreshSnapshot
    };
  }

  globalScope.ChameleonDom3dView = createDom3dController();
})(typeof globalThis !== "undefined" ? globalThis : self);

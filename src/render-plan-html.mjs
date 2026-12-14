import { renderCaption } from "./components/captions.mjs";
import { sceneAnimations } from "./effects/scene-effects.mjs";
import { toSeconds } from "./time.mjs";
import {
  audioAutomationGain,
  toHyperFramesAutomation,
} from "../dist/editor-server/shared/audio-automation.js";

function escapeAttribute(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function inlineScriptJson(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function publicAsset(asset) {
  return asset.split("/").map(encodeURIComponent).join("/");
}

function layoutStyle(rect) {
  return `left:${rect.x * 100}%;top:${rect.y * 100}%;width:${rect.width * 100}%;height:${rect.height * 100}%;`;
}

function mediaStyle(media, aspect, opacity) {
  const focus = media.framing?.[aspect] ?? { x: 0.5, y: 0.5 };
  return `object-fit:${media.fit ?? "cover"};object-position:${focus.x * 100}% ${focus.y * 100}%;opacity:${opacity};`;
}

function renderMedia(
  media,
  { id, startFrame, durationFrames, sourceStartFrame, trackIndex, fps, isBase },
) {
  const start = toSeconds(startFrame, fps);
  const duration = toSeconds(durationFrames, fps);
  const mediaStart = toSeconds(sourceStartFrame ?? 0, fps);
  const src = escapeAttribute(publicAsset(media.asset));
  const rawOpacity = isBase ? (media.baseVisible === false ? 0 : 1) : (media.opacity ?? 1);
  const opacity =
    typeof rawOpacity === "number" &&
    Number.isFinite(rawOpacity) &&
    rawOpacity >= 0 &&
    rawOpacity <= 1
      ? rawOpacity
      : 1;
  const style = escapeAttribute(mediaStyle(media, media.aspect, opacity));
  const itemAttribute = media.itemId
    ? ` data-render-item-id="${escapeAttribute(media.itemId)}"`
    : "";
  if (media.type === "image") {
    return `<img id="${id}" class="clip scene-media" data-start="${start}" data-duration="${duration}" data-track-index="${trackIndex}"${itemAttribute} src="${src}" alt="" style="${style}" />`;
  }
  const volume = isBase && media.hasAudio === true ? (media.volume ?? 1) : 0;
  const audioAttributes =
    isBase && media.hasAudio === true ? 'data-has-audio="true" playsinline' : "muted playsinline";
  const speedAttribute =
    media.speed === undefined || media.speed === 1 ? "" : ` data-playback-rate="${media.speed}"`;
  const pitchAttribute = media.preservePitch === false ? ' data-preserve-pitch="false"' : "";
  return `<video id="${id}" class="clip" data-start="${start}" data-duration="${duration}" data-track-index="${trackIndex}" data-media-start="${mediaStart}"${speedAttribute}${pitchAttribute} data-volume="${escapeAttribute(volume)}"${itemAttribute} ${audioAttributes} src="${src}" style="${style}"></video>`;
}

function renderDipOverlays(itemId, trackIndex, transitions, fps) {
  return transitions
    .flatMap((transition) => {
      const edgeDurationFrames = transition.edgeDurationFrames;
      if (transition.type !== "dip" || edgeDurationFrames === undefined) return [];
      const phase =
        transition.fromItemId === itemId
          ? { name: "out", startFrame: transition.startFrame, initialOpacity: 0 }
          : transition.toItemId === itemId
            ? {
                name: "in",
                startFrame: transition.startFrame + edgeDurationFrames,
                initialOpacity: 1,
              }
            : undefined;
      if (!phase) return [];
      const overlayId = `dip-${transition.itemId}-${phase.name}`;
      return [
        `<div id="${escapeAttribute(overlayId)}" class="clip native-dip-overlay" data-start="${toSeconds(phase.startFrame, fps)}" data-duration="${toSeconds(edgeDurationFrames, fps)}" data-track-index="${trackIndex}" style="opacity:${phase.initialOpacity};z-index:2"></div>`,
      ];
    })
    .join("");
}

function renderScene(scene, index, fps, style, aspect, tracks, captionSpeakers, transitions) {
  const mediaId = `media-${index}`;
  const frameId = `scene-frame-${index}`;
  const cameraId = `camera-${index}`;
  const baseRect = scene.layout?.[aspect] ?? { x: 0, y: 0, width: 1, height: 1 };
  const baseLayout = escapeAttribute(layoutStyle(baseRect));
  const zIndex = index + 1;
  const base = renderMedia(
    { ...scene, itemId: scene.baseItemId, aspect },
    {
      id: mediaId,
      startFrame: scene.startFrame,
      durationFrames: scene.durationFrames,
      sourceStartFrame: scene.sourceStartFrame,
      trackIndex: tracks.media[0],
      fps,
      isBase: true,
    },
  );
  const baseDipOverlays = renderDipOverlays(scene.baseItemId, tracks.media[0], transitions, fps);
  const layers = (scene.layers ?? [])
    .map((layer, layerIndex) => {
      const rect = layoutStyle(layer.layout[aspect]);
      const media = renderMedia(
        { ...layer, aspect },
        {
          id: `layer-media-${index}-${layer.id}`,
          startFrame: layer.absoluteStartFrame,
          durationFrames: layer.durationFrames,
          sourceStartFrame: layer.sourceStartFrame,
          trackIndex: tracks.media[layerIndex + 1],
          fps,
          isBase: false,
        },
      );
      const targetAttribute = layer.itemId
        ? ` data-transition-item-id="${escapeAttribute(layer.itemId)}"`
        : "";
      const dipOverlays = renderDipOverlays(
        layer.itemId,
        tracks.media[layerIndex + 1],
        transitions,
        fps,
      );
      return `<div id="layer-viewport-${index}-${layer.id}" class="layer-viewport"${targetAttribute} style="${escapeAttribute(`${rect}z-index:${layerIndex + 1}`)}">${media}${dipOverlays}</div>`;
    })
    .join("\n");
  const baseBackground =
    scene.baseVisible === undefined
      ? ""
      : `;background:${scene.baseVisible ? style.background : "transparent"}`;
  const frameStyle = escapeAttribute(
    `z-index:${zIndex};opacity:${index === 0 ? 1 : 0}${baseBackground}`,
  );
  const baseTargetAttribute = scene.baseItemId
    ? ` data-transition-item-id="${escapeAttribute(scene.baseItemId)}"`
    : "";
  const frame = `<div id="${frameId}" class="scene-frame" data-layout-allow-overflow style="${frameStyle}"><div id="base-viewport-${index}" class="base-viewport"${baseTargetAttribute} style="${baseLayout}"><div id="${cameraId}" class="camera">${base}</div>${baseDipOverlays}</div>${layers}</div>`;

  let transition = "";
  if ((scene.transitionOut?.type ?? "cut") === "dip" && scene.transitionVisible !== false) {
    const transitionStart = scene.endFrame - scene.transitionOut.durationFrames;
    transition = `<div id="dip-${index}" class="clip dip-overlay" data-start="${toSeconds(transitionStart, fps)}" data-duration="${toSeconds(scene.transitionOut.durationFrames * 2, fps)}" data-track-index="${tracks.dip}" style="z-index:80"></div>`;
  }

  const renderedCaptions = (scene.captions ?? []).map((caption, captionIndex) =>
    renderCaption(
      scene,
      caption,
      index,
      captionIndex,
      fps,
      tracks.captions[captionIndex],
      captionSpeakers,
    ),
  );
  const captions = renderedCaptions.map((item) => item.markup).join("\n");
  const captionAnimations = renderedCaptions.map((item) => item.animation).join("\n");
  return {
    frame,
    transition,
    captions,
    animations: `${sceneAnimations(scene, index, fps)}\n${captionAnimations}`,
  };
}

function renderZoomAnimation(node, fps, start) {
  const duration = toSeconds(node.zoomAnimation.keyframes.at(-1).frame, fps);
  const tween =
    node.zoomAnimation.keyframes.length > 1
      ? `tl.to(state, { frame: points.at(-1).frame, duration: ${duration}, ease: "none", onUpdate: apply }, ${start});`
      : "";
  return `(() => {
    const audioAutomationGain = ${audioAutomationGain.toString()};
    const element = document.getElementById(${inlineScriptJson(node.id)});
    const points = JSON.parse(element.dataset.zoomKeyframes);
    const state = { frame: 0 };
    const apply = () => {
      const frame = Math.round(state.frame);
      const value = (field) => audioAutomationGain(
        points.map((point) => ({ ...point, value: field(point) })),
        frame,
      );
      element.style.transformOrigin = (value((point) => point.pivot.x) * 100) + "% " + (value((point) => point.pivot.y) * 100) + "%";
      element.style.transform = "scale(" + value((point) => point.magnification) + ")";
    };
    apply();
    ${tween}
  })();`;
}

function renderNativeMedia(node, { trackIndex, zIndex, fps, aspect, transitions }) {
  const start = toSeconds(node.startFrame, fps);
  const duration = toSeconds(node.durationFrames, fps);
  const mediaStart = toSeconds(node.sourceStartFrame, fps);
  const rect = node.layout?.[aspect] ?? { x: 0, y: 0, width: 1, height: 1 };
  const focus = node.framing?.[aspect] ?? { x: 0.5, y: 0.5 };
  const opacity = node.opacity ?? 1;
  const viewportStyle = escapeAttribute(`${layoutStyle(rect)}overflow:hidden;z-index:${zIndex};`);
  const style = escapeAttribute(
    `position:absolute;inset:0;width:100%;height:100%;object-fit:${node.fit ?? "cover"};object-position:${focus.x * 100}% ${focus.y * 100}%;opacity:${opacity};transform-origin:50% 50%;`,
  );
  const src = escapeAttribute(publicAsset(node.asset));
  const zoomData =
    node.zoomAnimation === undefined
      ? ""
      : ` data-zoom-keyframes="${escapeAttribute(JSON.stringify(node.zoomAnimation.keyframes))}"`;
  const itemAttribute = ` data-render-item-id="${escapeAttribute(node.itemId)}"`;
  const speedAttribute =
    node.speed === undefined || node.speed === 1 ? "" : ` data-playback-rate="${node.speed}"`;
  const media =
    node.mediaType === "image"
      ? `<img id="${node.id}" class="clip native-media" data-start="${start}" data-duration="${duration}" data-track-index="${trackIndex}"${itemAttribute}${zoomData} src="${src}" alt="" style="${style}" />`
      : `<video id="${node.id}" class="clip native-media" data-start="${start}" data-duration="${duration}" data-track-index="${trackIndex}" data-media-start="${mediaStart}"${speedAttribute} data-volume="0"${itemAttribute}${zoomData} muted playsinline src="${src}" style="${style}"></video>`;
  const dipOverlays = renderDipOverlays(node.itemId, trackIndex, transitions, fps);
  const viewport = `<div class="native-viewport" data-transition-item-id="${escapeAttribute(node.itemId)}" style="${viewportStyle}">${media}${dipOverlays}</div>`;
  const animation = node.zoom
    ? `tl.fromTo("#${node.id}", { scale: ${node.zoom.from} }, { scale: ${node.zoom.to}, duration: ${toSeconds(node.zoom.durationFrames, fps)}, ease: "power2.inOut" }, ${start});`
    : node.zoomAnimation
      ? renderZoomAnimation(node, fps, start)
      : "";
  return { media: viewport, animation };
}

function renderTransitionAnimations(transitions, fps) {
  return transitions
    .map((transition) => {
      const from = `[data-transition-item-id="${escapeAttribute(transition.fromItemId)}"]`;
      const to = `[data-transition-item-id="${escapeAttribute(transition.toItemId)}"]`;
      const start = toSeconds(transition.startFrame, fps);
      const duration = toSeconds(transition.durationFrames, fps);
      if (transition.type === "crossfade") {
        return `tl.to(${inlineScriptJson(from)}, { opacity: 0, duration: ${duration}, ease: "power1.inOut" }, ${start});\ntl.fromTo(${inlineScriptJson(to)}, { opacity: 0 }, { opacity: 1, duration: ${duration}, ease: "power1.inOut" }, ${start});`;
      }
      if (transition.type.startsWith("slide-")) {
        const direction = {
          "slide-left": { out: { xPercent: -100 }, in: { xPercent: 100 } },
          "slide-right": { out: { xPercent: 100 }, in: { xPercent: -100 } },
          "slide-up": { out: { yPercent: -100 }, in: { yPercent: 100 } },
          "slide-down": { out: { yPercent: 100 }, in: { yPercent: -100 } },
        }[transition.type];
        return `tl.to(${inlineScriptJson(from)}, { ${Object.entries(direction.out)
          .map(([key, value]) => `${key}: ${value}`)
          .join(
            ", ",
          )}, duration: ${duration}, ease: "power1.inOut" }, ${start});\ntl.fromTo(${inlineScriptJson(to)}, { ${Object.entries(
          direction.in,
        )
          .map(([key, value]) => `${key}: ${value}`)
          .join(
            ", ",
          )} }, { xPercent: 0, yPercent: 0, duration: ${duration}, ease: "power1.inOut" }, ${start});`;
      }
      const edgeDuration = toSeconds(transition.edgeDurationFrames, fps);
      const out = inlineScriptJson(`#dip-${transition.itemId}-out`);
      const incoming = inlineScriptJson(`#dip-${transition.itemId}-in`);
      return `tl.fromTo(${out}, { opacity: 0 }, { opacity: 1, duration: ${edgeDuration}, ease: "power1.in" }, ${start});\ntl.fromTo(${incoming}, { opacity: 1 }, { opacity: 0, duration: ${edgeDuration}, ease: "power1.out" }, ${start + edgeDuration});`;
    })
    .join("\n");
}

function renderEffectAnimations(segments, fps) {
  return segments
    .map((segment) => {
      const selector = `[data-render-item-id="${escapeAttribute(segment.itemId)}"]`;
      return `(() => { const element = document.querySelector(${inlineScriptJson(selector)}); if (element) tl.set(element, ${inlineScriptJson(segment.styles)}, ${toSeconds(segment.startFrame, fps)}); })();`;
    })
    .join("\n");
}

export function renderPlanHtml(renderPlan, aspect) {
  const scenes = renderPlan.visualNodes
    .filter((node) => node.kind === "legacy-scene")
    .map((node) => (renderPlan.isV2 ? { ...node.scene, captions: [] } : node.scene));
  const nativeNodes = renderPlan.visualNodes.filter((node) => node.kind === "native-media");
  const unknownNode = renderPlan.visualNodes.find(
    (node) => node.kind !== "legacy-scene" && node.kind !== "native-media",
  );
  if (unknownNode)
    throw new Error(`未対応のレンダーノードです: ${unknownNode.itemId ?? unknownNode.kind}`);
  const hasPlaybackSettings =
    renderPlan.audioClips.some(
      (clip) => clip.speed !== undefined || clip.preservePitch === false,
    ) ||
    nativeNodes.some((node) => node.speed !== undefined && node.speed !== 1) ||
    scenes.some((scene) =>
      [scene, ...(scene.layers ?? [])].some(
        (media) =>
          (media.speed !== undefined && media.speed !== 1) || media.preservePitch === false,
      ),
    );
  const playbackInitialization = hasPlaybackSettings
    ? `
    document.querySelectorAll(".clip[data-playback-rate]").forEach((clip) => {
      clip.playbackRate = Number(clip.dataset.playbackRate);
      if ("preservesPitch" in clip) clip.preservesPitch = clip.dataset.preservePitch !== "false";
    });`
    : "";
  const { durationFrames, style } = renderPlan;
  const width = aspect === "landscape" ? 1920 : 1080;
  const height = aspect === "landscape" ? 1080 : 1920;
  const rootId = `${renderPlan.id}-${aspect}`;
  let nextTrackIndex = 0;
  const pieces = scenes.map((scene, index) => {
    const tracks = {
      media: Array.from({ length: 1 + (scene.layers?.length ?? 0) }, () => nextTrackIndex++),
      captions: (scene.captions ?? []).map(() => nextTrackIndex++),
      dip: (scene.transitionOut?.type ?? "cut") === "dip" ? nextTrackIndex++ : undefined,
    };
    return renderScene(
      scene,
      index,
      renderPlan.fps,
      style,
      aspect,
      tracks,
      renderPlan.captionSpeakers,
      renderPlan.transitions ?? [],
    );
  });
  const allFrames = pieces.map((piece) => piece.frame).join("\n");
  const allTransitions = pieces
    .map((piece) => piece.transition)
    .filter(Boolean)
    .join("\n");
  const allCaptions = pieces
    .map((piece) => piece.captions)
    .filter(Boolean)
    .join("\n");
  const captionNodes = (renderPlan.captions ?? [])
    .slice()
    .sort((left, right) => left.trackOrder - right.trackOrder || left.itemOrder - right.itemOrder);
  const stackRange = renderPlan.legacyStackTrackRange;
  const stackEntries = [
    ...nativeNodes.map((node) => ({
      kind: "native",
      id: node.id,
      trackOrder: node.trackOrder,
      itemOrder: node.itemOrder,
    })),
    ...captionNodes.map((node) => ({
      kind: "caption",
      id: node.id,
      trackOrder: node.trackOrder,
      itemOrder: node.itemOrder,
    })),
  ].sort((left, right) => left.trackOrder - right.trackOrder || left.itemOrder - right.itemOrder);
  const stackCounts = [0, 0, 0, 0];
  const stackZIndex = new Map();
  for (const entry of stackEntries) {
    const tier = !stackRange
      ? 0
      : entry.trackOrder < stackRange.minOrder
        ? 1
        : entry.trackOrder <= stackRange.maxOrder
          ? 2
          : 3;
    const base = [10000, 100, 10000, 20000][tier];
    stackZIndex.set(`${entry.kind}:${entry.id}`, base + ++stackCounts[tier]);
  }
  const allV2Captions = captionNodes.map((node, index) => {
    const placement = node.placement[aspect];
    const layoutStyle =
      placement.mode === "center"
        ? `left:${Number((placement.x * 100).toFixed(4))}%;top:${Number((placement.y * 100).toFixed(4))}%;right:auto;bottom:auto;width:${Number((placement.width * 100).toFixed(4))}%;transform:translate(-50%,-50%);`
        : "";
    return renderCaption(
      { startFrame: 0 },
      {
        text: node.text,
        startFrame: node.startFrame,
        durationFrames: node.durationFrames,
        ...(node.animationDurationFrames === undefined
          ? {}
          : { animationDurationFrames: node.animationDurationFrames }),
        ...(node.speaker === undefined ? {} : { speaker: node.speaker }),
      },
      0,
      index,
      renderPlan.fps,
      nextTrackIndex++,
      renderPlan.captionSpeakers,
      {
        itemId: node.id,
        placementMode: placement.mode,
        placementWidth: placement.mode === "center" ? placement.width : undefined,
        zIndex: stackZIndex.get(`caption:${node.id}`),
        layoutStyle,
        lineBreaks: placement.mode === "center" ? placement.lineBreaks : [],
        captionStyle: node.style,
      },
    );
  });
  const v2CaptionMarkup = allV2Captions.map((caption) => caption.markup).join("\n");
  const v2CaptionMarkupSuffix = v2CaptionMarkup ? `\n    ${v2CaptionMarkup}` : "";
  const v2CaptionAnimations = allV2Captions.map((caption) => caption.animation).join("\n");
  const hasV2SceneVisibility = scenes.some((scene) => scene.baseVisible !== undefined);
  const nativeTrackIndex = new Map();
  const nativeTransitions = renderPlan.transitions ?? [];
  const nativeDipTransitions = nativeTransitions.filter((transition) => transition.type === "dip");
  const nativeEntries = [...nativeNodes]
    .sort((left, right) => left.trackOrder - right.trackOrder || left.itemOrder - right.itemOrder)
    .map((node) => {
      const trackIndex = nextTrackIndex++;
      nativeTrackIndex.set(node.id, trackIndex);
      const zIndex = stackZIndex.get(`native:${node.id}`);
      return {
        node,
        ...renderNativeMedia(node, {
          trackIndex,
          zIndex,
          fps: renderPlan.fps,
          aspect,
          transitions: nativeDipTransitions.filter(
            (transition) =>
              transition.fromItemId === node.itemId || transition.toItemId === node.itemId,
          ),
        }),
      };
    });
  const nativeTransitionAnimations = renderTransitionAnimations(
    renderPlan.transitions ?? [],
    renderPlan.fps,
  );
  const effectAnimations = renderEffectAnimations(renderPlan.effectSegments ?? [], renderPlan.fps);
  const allAnimations = [
    ...pieces.map((piece) => piece.animations),
    ...nativeEntries.map((entry) => entry.animation),
    v2CaptionAnimations,
    nativeTransitionAnimations,
    effectAnimations,
  ]
    .filter(Boolean)
    .join("\n");
  const nativeBehind = nativeEntries
    .filter(
      ({ node }) =>
        renderPlan.legacyStackTrackRange &&
        node.trackOrder < renderPlan.legacyStackTrackRange.minOrder,
    )
    .map(({ media }) => media)
    .join("\n");
  const nativeFront = nativeEntries
    .filter(
      ({ node }) =>
        !renderPlan.legacyStackTrackRange ||
        node.trackOrder > renderPlan.legacyStackTrackRange.maxOrder,
    )
    .map(({ media }) => media)
    .join("\n");
  const needsNativeStack =
    renderPlan.hasNativeItems ||
    (stackRange && captionNodes.some((node) => node.trackOrder < stackRange.minOrder)) ||
    (renderPlan.isV2 && renderPlan.durationFrames > renderPlan.legacyDurationFrames);
  const legacyComposition =
    needsNativeStack && scenes.length > 0
      ? `<div id="legacy-composition" class="legacy-composition" style="z-index:10000;background:${escapeAttribute(hasV2SceneVisibility ? "transparent" : style.background)}">${allFrames}\n${allTransitions}\n${allCaptions}</div>`
      : `${allFrames}\n${allTransitions}\n${allCaptions}`;
  const nativeAnimations =
    needsNativeStack && scenes.length > 0
      ? `tl.set("#legacy-composition", { autoAlpha: 0 }, ${toSeconds(renderPlan.legacyDurationFrames, renderPlan.fps)});`
      : "";
  const visualContent = needsNativeStack
    ? `${nativeBehind}\n    ${legacyComposition}\n    ${nativeFront}${v2CaptionMarkupSuffix}`
    : `${allFrames}\n    ${allTransitions}\n    ${allCaptions}${v2CaptionMarkupSuffix}`;
  const nativeCss = needsNativeStack
    ? `.legacy-composition { position: absolute; inset: 0; overflow: hidden; }\n    .native-viewport { position: absolute; }\n    .native-media { position: absolute; display: block; }\n    .native-dip-overlay { position: absolute; inset: 0; background: #000; pointer-events: none; }\n    `
    : "";
  const timelineAnimations = nativeAnimations
    ? `${allAnimations}\n    ${nativeAnimations}`
    : allAnimations;
  const explicitCaptionCss = captionNodes.some((node) => node.placement[aspect].mode === "center")
    ? `\n    .caption-group[data-caption-placement="center"] { right: auto; }\n`
    : "";
  const captionEditorScript = renderPlan.isV2
    ? `
    window.addEventListener("message", (event) => {
      if (event.source !== window.parent) return;
      // srcdoc has an opaque origin; only accept requests from its exact embedding window.
      if (event.data?.type === "video-studio-measure-caption-plan") {
        if (event.data.aspect !== "${aspect}" || !Number.isSafeInteger(event.data.requestId) || !Array.isArray(event.data.itemIds)) return;
        const root = document.querySelector("#root");
        const rootRect = root?.getBoundingClientRect();
        if (!rootRect || rootRect.width <= 0 || rootRect.height <= 0) return;
        const measurements = {};
        for (const itemId of event.data.itemIds) {
          if (typeof itemId !== "string") continue;
          const node = document.querySelector('[data-caption-item-id="' + CSS.escape(itemId) + '"]');
          if (!node) continue;
          const explicit = node.dataset.captionPlacement === "center";
          const contentBox = node.querySelector(".caption-layout-box")?.getBoundingClientRect();
          const box = contentBox ?? (explicit ? node.getBoundingClientRect() : undefined);
          if (!box || box.width <= 0 || box.height <= 0) continue;
          const lineBreaks = explicit && node.dataset.captionLineBreaks
            ? node.dataset.captionLineBreaks.split(",").filter(Boolean).map(Number)
            : [];
          measurements[itemId] = {
            placement: {
              mode: "center",
              x: (box.left + box.width / 2 - rootRect.left) / rootRect.width,
              y: (box.top + box.height / 2 - rootRect.top) / rootRect.height,
              width: explicit ? Number(node.dataset.captionWidth) : box.width / rootRect.width,
              lineBreaks,
            },
            boxHeight: box.height / rootRect.height,
          };
        }
        window.parent.postMessage({ type: "video-studio-caption-plan-measured", requestId: event.data.requestId, aspect: "${aspect}", measurements }, event.origin);
        return;
      }
      if (event.data?.type === "video-studio-clear-caption-edit") {
        document.querySelectorAll("[data-caption-item-id]").forEach((node) => {
          node.style.pointerEvents = "none";
          node.style.cursor = "";
          node.onpointerdown = null;
          node.querySelectorAll?.(".caption-resize-handle").forEach((handle) => handle.remove());
        });
        return;
      }
      if (event.data?.type === "video-studio-measure-caption-placement") {
        if (event.data.aspect !== "${aspect}" || !Number.isSafeInteger(event.data.requestId)) return;
        const node = document.querySelector('[data-caption-item-id="' + CSS.escape(event.data.itemId) + '"]');
        if (!node || event.data.placement?.mode !== "center" || typeof event.data.text !== "string") return;
        const root = document.querySelector("#root");
        const rootRect = root.getBoundingClientRect();
        const originalStyle = {
          left: node.style.left,
          top: node.style.top,
          right: node.style.right,
          bottom: node.style.bottom,
          width: node.style.width,
          transform: node.style.transform,
        };
        const textNode = node.querySelector(".caption-text");
        const originalText = textNode?.textContent;
        if (rootRect.width <= 0 || rootRect.height <= 0 || !textNode) return;
        textNode.textContent = [...event.data.text].map((character, index) => (event.data.placement.lineBreaks.includes(index) ? "\\n" : "") + character).join("");
        node.style.left = (event.data.placement.x * 100) + "%";
        node.style.top = (event.data.placement.y * 100) + "%";
        node.style.right = "auto";
        node.style.bottom = "auto";
        node.style.width = (event.data.placement.width * 100) + "%";
        node.style.transform = "translate(-50%,-50%)";
        const box = node.getBoundingClientRect();
        const contentBox = node.querySelector(".caption-layout-box")?.getBoundingClientRect();
        Object.assign(node.style, originalStyle);
        textNode.textContent = originalText;
        if (
          box.width > rootRect.width ||
          box.height > rootRect.height ||
          (contentBox && (
            contentBox.left < rootRect.left ||
            contentBox.right > rootRect.right ||
            contentBox.top < rootRect.top ||
            contentBox.bottom > rootRect.bottom
          ))
        ) {
          window.parent.postMessage({ type: "video-studio-caption-placement-error", itemId: event.data.itemId, requestId: event.data.requestId, message: "字幕の表示枠が画面に収まりません。幅または改行位置を調整してください。" }, window.location.origin);
          return;
        }
        window.parent.postMessage({
          type: "video-studio-caption-placement-measured",
          requestId: event.data.requestId,
          itemId: event.data.itemId,
          aspect: event.data.aspect,
          boxHeight: box.height / rootRect.height,
          placement: event.data.placement,
        }, window.location.origin);
        return;
      }
      if (event.data?.type !== "video-studio-edit-caption") return;
      document.querySelectorAll("[data-caption-item-id]").forEach((captionNode) => {
        captionNode.style.pointerEvents = "none";
        captionNode.style.cursor = "";
        captionNode.onpointerdown = null;
        captionNode.querySelectorAll?.(".caption-resize-handle").forEach((handle) => handle.remove());
      });
      const node = document.querySelector('[data-caption-item-id="' + CSS.escape(event.data.itemId) + '"]');
      if (!node) return;
      node.style.pointerEvents = "auto";
      node.style.cursor = "move";
      const root = document.querySelector("#root");
      const rootRect = root.getBoundingClientRect();
      const explicit = node.dataset.captionPlacement === "center";
      const lineBreaks = explicit && node.dataset.captionLineBreaks
        ? node.dataset.captionLineBreaks.split(",").filter(Boolean).map(Number)
        : [];
      const box = (explicit ? node : node.querySelector(".caption-layout-box")).getBoundingClientRect();
      const width = explicit ? Number(node.dataset.captionWidth) : box.width / rootRect.width;
      window.parent.postMessage({ type: "video-studio-caption-metrics", itemId: event.data.itemId, x: (box.left + box.width / 2 - rootRect.left) / rootRect.width, y: (box.top + box.height / 2 - rootRect.top) / rootRect.height, width, lineBreaks, boxHeight: box.height / rootRect.height }, window.location.origin);
      const handle = typeof document.createElement === "function" && typeof node.append === "function"
        ? document.createElement("button")
        : null;
      if (handle) {
        handle.type = "button";
        handle.className = "caption-resize-handle";
        handle.setAttribute("aria-label", "字幕幅を変更");
        handle.style.cssText = "position:absolute;right:-9px;bottom:-9px;width:18px;height:18px;padding:0;border:2px solid white;border-radius:50%;background:#9be34c;box-shadow:0 1px 5px #000;cursor:nwse-resize;z-index:2147483647";
      }
      node.style.position = "absolute";
      if (handle) node.append(handle);
      if (handle) {
      handle.onpointerdown = (down) => {
        down.preventDefault();
        down.stopPropagation();
        const canvas = root.getBoundingClientRect();
        const currentBox = (explicit ? node : node.querySelector(".caption-layout-box")).getBoundingClientRect();
        if (canvas.width <= 0 || currentBox.width > canvas.width || currentBox.height > canvas.height) return;
        const originalStyle = { left: node.style.left, top: node.style.top, right: node.style.right, bottom: node.style.bottom, width: node.style.width, transform: node.style.transform };
        const centerX = currentBox.left + currentBox.width / 2;
        const centerY = currentBox.top + currentBox.height / 2;
        let finalCenterY = centerY;
        const startX = down.clientX;
        const startWidth = explicit ? Number(node.dataset.captionWidth) : currentBox.width / canvas.width;
        const pointerId = down.pointerId;
        let finalWidth = startWidth;
        let finalHeight = currentBox.height / canvas.height;
        let didResize = false;
        let rejected = false;
        const matchesPointer = (pointerEvent) => pointerEvent?.pointerId === undefined || pointerEvent.pointerId === pointerId;
        const cleanup = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          window.removeEventListener("pointercancel", cancel);
          handle.removeEventListener("lostpointercapture", cancel);
        };
        const move = (pointerEvent) => {
          if (!matchesPointer(pointerEvent)) return;
          const maxWidth = Math.min(1, 2 * (centerX - canvas.left) / canvas.width, 2 * (canvas.right - centerX) / canvas.width);
          finalWidth = Math.max(Math.min(0.04, maxWidth), Math.min(maxWidth, startWidth + (pointerEvent.clientX - startX) / canvas.width));
          node.style.left = ((centerX - canvas.left) / canvas.width * 100) + "%";
          node.style.top = ((centerY - canvas.top) / canvas.height * 100) + "%";
          node.style.right = "auto";
          node.style.bottom = "auto";
          node.style.width = (finalWidth * 100) + "%";
          node.style.transform = "translate(-50%,-50%)";
          const resizedBox = node.querySelector(".caption-layout-box")?.getBoundingClientRect() ?? node.getBoundingClientRect();
          const nextHeight = resizedBox.height / canvas.height;
          if (
            resizedBox.width > canvas.width ||
            resizedBox.left < canvas.left ||
            resizedBox.right > canvas.right ||
            nextHeight > 1
          ) {
            rejected = true;
            Object.assign(node.style, originalStyle);
            return;
          }
          rejected = false;
          finalHeight = nextHeight;
          const y = Math.max(finalHeight / 2, Math.min(1 - finalHeight / 2, (centerY - canvas.top) / canvas.height));
          finalCenterY = canvas.top + y * canvas.height;
          node.style.top = (y * 100) + "%";
          didResize ||= Math.abs(finalWidth - startWidth) > 0.001;
        };
        const up = (pointerEvent) => {
          if (!matchesPointer(pointerEvent)) return;
          cleanup();
          if (rejected) {
            Object.assign(node.style, originalStyle);
            window.parent.postMessage({ type: "video-studio-caption-placement-error", itemId: event.data.itemId, message: "字幕の表示枠が画面に収まらないため幅を変更できません。幅を広げるか改行位置を調整してください。" }, window.location.origin);
            return;
          }
          if (!didResize) return;
          const x = (centerX - canvas.left) / canvas.width;
          const y = (finalCenterY - canvas.top) / canvas.height;
          window.parent.postMessage({ type: "video-studio-caption-placement", itemId: event.data.itemId, placement: { mode: "center", x, y, width: finalWidth, boxHeight: finalHeight, lineBreaks } }, window.location.origin);
        };
        const cancel = (pointerEvent) => {
          if (!matchesPointer(pointerEvent)) return;
          cleanup();
          Object.assign(node.style, originalStyle);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", cancel);
        handle.addEventListener("lostpointercapture", cancel);
        handle.setPointerCapture?.(pointerId);
      };
      }
      node.onpointerdown = (down) => {
        if (handle && down.target === handle) return;
        down.preventDefault();
        const rootRect = root.getBoundingClientRect();
        const box = (explicit ? node : node.querySelector(".caption-layout-box")).getBoundingClientRect();
        if (rootRect.width <= 0 || rootRect.height <= 0 || box.width > rootRect.width || box.height > rootRect.height) {
          window.parent.postMessage({ type: "video-studio-caption-placement-error", itemId: event.data.itemId, message: "字幕の表示枠が画面に収まらないため移動できません。字幕の本文か改行を調整してください。" }, window.location.origin);
          return;
        }
        const storedWidth = explicit ? Number(node.dataset.captionWidth) : box.width / rootRect.width;
        const startX = down.clientX;
        const startY = down.clientY;
        const centerX = box.left + box.width / 2;
        const centerY = box.top + box.height / 2;
        const pointerId = down.pointerId;
        const originalStyle = {
          left: node.style.left,
          top: node.style.top,
          right: node.style.right,
          bottom: node.style.bottom,
          width: node.style.width,
          transform: node.style.transform,
        };
        let didMove = false;
        let finalPlacement = { x: (centerX - rootRect.left) / rootRect.width, y: (centerY - rootRect.top) / rootRect.height };
        const place = (move) => {
          if (move.clientX !== startX || move.clientY !== startY) didMove = true;
          const x = Math.min(1 - box.width / (2 * rootRect.width), Math.max(box.width / (2 * rootRect.width), (centerX + move.clientX - startX - rootRect.left) / rootRect.width));
          const y = Math.min(1 - box.height / (2 * rootRect.height), Math.max(box.height / (2 * rootRect.height), (centerY + move.clientY - startY - rootRect.top) / rootRect.height));
          finalPlacement = { x, y };
          node.style.left = (x * 100) + "%";
          node.style.top = (y * 100) + "%";
          node.style.right = "auto";
          node.style.bottom = "auto";
          node.style.width = (storedWidth * 100) + "%";
          node.style.transform = "translate(-50%,-50%)";
        };
        const matchesPointer = (pointerEvent) => pointerEvent?.pointerId === undefined || pointerEvent.pointerId === pointerId;
        const cleanup = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          window.removeEventListener("pointercancel", cancel);
          node.removeEventListener?.("lostpointercapture", cancel);
        };
        const up = (pointerEvent) => {
          if (!matchesPointer(pointerEvent)) return;
          cleanup();
          if (!didMove) return;
          window.parent.postMessage({ type: "video-studio-caption-placement", itemId: event.data.itemId, placement: { mode: "center", ...finalPlacement, width: storedWidth, boxHeight: box.height / rootRect.height, lineBreaks } }, window.location.origin);
        };
        const cancel = (pointerEvent) => {
          if (!matchesPointer(pointerEvent)) return;
          cleanup();
          Object.assign(node.style, originalStyle);
        };
        const move = (event) => {
          if (matchesPointer(event)) place(event);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", cancel);
        node.addEventListener?.("lostpointercapture", cancel);
        node.setPointerCapture?.(pointerId);
      };
    });`
    : "";

  const soundClips = renderPlan.audioClips.map((clip) => {
    const trackAttribute =
      clip.trackId === undefined ? "" : ` data-track-id="${escapeAttribute(clip.trackId)}"`;
    const audioGroupAttribute = clip.transitionAudioGroupId
      ? ` data-audio-group="${escapeAttribute(clip.transitionAudioGroupId)}"`
      : "";
    const fadeInAttribute =
      clip.fadeInFrames === undefined || clip.fadeInFrames === 0
        ? ""
        : ` data-fade-in="${toSeconds(clip.fadeInFrames, renderPlan.fps)}"`;
    const fadeOutAttribute =
      clip.fadeOutFrames === undefined || clip.fadeOutFrames === 0
        ? ""
        : ` data-fade-out="${toSeconds(clip.fadeOutFrames, renderPlan.fps)}"`;
    const automation = clip.gainPoints?.length
      ? JSON.stringify(toHyperFramesAutomation(clip.gainPoints, renderPlan.fps))
      : undefined;
    const automationAttribute =
      automation === undefined ? "" : ` data-automation="${escapeAttribute(automation)}"`;
    const speedAttribute =
      clip.speed === undefined || clip.speed === 1 ? "" : ` data-playback-rate="${clip.speed}"`;
    const pitchAttribute = clip.preservePitch === false ? ' data-preserve-pitch="false"' : "";
    return `<audio id="${clip.id}" data-start="${toSeconds(clip.startFrame, renderPlan.fps)}" data-duration="${toSeconds(clip.durationFrames, renderPlan.fps)}" data-track-index="${nextTrackIndex++}"${trackAttribute}${audioGroupAttribute} data-media-start="${toSeconds(clip.sourceStartFrame, renderPlan.fps)}"${speedAttribute}${pitchAttribute} data-volume="${escapeAttribute(clip.volume)}"${fadeInAttribute}${fadeOutAttribute}${automationAttribute} src="${escapeAttribute(publicAsset(clip.asset))}"></audio>`;
  });
  const audioGroupElements = (renderPlan.audioGroups ?? []).map((group) => {
    const automation = JSON.stringify(toHyperFramesAutomation(group.gainPoints, renderPlan.fps));
    return `<hf-audio-group id="${escapeAttribute(group.id)}" data-automation="${escapeAttribute(automation)}"></hf-audio-group>`;
  });

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=${width}, height=${height}" />
  <title>${escapeAttribute(renderPlan.title ?? renderPlan.id)}</title>
  <script src="node_modules/gsap/dist/gsap.min.js"></script>
  <style>
    :root { --ground: ${style.background}; --accent: ${style.accent}; --caption: ${style.captionColor}; --plate: ${style.captionPlate}; --outline: ${style.captionOutline}; }
    * { box-sizing: border-box; }
    html, body { margin: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: var(--ground); }
    #root { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; background: ${renderPlan.isV2 ? "#000" : "var(--ground)"}; font-family: ${JSON.stringify(style.titleFont)}, sans-serif; }
    .scene-frame { position: absolute; inset: 0; overflow: hidden; width: 100%; height: 100%; }
    ${nativeCss}.base-viewport { position: absolute; overflow: hidden; }
    .camera { position: absolute; inset: 0; width: 100%; height: 100%; overflow: hidden; transform-origin: 50% 50%; }
    .layer-viewport { position: absolute; overflow: hidden; }
    .scene-media, .scene-frame video { position: absolute; inset: 0; display: block; width: 100%; height: 100%; }
    .caption-group { position: absolute; z-index: 100; left: 4%; right: 4%; bottom: ${aspect === "portrait" ? "34%" : "7%"}; display: flex; justify-content: center; text-align: center; pointer-events: none; overflow: visible; }
    .caption-layout-box { display: inline-block; }
    .caption-text { display: inline-block; max-width: 100%; padding: ${aspect === "portrait" ? "18px 30px" : "12px 24px"}; border-radius: ${style.captionRadius}px; background: var(--plate); color: var(--caption); font-family: ${JSON.stringify(style.captionFont)}, sans-serif; font-size: ${style.captionFontSize ?? (aspect === "portrait" ? 68 : 72)}px; font-weight: ${style.captionWeight}; line-height: 1.22; letter-spacing: -0.035em; white-space: pre-wrap; overflow-wrap: anywhere; text-shadow: 0 3px 0 var(--outline), 3px 0 0 var(--outline), -3px 0 0 var(--outline), 0 -3px 0 var(--outline), 0 10px 30px rgba(0,0,0,.4); }
    .caption-text.speaker-caption { background: var(--speaker-caption-bg); color: var(--speaker-caption-color); text-shadow: 0 3px 0 var(--speaker-caption-bg), 3px 0 0 var(--speaker-caption-bg), -3px 0 0 var(--speaker-caption-bg), 0 -3px 0 var(--speaker-caption-bg), 0 10px 30px rgba(0,0,0,.4); }
    .dip-overlay { position: absolute; inset: 0; background: #000; pointer-events: none; }${explicitCaptionCss}
  </style>
</head>
<body>
  <div id="root" data-composition-id="${rootId}" data-start="0" data-duration="${toSeconds(durationFrames, renderPlan.fps)}" data-width="${width}" data-height="${height}" data-fps="${renderPlan.fps}">
    ${visualContent}
    ${audioGroupElements.length === 0 ? "" : `${audioGroupElements.join("\n")}\n    `}${soundClips.join("\n")}
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });${playbackInitialization}
    ${timelineAnimations}${captionEditorScript}
    window.__timelines[${inlineScriptJson(rootId)}] = tl;
  </script>
</body>
</html>
`;
}

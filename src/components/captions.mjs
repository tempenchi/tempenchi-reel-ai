import { toSeconds } from "../time.mjs";

const SPEAKER_CAPTION_PLATES = ["#010308", "#FFFDFB"];

function relativeLuminance(hexColor) {
  const channels = hexColor
    .slice(1)
    .match(/.{2}/g)
    .map((channel) => Number.parseInt(channel, 16) / 255);
  const [red, green, blue] = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(firstLuminance, secondLuminance) {
  const lighter = Math.max(firstLuminance, secondLuminance);
  const darker = Math.min(firstLuminance, secondLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function getSpeakerColor(caption, captionSpeakers) {
  if (
    typeof caption.speaker !== "string" ||
    !captionSpeakers ||
    !Object.hasOwn(captionSpeakers, caption.speaker)
  )
    return undefined;
  const color = captionSpeakers[caption.speaker]?.color;
  return typeof color === "string" && /^#[\da-f]{6}$/i.test(color)
    ? color.toUpperCase()
    : undefined;
}

function getSpeakerPlate(color) {
  const textLuminance = relativeLuminance(color);
  return SPEAKER_CAPTION_PLATES.reduce(
    (best, candidate) => {
      const candidateContrast = contrastRatio(textLuminance, relativeLuminance(candidate));
      return candidateContrast > best.contrast
        ? { color: candidate, contrast: candidateContrast }
        : best;
    },
    { color: SPEAKER_CAPTION_PLATES[0], contrast: 0 },
  ).color;
}

export function renderCaption(
  scene,
  caption,
  sceneIndex,
  captionIndex,
  fps,
  trackIndex,
  captionSpeakers,
  options = {},
) {
  const id =
    options.itemId === undefined
      ? `caption-${sceneIndex}-${captionIndex}`
      : `v2-caption-${options.itemId}`;
  const start = scene.startFrame + caption.startFrame;
  const animationEnd = start + (caption.animationDurationFrames ?? caption.durationFrames);
  const lineBreaks = new Set(options.lineBreaks ?? []);
  const text = [...caption.text]
    .map((character, index) => `${lineBreaks.has(index) ? "\n" : ""}${character}`)
    .join("")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
  const speakerColor = getSpeakerColor(caption, captionSpeakers);
  const speakerPlate = speakerColor ? getSpeakerPlate(speakerColor) : undefined;
  const itemStyle = options.captionStyle;
  const speakerStyle = itemStyle
    ? ` class="caption-text${speakerColor ? " speaker-caption" : ""}" style="${[
        speakerColor
          ? `--speaker-caption-color:${itemStyle.textColor ?? speakerColor}`
          : itemStyle.textColor
            ? `--caption:${itemStyle.textColor}`
            : "",
        speakerPlate
          ? `--speaker-caption-bg:${itemStyle.backgroundColor ?? speakerPlate}`
          : itemStyle.backgroundColor
            ? `--plate:${itemStyle.backgroundColor}`
            : "",
        itemStyle.font ? `font-family:'${itemStyle.font}',sans-serif` : "",
        itemStyle.fontSize === undefined ? "" : `font-size:${itemStyle.fontSize}px`,
      ]
        .filter(Boolean)
        .join(";")}"`
    : speakerColor
      ? ` class="caption-text speaker-caption" style="--speaker-caption-color:${speakerColor};--speaker-caption-bg:${speakerPlate}"`
      : ` class="caption-text"`;
  const editableAttributes =
    options.itemId === undefined
      ? ""
      : ` data-caption-item-id="${options.itemId}" data-caption-placement="${options.placementMode ?? "legacy-v1"}" data-caption-width="${options.placementWidth ?? ""}" data-caption-line-breaks="${(options.lineBreaks ?? []).join(",")}"`;
  const style =
    options.itemId === undefined
      ? `z-index:${100 + trackIndex}`
      : `z-index:${options.zIndex ?? 100 + trackIndex};${options.layoutStyle ?? ""}`;
  return {
    markup: `<div id="${id}" class="clip caption-group" data-start="${toSeconds(start, fps)}" data-duration="${toSeconds(caption.durationFrames, fps)}" data-track-index="${trackIndex}"${editableAttributes} style="${style}"><span class="caption-layout-box"><span${speakerStyle}>${text}</span></span></div>`,
    animation: `
      tl.fromTo("#${id} .caption-text", { opacity: 0, y: 18, scale: 0.82 }, { opacity: 1, y: 0, scale: 1, duration: 0.24, ease: "back.out(1.35)" }, ${toSeconds(start, fps)});
      tl.to("#${id} .caption-text", { opacity: 0, y: -5, duration: 0.12, ease: "power2.in" }, ${toSeconds(Math.max(start, animationEnd - 4), fps)});`,
  };
}

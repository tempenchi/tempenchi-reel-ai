import { toSeconds } from "../time.mjs";

export function sceneAnimations(scene, index, fps) {
  const cameraId = `camera-${index}`;
  const wrapperId = `scene-frame-${index}`;
  const animations = [];
  const transition = scene.transitionOut ?? { type: "cut", durationFrames: 0 };
  const incomingTransition = scene.incomingTransition ?? { type: "cut", durationFrames: 0 };
  const fadeIn = scene.suppressEntranceAnimation
    ? 0
    : index === 0
      ? Math.min(12, scene.durationFrames)
      : incomingTransition.type === "crossfade"
        ? scene.incomingTransitionVisible === false
          ? 0
          : scene.incomingTransition.durationFrames
        : incomingTransition.type === "dip" || incomingTransition.type.startsWith("slide-")
          ? 0
          : Math.min(12, scene.durationFrames);
  if (fadeIn > 0)
    animations.push(
      `tl.to("#${wrapperId}", { opacity: 1, duration: ${toSeconds(fadeIn, fps)}, ease: "power2.out" }, ${toSeconds(scene.startFrame, fps)});`,
    );
  else
    animations.push(
      `tl.set("#${wrapperId}", { opacity: 1 }, ${toSeconds(scene.startFrame, fps)});`,
    );

  if (scene.zoom) {
    animations.push(
      `tl.fromTo("#${cameraId}", { scale: ${scene.zoom.from} }, { scale: ${scene.zoom.to}, duration: ${toSeconds(scene.zoom.durationFrames, fps)}, ease: "power2.inOut" }, ${toSeconds(scene.startFrame, fps)});`,
    );
  }

  if (transition.type === "crossfade") {
    const fadeStart = scene.endFrame - transition.durationFrames;
    if (scene.transitionVisible === false) {
      animations.push(`tl.set("#${wrapperId}", { opacity: 0 }, ${toSeconds(fadeStart, fps)});`);
    } else {
      animations.push(
        `tl.to("#${wrapperId}", { opacity: 0, duration: ${toSeconds(transition.durationFrames, fps)}, ease: "power1.inOut" }, ${toSeconds(fadeStart, fps)});`,
      );
    }
  }
  if (transition.type === "dip" && scene.transitionVisible !== false) {
    const overlayId = `dip-${index}`;
    const start = scene.endFrame - transition.durationFrames;
    animations.push(
      `tl.fromTo("#${overlayId}", { opacity: 0 }, { opacity: 1, duration: ${toSeconds(transition.durationFrames, fps)}, ease: "power1.in" }, ${toSeconds(start, fps)});`,
    );
    animations.push(
      `tl.to("#${overlayId}", { opacity: 0, duration: ${toSeconds(transition.durationFrames, fps)}, ease: "power1.out" }, ${toSeconds(scene.endFrame, fps)});`,
    );
  }

  const slideDirections = {
    "slide-left": { out: { xPercent: -100 }, in: { xPercent: 100 } },
    "slide-right": { out: { xPercent: 100 }, in: { xPercent: -100 } },
    "slide-up": { out: { yPercent: -100 }, in: { yPercent: 100 } },
    "slide-down": { out: { yPercent: 100 }, in: { yPercent: -100 } },
  };
  if (transition.type.startsWith("slide-") && scene.transitionVisible !== false) {
    const direction = slideDirections[transition.type];
    const start = scene.endFrame - transition.durationFrames;
    const values = Object.entries(direction.out)
      .map(([key, value]) => `${key}: ${value}`)
      .join(", ");
    animations.push(
      `tl.to("#${wrapperId}", { ${values}, duration: ${toSeconds(transition.durationFrames, fps)}, ease: "power1.inOut" }, ${toSeconds(start, fps)});`,
    );
  }
  if (incomingTransition.type.startsWith("slide-") && scene.incomingTransitionVisible !== false) {
    const direction = slideDirections[incomingTransition.type];
    const values = Object.entries(direction.in)
      .map(([key, value]) => `${key}: ${value}`)
      .join(", ");
    animations.push(
      `tl.fromTo("#${wrapperId}", { ${values} }, { xPercent: 0, yPercent: 0, duration: ${toSeconds(incomingTransition.durationFrames, fps)}, ease: "power1.inOut" }, ${toSeconds(scene.startFrame, fps)});`,
    );
  }

  return animations.join("\n");
}

export function getTimeline(plan) {
  const scenes = [];
  let cursor = 0;
  let incomingTransition = { type: "cut", durationFrames: 0 };

  for (let index = 0; index < plan.scenes.length; index += 1) {
    const scene = plan.scenes[index];
    const startFrame = cursor;
    const endFrame = startFrame + scene.durationFrames;
    const layers = scene.layers?.map((layer) => {
      const layerStartFrame = layer.startFrame ?? 0;
      return {
        ...layer,
        absoluteStartFrame: startFrame + layerStartFrame,
        absoluteEndFrame: startFrame + layerStartFrame + layer.durationFrames,
      };
    });
    scenes.push({ ...scene, ...(layers ? { layers } : {}), startFrame, endFrame, trackIndex: index, incomingTransition });

    const transition = scene.transitionOut ?? { type: "cut", durationFrames: 0 };
    cursor = endFrame - (transition.type === "crossfade" ? transition.durationFrames : 0);
    incomingTransition = transition;
  }

  return { scenes, durationFrames: scenes.at(-1).endFrame };
}

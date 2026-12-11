import type { AudioTrackV2, EditPlanV2 } from "./edit-plan-v2";

interface TimelineEvent {
  starts: number[];
  ends: number[];
}

/** Returns whether the conservative peak of audible audio levels may exceed full scale. */
export function hasPotentialAudioClipping(plan: EditPlanV2): boolean {
  const audibleTracks = new Map<string, AudioTrackV2>();
  for (const track of plan.tracks) {
    if (track.type === "audio" && track.visible && !track.muted) {
      audibleTracks.set(track.id, track);
    }
  }

  const events = new Map<number, TimelineEvent>();
  for (const item of plan.items) {
    if (item.type !== "audio") continue;
    const track = audibleTracks.get(item.trackId);
    if (!track) continue;

    const gainPoints = item.settings.gainPoints;
    const automationPeak =
      gainPoints && gainPoints.length > 0
        ? gainPoints.reduce((peak, point) => Math.max(peak, point.value), 0)
        : 1;
    if (track.gain === 0 || item.settings.gain === 0 || automationPeak === 0) continue;

    const peak = track.gain * item.settings.gain * automationPeak;
    if (!Number.isFinite(peak) || peak > 1) return true;
    if (peak === 0 || item.durationFrames <= 0) continue;

    const endFrame = item.startFrame + item.durationFrames;
    const startEvent = events.get(item.startFrame) ?? { starts: [], ends: [] };
    startEvent.starts.push(peak);
    events.set(item.startFrame, startEvent);

    const endEvent = events.get(endFrame) ?? { starts: [], ends: [] };
    endEvent.ends.push(peak);
    events.set(endFrame, endEvent);
  }

  let activePeakSum = 0;
  let compensation = 0;
  let activeCount = 0;
  function addToActivePeakSum(delta: number): void {
    const nextSum = activePeakSum + delta;
    compensation +=
      Math.abs(activePeakSum) >= Math.abs(delta)
        ? activePeakSum - nextSum + delta
        : delta - nextSum + activePeakSum;
    activePeakSum = nextSum;
  }

  const frames = [...events.keys()].sort((left, right) => left - right);
  for (const frame of frames) {
    const event = events.get(frame)!;
    for (const peak of event.ends) {
      addToActivePeakSum(-peak);
      activeCount -= 1;
    }
    if (activeCount === 0) {
      activePeakSum = 0;
      compensation = 0;
    }

    for (const peak of event.starts) {
      addToActivePeakSum(peak);
      activeCount += 1;
      if (activePeakSum + compensation > 1) return true;
    }
  }

  return false;
}

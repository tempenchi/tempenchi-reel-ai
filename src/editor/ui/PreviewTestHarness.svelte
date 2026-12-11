<script lang="ts">
  import type { EditPlanV2 } from "../shared/edit-plan-v2";
  import type { EditorPlanApi } from "./editor-plan-api";
  import Preview from "./Preview.svelte";

  interface Props {
    api: EditorPlanApi;
    plan: EditPlanV2;
    selectedItemId?: string;
    sendPreviewMessage: (
      target: Window,
      message: { type: string; frame?: number; trackIds?: string[] },
      targetOrigin: string,
    ) => void;
  }

  let { api, plan: initialPlan, selectedItemId, sendPreviewMessage }: Props = $props();
  let captionTrackLocked = $state<boolean | undefined>(undefined);
  let previewActive = $state(true);
  let planTitleSuffix = $state("");
  const plan = $derived({
    ...initialPlan,
    title: `${initialPlan.title ?? ""}${planTitleSuffix}`,
    tracks: initialPlan.tracks.map((track) =>
      track.type === "caption" && captionTrackLocked !== undefined
        ? { ...track, locked: captionTrackLocked }
        : track,
    ),
  });
  let playheadFrame = $state(0);
  let soloTrackIds = $state<string[]>(["music"]);
  const durationFrames = 120;

  function seek(frame: number): void {
    playheadFrame = frame;
  }
</script>

<Preview {api} {plan} {durationFrames} {playheadFrame} {soloTrackIds} {selectedItemId} {sendPreviewMessage} onSeek={seek} active={previewActive} />
<button type="button" data-testid="toggle-caption-track-lock" onclick={() => {
  captionTrackLocked = !plan.tracks.find((track) => track.type === "caption")?.locked;
}}>Toggle caption lock</button>
<button type="button" data-testid="external-seek" onclick={() => (playheadFrame = 12)}>Seek to frame 12</button>
<button type="button" data-testid="set-multiple-solo" onclick={() => (soloTrackIds = ["music", "voice"])}>Set multiple solo tracks</button>
<button type="button" data-testid="clear-solo" onclick={() => (soloTrackIds = [])}>Clear solo tracks</button>
<button type="button" data-testid="deactivate-preview" onclick={() => (previewActive = false)}>Deactivate preview</button>
<button type="button" data-testid="activate-preview" onclick={() => (previewActive = true)}>Activate preview</button>
<button type="button" data-testid="edit-preview-plan" onclick={() => (planTitleSuffix += " updated")}>Edit preview plan</button>

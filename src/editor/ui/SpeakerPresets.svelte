<script lang="ts">
  import type { EditPlanV2, SpeakerPresetV2 } from "../shared/edit-plan-v2";
  import type { EditorVoiceApi, VoiceCatalogEntry } from "./editor-voice-api";

  type Engine = SpeakerPresetV2["voice"]["engine"];
  type CatalogState = { status: "loading" | "ready" | "error"; voices: VoiceCatalogEntry[]; reason?: string };
  let { plan, disabled = false, voiceApi, onChange }: {
    plan: EditPlanV2;
    disabled?: boolean;
    voiceApi: EditorVoiceApi;
    onChange: (presets: SpeakerPresetV2[]) => string | undefined;
  } = $props();
  let open = $state(false);
  let validationError = $state("");
  let catalogs = $state<Partial<Record<Engine, CatalogState>>>({});

  function loadCatalog(engine: Engine): void {
    if (catalogs[engine]?.status === "loading" || catalogs[engine]?.status === "ready") return;
    catalogs[engine] = { status: "loading", voices: [] };
    void voiceApi.catalog(engine).then((voices) => {
      catalogs[engine] = { status: "ready", voices };
    }).catch((error) => {
      catalogs[engine] = {
        status: "error",
        voices: [],
        reason: error instanceof Error ? error.message : "話者一覧を取得できませんでした",
      };
    });
  }

  function selectedCatalogEntry(preset: SpeakerPresetV2, catalog?: CatalogState): VoiceCatalogEntry | undefined {
    return catalog?.voices.find((voice) =>
      voice.voiceId === preset.voice.voiceId && voice.speaker === preset.voice.speaker &&
      (preset.voice.engine === "elevenlabs" || voice.model === preset.voice.model),
    );
  }

  function catalogSelection(preset: SpeakerPresetV2, catalog?: CatalogState): string {
    return selectedCatalogEntry(preset, catalog)?.voiceId ?? "__existing__";
  }

  function acceptedValue(index: number, field: string): string {
    const preset = plan.speakerPresets?.[index];
    if (!preset) return "";
    if (field === "displayName") return preset.displayName;
    if (field === "engine") return preset.voice.engine;
    if (field === "speaker") return preset.voice.speaker;
    if (field === "model") return preset.voice.model;
    if (field === "voiceId") return preset.voice.voiceId;
    if (field === "font") return preset.captionStyle.font;
    if (field === "textColor") return preset.captionStyle.textColor;
    if (field === "backgroundColor") return preset.captionStyle.backgroundColor;
    if (field.startsWith("voiceSettings.")) {
      const key = field.slice("voiceSettings.".length) as "stability" | "similarityBoost" | "style" | "speed" | "useSpeakerBoost";
      const value = preset.voice.engine === "elevenlabs" ? preset.voice.voiceSettings?.[key] : undefined;
      return String(value ?? ({ stability: 0.5, similarityBoost: 0.75, style: 0, speed: 1, useSpeakerBoost: false } as const)[key]);
    }
    return "";
  }

  function update(index: number, field: string, value: string, input?: HTMLInputElement | HTMLSelectElement): void {
    const presets = structuredClone(plan.speakerPresets ?? []);
    const preset = presets[index];
    if (!preset) return;
    if (field === "displayName") preset.displayName = value;
    else if (field === "engine") {
      const engine = value as SpeakerPresetV2["voice"]["engine"];
      preset.voice = engine === "elevenlabs"
        ? { engine, speaker: preset.voice.speaker, model: "eleven_multilingual_v2", voiceId: preset.voice.voiceId, voiceSettings: {} }
        : { engine, speaker: preset.voice.speaker, model: preset.voice.model, voiceId: preset.voice.voiceId };
    }
    else if (field === "speaker") preset.voice.speaker = value;
    else if (field === "catalog") {
      const entry = catalogs[preset.voice.engine]?.voices.find((voice) => voice.voiceId === value);
      if (!entry) return;
      if (preset.voice.engine === "elevenlabs")
        preset.voice = { ...preset.voice, speaker: entry.speaker, voiceId: entry.voiceId };
      else
        preset.voice = { ...preset.voice, speaker: entry.speaker, model: entry.model, voiceId: entry.voiceId };
    }
    else if (field === "model") {
      if (preset.voice.engine === "elevenlabs") {
        const supported = value === "eleven_v3"
          ? ["stability"]
          : value === "eleven_v4" || value === "eleven_v4_turbo"
            ? ["stability", "similarityBoost"]
            : ["stability", "similarityBoost", "style", "useSpeakerBoost", "speed"];
        const voiceSettings = Object.fromEntries(
          Object.entries(preset.voice.voiceSettings ?? {}).filter(([key]) => supported.includes(key)),
        ) as NonNullable<Extract<SpeakerPresetV2["voice"], { engine: "elevenlabs" }>["voiceSettings"]>;
        preset.voice = { ...preset.voice, model: value, voiceSettings };
      } else preset.voice.model = value;
    }
    else if (field === "voiceId") preset.voice.voiceId = value;
    else if (field === "font") preset.captionStyle.font = value;
    else if (field === "textColor") preset.captionStyle.textColor = value;
    else if (field === "backgroundColor") preset.captionStyle.backgroundColor = value;
    else if (field.startsWith("voiceSettings.")) {
      const key = field.slice("voiceSettings.".length) as "stability" | "similarityBoost" | "style" | "speed" | "useSpeakerBoost";
      if (preset.voice.engine === "elevenlabs") preset.voice.voiceSettings = {
        ...preset.voice.voiceSettings,
        [key]: key === "useSpeakerBoost" ? value === "true" : Number(value),
      };
    }
    validationError = onChange(presets) ?? "";
    if (validationError && input) {
      const accepted = acceptedValue(index, field);
      if (input instanceof HTMLInputElement && input.type === "checkbox") input.checked = accepted === "true";
      else input.value = accepted;
    }
    if (field === "engine") loadCatalog(value as Engine);
  }

  function add(): void {
    validationError = onChange([...(plan.speakerPresets ?? []), {
      id: crypto.randomUUID(), displayName: "新しい話者",
      voice: { engine: "voicevox", speaker: "1", model: "voicevox", voiceId: "1" },
      captionStyle: { font: "Noto Sans JP", textColor: "#FFFFFF", backgroundColor: "rgba(8, 12, 18, 0.78)" },
    }]) ?? "";
    loadCatalog("voicevox");
  }
</script>

<button class="settings-button" type="button" disabled={disabled} onclick={() => { open = true; for (const preset of plan.speakerPresets ?? []) loadCatalog(preset.voice.engine); }}>設定</button>
{#if open}
  <div class="backdrop" role="presentation" onclick={(event) => { if (event.target === event.currentTarget) open = false; }}>
    <dialog open class="dialog" aria-labelledby="speaker-presets-title">
      <header><h2 id="speaker-presets-title">字幕・ナレーション設定</h2><button type="button" onclick={() => (open = false)}>閉じる</button></header>
      {#each plan.speakerPresets ?? [] as preset, index (preset.id)}
        {@const catalog = catalogs[preset.voice.engine]}
        {@const selectedVoice = selectedCatalogEntry(preset, catalog)}
        <fieldset disabled={disabled}>
          <legend>{preset.displayName || "話者"}</legend>
          <label>表示名<input maxlength="100" value={preset.displayName} onchange={(event) => update(index, "displayName", event.currentTarget.value, event.currentTarget)} /></label>
          <label>音声エンジン<select value={preset.voice.engine} onchange={(event) => update(index, "engine", event.currentTarget.value, event.currentTarget)}><option value="voicevox">VOICEVOX</option><option value="aivis">AivisSpeech</option><option value="elevenlabs">ElevenLabs</option></select></label>
          <label>話者 / スタイル
            <select data-testid={`speaker-preset-voice-${index}`} value={catalogSelection(preset, catalog)} disabled={disabled || catalog?.status !== "ready"} onchange={(event) => update(index, "catalog", event.currentTarget.value, event.currentTarget)}>
              {#if !selectedVoice}<option value="__existing__">現在の設定: {preset.voice.speaker} / {preset.voice.model} / {preset.voice.voiceId}</option>{/if}
              {#each catalog?.voices ?? [] as voice (voice.voiceId)}<option value={voice.voiceId}>{voice.label}</option>{/each}
            </select>
          </label>
          {#if catalog?.status === "loading"}<p role="status">話者一覧を取得中です…</p>{:else if catalog?.status === "error"}<p role="status">{catalog.reason}</p>{:else if catalog?.status === "ready" && !selectedVoice}<p role="status">保存済みIDは現在の一覧にありません。設定を保持しています。</p>{/if}
          {#if preset.voice.engine === "elevenlabs"}<label>モデル<select value={preset.voice.model} onchange={(event) => update(index, "model", event.currentTarget.value, event.currentTarget)}>{#each ["eleven_v3", "eleven_v4", "eleven_v4_turbo", "eleven_multilingual_v2", "eleven_flash_v2_5", "eleven_flash_v2"] as model}<option value={model}>{model}</option>{/each}</select></label>{/if}
          {#if preset.voice.engine === "elevenlabs"}
            <label>安定性<input type="number" min="0" max="1" step="0.05" value={preset.voice.voiceSettings?.stability ?? 0.5} onchange={(event) => update(index, "voiceSettings.stability", event.currentTarget.value, event.currentTarget)} /></label>
            {#if preset.voice.model !== "eleven_v3"}<label>類似度<input type="number" min="0" max="1" step="0.05" value={preset.voice.voiceSettings?.similarityBoost ?? 0.75} onchange={(event) => update(index, "voiceSettings.similarityBoost", event.currentTarget.value, event.currentTarget)} /></label>{/if}
            {#if ["eleven_multilingual_v2", "eleven_flash_v2_5", "eleven_flash_v2"].includes(preset.voice.model)}
              <label>スタイル<input type="number" min="0" max="1" step="0.05" value={preset.voice.voiceSettings?.style ?? 0} onchange={(event) => update(index, "voiceSettings.style", event.currentTarget.value, event.currentTarget)} /></label>
              <label>速度<input type="number" min="0.7" max="1.2" step="0.05" value={preset.voice.voiceSettings?.speed ?? 1} onchange={(event) => update(index, "voiceSettings.speed", event.currentTarget.value, event.currentTarget)} /></label>
              <label><input type="checkbox" checked={preset.voice.voiceSettings?.useSpeakerBoost ?? false} onchange={(event) => update(index, "voiceSettings.useSpeakerBoost", String(event.currentTarget.checked), event.currentTarget)} />話者ブースト</label>
            {/if}
          {/if}
          <label>字幕フォント<input maxlength="64" value={preset.captionStyle.font} onchange={(event) => update(index, "font", event.currentTarget.value, event.currentTarget)} /></label>
          <label>字幕文字色<input maxlength="64" value={preset.captionStyle.textColor} onchange={(event) => update(index, "textColor", event.currentTarget.value, event.currentTarget)} /></label>
          <label>字幕背景色<input maxlength="64" value={preset.captionStyle.backgroundColor} onchange={(event) => update(index, "backgroundColor", event.currentTarget.value, event.currentTarget)} /></label>
          <button type="button" onclick={() => (validationError = onChange((plan.speakerPresets ?? []).filter((_, candidate) => candidate !== index)) ?? "")}>削除</button>
        </fieldset>
      {/each}
      <button type="button" disabled={disabled} onclick={add}>プリセットを追加</button>
      {#if validationError}<p role="alert" class="validation-error">{validationError}</p>{/if}
      <p>APIキーなどの認証情報は保存されません。</p>
    </dialog>
  </div>
{/if}

<style>
  .settings-button { border: 1px solid #394237; border-radius: 5px; padding: 8px 10px; background: #1b211a; color: #d6decf; font: inherit; cursor: pointer; }
  .backdrop { position: fixed; inset: 0; z-index: 30; display: grid; place-items: center; padding: 20px; background: rgb(0 0 0 / 65%); }
  .dialog { width: min(680px, 100%); max-height: 85vh; overflow: auto; border: 1px solid #47513f; border-radius: 10px; padding: 20px; background: #171b17; color: #edf0e9; }
  header { display: flex; justify-content: space-between; align-items: center; }
  fieldset { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin: 14px 0; border: 1px solid #394237; }
  label { display: grid; gap: 4px; font-size: 13px; }
  input, select, button { min-width: 0; border: 1px solid #394237; border-radius: 4px; padding: 7px; background: #10130f; color: inherit; font: inherit; }
  p { color: #aab4a2; font-size: 12px; }
  .validation-error { color: #ff8c81; }
</style>

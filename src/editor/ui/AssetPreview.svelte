<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { AssetCatalogEntry, AssetMetadata } from "../shared/asset-types";
  import { isSafeAssetPath } from "../shared/asset-types";

  interface Props {
    token?: string;
    entry: AssetCatalogEntry;
    metadata?: AssetMetadata;
    metadataLoading?: boolean;
    metadataError?: string;
    onRetryMetadata?: () => void;
    onReturnToTimeline: () => void;
  }

  type ProxyState = "pending" | "processing" | "ready" | "failed" | "cancelled";

  let {
    token = "",
    entry,
    metadata,
    metadataLoading = false,
    metadataError = "",
    onRetryMetadata = () => {},
    onReturnToTimeline,
  }: Props = $props();
  let loadStatus = $state<"loading" | "ready" | "error">("loading");
  let videoElement = $state<HTMLVideoElement | undefined>(undefined);
  let audioElement = $state<HTMLAudioElement | undefined>(undefined);
  let mediaDuration = $state(0);
  let mediaCurrentTime = $state(0);
  let proxyUrl = $state("");
  let proxyState = $state<ProxyState>();
  let proxyError = $state("");
  let proxyFallbackEnabled = $state(false);
  let proxyTimer: number | undefined;
  let proxyGeneration = 0;
  let destroyed = false;

  const assetUrl = $derived.by(() => {
    if (!isSafeAssetPath(entry.asset)) return undefined;
    const encodedPath = entry.asset.split("/").map(encodeURIComponent).join("/");
    return new URL(`/${encodedPath}`, window.location.origin).href;
  });

  function formatDuration(seconds: number): string {
    return `${new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 2 }).format(seconds)} 秒`;
  }

  function markReady(): void {
    loadStatus = "ready";
  }

  function syncMediaTime(): void {
    const media = videoElement ?? audioElement;
    if (!media) return;
    mediaDuration = videoElement && proxyUrl && !metadataLoading && metadata?.kind === "video"
      ? metadata.durationSeconds
      : Number.isFinite(media.duration) ? media.duration : 0;
    mediaCurrentTime = Number.isFinite(media.currentTime) ? media.currentTime : 0;
    loadStatus = "ready";
  }

  function seekMedia(event: Event): void {
    const media = videoElement ?? audioElement;
    if (!media || !Number.isFinite(media.duration)) return;
    media.currentTime = Number((event.currentTarget as HTMLInputElement).value);
    mediaCurrentTime = media.currentTime;
  }

  function formatTime(seconds: number): string {
    const safeTime = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
    return `${Math.floor(safeTime / 60)}:${String(safeTime % 60).padStart(2, "0")}`;
  }

  function markFailed(): void {
    if (videoElement && proxyUrl) {
      proxyGeneration += 1;
      proxyUrl = "";
      proxyState = "failed";
      proxyFallbackEnabled = true;
      proxyError = "動画proxyを読み込めません。元素材へ切り替えました。";
    }
    loadStatus = "error";
  }

  async function requestVideoProxy(retry = false): Promise<void> {
    if (entry.kind !== "video" || !isSafeAssetPath(entry.asset)) return;
    const generation = ++proxyGeneration;
    proxyState = "pending";
    try {
      const query = new URLSearchParams({ asset: entry.asset, ...(retry ? { retry: "1" } : {}) });
      const response = await fetch(`/api/video-proxy/status?${query}`, {
        cache: "no-store",
        headers: { "X-Editor-Token": token },
      });
      if (!response.ok) throw new Error("動画proxyの状態を取得できませんでした。");
      const result = await response.json() as { state?: ProxyState; error?: string; url?: string };
      if (destroyed || generation !== proxyGeneration) return;
      proxyState = result.state;
      proxyError = result.error ?? "";
      if (result.state === "failed" || result.state === "cancelled") proxyFallbackEnabled = true;
      if (result.state === "ready" && result.url && videoElement) {
        const time = videoElement.currentTime;
        const wasPlaying = !videoElement.paused;
        videoElement.addEventListener("loadedmetadata", () => {
          if (destroyed || generation !== proxyGeneration) return;
          if (Number.isFinite(time)) videoElement!.currentTime = time;
          if (wasPlaying) void videoElement!.play().catch(() => {});
        }, { once: true });
        proxyUrl = result.url;
        videoElement.load();
      } else if (result.state === "pending" || result.state === "processing") {
        proxyTimer = window.setTimeout(() => void requestVideoProxy(), 750);
      }
    } catch (error) {
      if (destroyed || generation !== proxyGeneration) return;
      proxyState = "failed";
      proxyFallbackEnabled = true;
      proxyError = error instanceof Error ? error.message : String(error);
    }
  }

  async function cancelVideoProxy(): Promise<void> {
    ++proxyGeneration;
    window.clearTimeout(proxyTimer);
    await fetch("/api/video-proxy/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Editor-Token": token },
      body: JSON.stringify({ asset: entry.asset }),
    }).catch(() => {});
    proxyState = "cancelled";
    proxyFallbackEnabled = true;
    proxyError = "動画proxy生成をキャンセルしました。元素材でプレビューしています。";
  }

  onMount(() => {
    if (entry.kind === "video" && token) void requestVideoProxy();
  });

  onDestroy(() => {
    destroyed = true;
    ++proxyGeneration;
    window.clearTimeout(proxyTimer);
    const media = videoElement ?? audioElement;
    if (!media) return;
    media.pause();
    media.removeAttribute("src");
    media.load();
  });
</script>

<section class="asset-preview" aria-labelledby="asset-preview-title" data-testid="asset-preview">
  <header class="preview-heading">
    <div class="heading-copy">
      <p class="eyebrow">ASSET PREVIEW</p>
      <h2 id="asset-preview-title">素材プレビュー</h2>
      <p class="asset-path" title={entry.asset}>{entry.asset}</p>
      <div class="asset-facts" data-testid="asset-metadata" aria-busy={metadataLoading}>
        {#if metadata}
          {#if metadata.kind === "video"}
            <span>尺 {formatDuration(metadata.durationSeconds)}</span>
            <span>{metadata.width} × {metadata.height} px</span>
          {:else if metadata.kind === "audio"}
            <span>尺 {formatDuration(metadata.durationSeconds)}</span>
          {:else}
            <span>{metadata.width} × {metadata.height} px</span>
          {/if}
          <span>形式 {metadata.extension.slice(1).toUpperCase()}</span>
        {:else if metadataLoading}
          <span role="status">素材情報を読み込んでいます…</span>
        {:else if metadataError}
          <span class="metadata-error" role="alert">素材情報を取得できませんでした: {metadataError}</span>
          <button type="button" class="retry-button" data-testid="retry-asset-metadata" onclick={onRetryMetadata}>再試行</button>
        {/if}
      </div>
    </div>
    <button type="button" class="return-button" onclick={onReturnToTimeline}>編集プレビューへ戻る</button>
  </header>

  <div class="preview-stage" class:loading={loadStatus === "loading"}>
    {#if assetUrl && entry.kind === "video"}
      <video
        bind:this={videoElement}
        data-testid="asset-video"
        src={proxyUrl || (!token || proxyFallbackEnabled ? assetUrl : undefined)}
        controls
        preload="metadata"
        playsinline
        aria-label={entry.asset}
        onloadedmetadata={syncMediaTime}
        ontimeupdate={syncMediaTime}
        ondurationchange={syncMediaTime}
        onerror={markFailed}
      >
        <track kind="captions" srclang="ja" label="字幕" />
      </video>
    {:else if assetUrl && entry.kind === "audio"}
      <div class="audio-preview">
        <span class="audio-icon" aria-hidden="true">♫</span>
        <audio
          bind:this={audioElement}
          data-testid="asset-audio"
          src={assetUrl}
          controls
          preload="metadata"
          aria-label={entry.asset}
          onloadedmetadata={syncMediaTime}
          ontimeupdate={syncMediaTime}
          ondurationchange={syncMediaTime}
          onerror={markFailed}
        ></audio>
      </div>
    {:else if assetUrl && entry.kind === "image"}
      <img data-testid="asset-image" src={assetUrl} alt={entry.asset} onload={markReady} onerror={markFailed} />
    {:else}
      <p class="preview-error" role="alert">安全な素材パスではありません。</p>
    {/if}
    {#if loadStatus === "loading" && assetUrl}
      <p class="loading-message" role="status">素材を読み込んでいます…</p>
    {:else if loadStatus === "error"}
      <p class="preview-error" role="alert" data-testid="asset-preview-error">
        この素材をブラウザーでプレビューできません。形式が未対応か、ファイルを読み込めませんでした。
      </p>
    {/if}
  </div>

  {#if entry.kind === "video" && (proxyState === "pending" || proxyState === "processing")}
    <div class="asset-proxy-status" role="status">
      <span>{proxyState === "processing" ? "動画proxyを生成しています…" : "動画proxyを待っています…"}</span>
      <button type="button" onclick={cancelVideoProxy}>キャンセル</button>
    </div>
  {:else if entry.kind === "video" && (proxyState === "failed" || proxyState === "cancelled")}
    <div class="asset-proxy-status" role="alert">
      <span>{proxyError || "元素材でプレビューしています。"}</span>
      <button type="button" onclick={() => void requestVideoProxy(true)}>再試行</button>
    </div>
  {/if}

  {#if entry.kind === "video" || entry.kind === "audio"}
    <div class="seek-control">
      <span>{formatTime(mediaCurrentTime)}</span>
      <input
        type="range"
        min="0"
        max={mediaDuration}
        step="0.1"
        value={Math.min(mediaCurrentTime, mediaDuration)}
        aria-label="素材プレビュー位置"
        data-testid="asset-preview-seek"
        disabled={loadStatus !== "ready" || mediaDuration <= 0}
        oninput={seekMedia}
      />
      <span>{formatTime(mediaDuration)}</span>
    </div>
  {/if}

  <footer class="preview-footer">素材単体のプレビューです。タイムラインの再生位置とは連動しません。</footer>
</section>

<style>
  .asset-preview { width: 100%; min-width: 0; margin: 0; border: 1px solid #2d352c; border-radius: 7px; background: #171b17; }
  .preview-heading { display: flex; min-width: 0; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 16px; }
  .heading-copy { min-width: 0; }
  .eyebrow { margin: 0 0 5px; color: #9ca69a; font-size: 10px; font-weight: 700; letter-spacing: .13em; }
  h2 { margin: 0; font-size: 16px; font-weight: 650; }
  .asset-path { overflow: hidden; margin: 5px 0 0; color: #9da69a; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
  .asset-facts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; margin-top: 7px; color: #b7c1b0; font-size: 10px; }
  .asset-proxy-status { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid #735d36; color: #ffe5a8; font-size: 11px; }
  .metadata-error { color: #ffd5c8; }
  .retry-button { border: 1px solid #48533f; border-radius: 4px; padding: 3px 7px; background: #20271e; color: #dce5d4; font: inherit; cursor: pointer; }
  .retry-button:hover { border-color: #b8eb70; }
  .retry-button:focus-visible { outline: 2px solid #b8eb70; outline-offset: 2px; }
  .return-button { flex: none; min-height: 34px; border: 1px solid #48533f; border-radius: 4px; padding: 6px 9px; background: #20271e; color: #dce5d4; font: inherit; font-size: 10px; cursor: pointer; }
  .return-button:hover { border-color: #b8eb70; }
  .return-button:focus-visible { outline: 2px solid #b8eb70; outline-offset: 2px; }
  .preview-stage { position: relative; display: grid; width: 100%; min-height: 180px; aspect-ratio: 16 / 9; max-height: min(62vh, calc(100vh - 330px)); place-items: center; overflow: hidden; border-block: 1px solid #2a3029; background: #0f141b; }
  .preview-stage > video, .preview-stage > img { display: block; width: 100%; height: 100%; object-fit: contain; }
  .audio-preview { display: grid; width: min(520px, calc(100% - 32px)); gap: 22px; place-items: center; padding: 24px; }
  .audio-icon { display: grid; width: 92px; height: 92px; place-items: center; border: 1px solid #4f7678; border-radius: 50%; background: #193034; color: #a6dce0; font-size: 43px; }
  audio { width: 100%; }
  .seek-control { display: grid; grid-template-columns: 36px minmax(0, 1fr) 36px; align-items: center; gap: 10px; padding: 8px 16px; color: #e0e6dc; font-size: 10px; font-variant-numeric: tabular-nums; }
  .seek-control input { width: 100%; accent-color: #b8eb70; }
  .seek-control input:disabled { opacity: .5; }
  .loading-message, .preview-error { position: absolute; margin: 0; padding: 16px; color: #a9b2a5; font-size: 11px; text-align: center; }
  .preview-error { color: #ffd5c8; }
  .preview-footer { min-height: 38px; padding: 12px 16px; color: #899386; font-size: 10px; }
  @media (max-width: 620px) {
    .preview-heading { align-items: flex-start; flex-direction: column; }
    .preview-stage { max-height: 58vh; }
  }
</style>

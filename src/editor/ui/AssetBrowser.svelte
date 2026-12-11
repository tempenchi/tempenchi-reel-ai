<script lang="ts">
  import { onMount, untrack } from "svelte";
  import type { AssetCatalog, AssetCatalogEntry, AssetKind } from "../shared/asset-types";
  import type { Track } from "../shared/edit-plan-v2";
  import { EditorAssetApiError, type EditorAssetApi } from "./editor-asset-api";

  interface ImportRow {
    id: string;
    file: File;
    status: "pending" | "uploading" | "succeeded" | "failed";
    asset?: string;
    message?: string;
    retryable: boolean;
  }

  interface Props {
    api: Pick<EditorAssetApi, "list" | "prepareImport" | "uploadImportFile">;
    layoutMode?: "wide" | "compact";
    wideExpanded?: boolean;
    onToggleWide?: () => void;
    selectedAssetPath?: string;
    tracks?: Track[];
    canAddSelectedAsset?: boolean;
    onSelect: (entry?: AssetCatalogEntry) => void;
    onAddToTimeline?: (asset: string, trackId?: string) => void;
  }

  let {
    api,
    layoutMode = "wide",
    wideExpanded = true,
    onToggleWide,
    selectedAssetPath,
    tracks = [],
    canAddSelectedAsset = false,
    onSelect,
    onAddToTimeline,
  }: Props = $props();
  let catalog = $state<AssetCatalog | null>(null);
  let resolvedSelectionPath = $state<string | undefined>();
  let currentFolder = $state("assets");
  let searchText = $state("");
  let kindFilter = $state<AssetKind | "all">("all");
  let loading = $state(true);
  let errorMessage = $state("");
  let importError = $state("");
  let importRows = $state<ImportRow[]>([]);
  let importTicket = $state("");
  let importFolder = $state("");
  let importInProgress = $state(false);
  let fileInput = $state<HTMLInputElement | undefined>(undefined);
  const isNarrowViewport = $derived(layoutMode === "compact");
  let compactExpanded = $state(untrack(() => layoutMode === "wide"));
  const isExpanded = $derived(isNarrowViewport ? compactExpanded : wideExpanded);
  const isWideCollapsed = $derived(!isNarrowViewport && !isExpanded);
  let requestVersion = 0;
  let placementTrackId = $state("auto");

  $effect(() => {
    resolvedSelectionPath = selectedAssetPath;
  });

  const kindLabels: Record<AssetKind, string> = {
    video: "動画",
    image: "画像",
    audio: "音声",
  };
  const hasRetryableImports = $derived(importRows.some((row) => row.retryable));
  const selectedEntry = $derived(catalog?.assets.find((entry) => entry.asset === resolvedSelectionPath));
  const placementTrackType = $derived(
    selectedEntry?.kind === "video" || selectedEntry?.kind === "image" ? "video" : "audio",
  );
  const placementTracks = $derived(
    tracks
      .filter((track) => track.type === placementTrackType && !track.locked)
      .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id)),
  );

  $effect(() => {
    if (placementTrackId !== "auto" && !placementTracks.some((track) => track.id === placementTrackId)) {
      placementTrackId = "auto";
    }
  });

  const breadcrumbs = $derived(
    currentFolder.split("/").reduce<string[]>((parts, segment, index) => {
      const previous = parts.at(-1);
      parts.push(index === 0 ? segment : `${previous}/${segment}`);
      return parts;
    }, []),
  );
  const childFolders = $derived(
    (catalog?.folders ?? [])
      .filter((folder) => folder !== currentFolder && parentPath(folder) === currentFolder)
      .sort((left, right) => left.localeCompare(right)),
  );
  const visibleAssets = $derived.by(() => {
    const query = searchText.trim().toLocaleLowerCase();
    return (catalog?.assets ?? []).filter((entry) => {
      if (kindFilter !== "all" && entry.kind !== kindFilter) return false;
      if (query) return fileName(entry.asset).toLocaleLowerCase().includes(query);
      return parentPath(entry.asset) === currentFolder;
    });
  });

  onMount(() => {
    void loadCatalog(false);
    return () => {
      requestVersion += 1;
    };
  });

  $effect(() => {
    compactExpanded = layoutMode === "wide";
  });

  function toggleExpanded(): void {
    if (isNarrowViewport) compactExpanded = !compactExpanded;
    else onToggleWide?.();
  }

  function parentPath(assetPath: string): string {
    return assetPath.slice(0, assetPath.lastIndexOf("/"));
  }

  function fileName(assetPath: string): string {
    return assetPath.split("/").at(-1) ?? assetPath;
  }

  async function loadCatalog(refresh: boolean): Promise<boolean> {
    const version = ++requestVersion;
    loading = true;
    errorMessage = "";
    try {
      const result = await api.list(refresh);
      if (version !== requestVersion) return false;
      catalog = result;
      if (!result.folders.includes(currentFolder)) currentFolder = "assets";
      if (resolvedSelectionPath) {
        const selected = result.assets.find((entry) => entry.asset === resolvedSelectionPath);
        resolvedSelectionPath = selected?.asset;
        onSelect(selected);
      }
      return true;
    } catch (error) {
      if (version !== requestVersion) return false;
      errorMessage = error instanceof Error ? error.message : "素材一覧を読み込めませんでした";
      return false;
    } finally {
      if (version === requestVersion) loading = false;
    }
  }

  function selectEntry(entry: AssetCatalogEntry): void {
    resolvedSelectionPath = entry.asset;
    onSelect(entry);
  }

  function addSelectedAsset(): void {
    if (!resolvedSelectionPath || !canAddSelectedAsset) return;
    onAddToTimeline?.(resolvedSelectionPath, placementTrackId === "auto" ? undefined : placementTrackId);
  }

  function chooseFiles(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (!files.length || importInProgress) return;
    void beginImport(files);
  }

  async function beginImport(files: File[]): Promise<void> {
    if (importInProgress) return;
    importInProgress = true;
    importRows = files.map((file, index) => ({
      id: `${Date.now()}-${index}`,
      file,
      status: "pending",
      retryable: false,
    }));
    importTicket = "";
    importFolder = currentFolder;
    importError = "";
    try {
      const prepared = await api.prepareImport(
        importFolder,
        importRows.map(({ id, file }) => ({ id, name: file.name, size: file.size })),
      );
      importTicket = prepared.ticket;
      importRows = importRows.map((row, index) => {
        const result = prepared.files[index]!;
        return {
          ...row,
          status: result.status === "failed" ? "failed" : "pending",
          message: result.message,
          retryable: false,
        };
      });
    } catch (error) {
      importError = describeImportError(error, importRows);
      importInProgress = false;
      return;
    }
    await uploadRows(importRows.filter((row) => row.status === "pending").map((row) => row.id));
  }

  async function retryFailedImports(): Promise<void> {
    if (importInProgress) return;
    await uploadRows(importRows.filter((row) => row.retryable).map((row) => row.id));
  }

  async function uploadRows(ids: string[]): Promise<void> {
    importInProgress = true;
    importError = "";
    let latestSuccessfulAsset: string | undefined;
    try {
      for (const id of ids) {
        const row = importRows.find((candidate) => candidate.id === id);
        if (!row) continue;
        updateImportRow(id, { status: "uploading", retryable: false, message: undefined });
        try {
          const result = await api.uploadImportFile(importTicket, id, row.file);
          if (result.status === "succeeded") latestSuccessfulAsset = result.asset;
          updateImportRow(id, {
            status: result.status === "succeeded" ? "succeeded" : "failed",
            asset: result.asset,
            message: result.message,
            retryable: result.status !== "succeeded",
          });
          if (result.status === "failed" && (result.code === "IMPORT_SESSION_EXPIRED" || result.code === "IMPORT_NOT_FOUND")) {
            markPendingImportsUnavailable(result.message ?? "取り込みticketを利用できません。素材を選び直してください。");
            break;
          }
        } catch (error) {
          if (
            error instanceof EditorAssetApiError &&
            (error.status === 404 || error.status === 410)
          ) {
            updateImportRow(id, {
              status: "failed",
              message: "取り込みticketの有効期限が切れたか見つかりません。素材を選び直してください。",
              retryable: false,
            });
            markPendingImportsUnavailable("取り込みticketを利用できません。素材を選び直してください。");
            break;
          }
          updateImportRow(id, {
            status: "failed",
            message: error instanceof Error ? error.message : "アップロードに失敗しました。",
            retryable: true,
          });
        }
      }
    } finally {
      importInProgress = false;
    }

    if (latestSuccessfulAsset) {
      searchText = "";
      kindFilter = "all";
      currentFolder = parentPath(latestSuccessfulAsset);
      resolvedSelectionPath = latestSuccessfulAsset;
      await loadCatalog(true);
    }
  }

  function updateImportRow(id: string, update: Partial<ImportRow>): void {
    importRows = importRows.map((row) => (row.id === id ? { ...row, ...update } : row));
  }

  function markPendingImportsUnavailable(message: string): void {
    importRows = importRows.map((row) =>
      row.status === "pending"
        ? { ...row, status: "failed", message, retryable: false }
        : row,
    );
  }

  function describeImportError(error: unknown, rows: ImportRow[]): string {
    if (!(error instanceof EditorAssetApiError)) {
      return error instanceof Error ? error.message : "素材の取り込みを開始できませんでした。";
    }
    const actual = error.details.actual;
    const limit = error.details.limit;
    switch (error.code) {
      case "FILE_COUNT_LIMIT":
        if (typeof actual !== "number" || typeof limit !== "number") return error.message;
        return `選択したファイルは${actual}件です（上限${limit}件）。コピーを開始していません。`;
      case "FILE_SIZE_LIMIT": {
        const row = rows.find((candidate) => candidate.id === error.details.id);
        if (typeof actual !== "number" || typeof limit !== "number") return error.message;
        return `${row?.file.name ?? "選択したファイル"}（${formatBytes(actual)}）は1ファイルの上限（${formatBytes(limit)}）を超えています。コピーを開始していません。`;
      }
      case "TOTAL_SIZE_LIMIT": {
        if (typeof limit !== "number") return error.message;
        return `選択全体のサイズ${formatBytes(rows.reduce((sum, row) => sum + row.file.size, 0))}は上限${formatBytes(limit)}を超えています。コピーを開始していません。`;
      }
      default:
        return error.message;
    }
  }

  function formatBytes(bytes: number): string {
    return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  }
</script>

<section
  class="asset-browser"
  class:wide-collapsed={isWideCollapsed}
  aria-label={isWideCollapsed ? "素材" : undefined}
  aria-labelledby={isWideCollapsed ? undefined : "asset-browser-title"}
  data-testid="asset-browser"
>
  <header class="browser-heading">
    {#if isWideCollapsed}
      <button
        type="button"
        class="rail-toggle"
        data-testid="asset-browser-toggle"
        aria-label="素材パネルを展開"
        aria-expanded="false"
        aria-controls="asset-browser-content"
        onclick={toggleExpanded}
      >
        <svg aria-hidden="true" viewBox="0 0 16 16"><rect x="1.5" y="2" width="13" height="12" rx="1" /><path d="M5 2v12M8.5 6 11 8l-2.5 2" /></svg>
      </button>
    {:else}
      <div>
        <p class="eyebrow">ASSETS</p>
        <h2 id="asset-browser-title">素材</h2>
      </div>
      <div class="heading-actions">
        <button type="button" data-testid="add-assets" onclick={() => fileInput?.click()} disabled={importInProgress}>素材を追加</button>
        <input
          bind:this={fileInput}
          class="sr-only"
          data-testid="asset-file-input"
          type="file"
          disabled={importInProgress}
          multiple
          accept=".png,.jpg,.jpeg,.webp,.svg,.gif,.mp4,.mov,.webm,.m4v,.mkv,.wav,.mp3,.m4a,.aac,.flac,.ogg"
          aria-label="追加する素材ファイル"
          onchange={chooseFiles}
        />
        <button type="button" data-testid="refresh-assets" onclick={() => loadCatalog(true)} disabled={loading} aria-label="素材一覧を更新">↻</button>
        {#if isNarrowViewport}
          <button
            type="button"
            data-testid="asset-browser-toggle"
            aria-label={isExpanded ? "素材一覧を隠す" : "素材一覧を表示"}
            aria-expanded={isExpanded}
            aria-controls="asset-browser-content"
            onclick={toggleExpanded}
          >{isExpanded ? "隠す" : "表示"}</button>
        {:else if onToggleWide}
          <button
            type="button"
            class="panel-toggle"
            data-testid="asset-browser-toggle"
            aria-label="素材パネルを折りたたむ"
            aria-expanded={isExpanded}
            aria-controls="asset-browser-content"
            onclick={toggleExpanded}
          >
            <svg aria-hidden="true" viewBox="0 0 16 16"><rect x="1.5" y="2" width="13" height="12" rx="1" /><path d="M5 2v12M8.5 6 11 8l-2.5 2" /></svg>
          </button>
        {/if}
      </div>
    {/if}
  </header>

  <div id="asset-browser-content" class="browser-content" hidden={!isExpanded}>
    <div class="browser-tools">
      <label>
        <span class="sr-only">素材名で検索</span>
        <input
          data-testid="asset-search"
          type="search"
          placeholder="素材名を検索"
          bind:value={searchText}
        />
      </label>
      <label>
        <span class="sr-only">素材の種類</span>
        <select data-testid="asset-kind-filter" bind:value={kindFilter}>
          <option value="all">すべての種類</option>
          <option value="video">動画</option>
          <option value="image">画像</option>
          <option value="audio">音声</option>
        </select>
      </label>
    </div>

    {#if catalog?.truncated}
      <p class="catalog-warning" role="status" data-testid="asset-catalog-truncated">一部の素材を表示できていません。更新して再試行してください。</p>
    {/if}
    {#if errorMessage}
      <p class="catalog-error" role="alert">{errorMessage}</p>
    {/if}
    {#if importError}
      <p class="catalog-error" role="alert" data-testid="asset-import-error">{importError}</p>
    {/if}

    {#if !searchText.trim()}
      <nav class="breadcrumbs" aria-label="素材フォルダー">
        {#each breadcrumbs as folder}
          <button
            type="button"
            aria-current={folder === currentFolder ? "location" : undefined}
            onclick={() => (currentFolder = folder)}
          >{folder === "assets" ? "素材" : folder.slice(folder.lastIndexOf("/") + 1)}</button>
          {#if folder !== currentFolder}<span aria-hidden="true">/</span>{/if}
        {/each}
      </nav>
    {:else}
      <p class="search-scope">全フォルダーからの検索結果</p>
    {/if}

    <div class="asset-list" aria-busy={loading}>
      {#if loading && !catalog}
        <p class="empty-state" role="status">素材一覧を読み込んでいます…</p>
      {:else if childFolders.length > 0 && !searchText.trim()}
        <ul class="folders" aria-label="サブフォルダー">
          {#each childFolders as folder}
            <li>
              <button type="button" class="folder-entry" data-folder-path={folder} onclick={() => (currentFolder = folder)}>
                <span aria-hidden="true">▸</span>
                <span>{folder.slice(folder.lastIndexOf("/") + 1)}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}

      {#if visibleAssets.length > 0}
        <ul class="assets" aria-label="素材ファイル">
          {#each visibleAssets as entry (entry.asset)}
            <li>
              <button
                type="button"
                class="asset-entry"
                class:selected={resolvedSelectionPath === entry.asset}
                data-asset-path={entry.asset}
                aria-pressed={resolvedSelectionPath === entry.asset}
                onclick={() => selectEntry(entry)}
              >
                <span class={`kind-icon kind-${entry.kind}`} aria-hidden="true">{entry.kind === "video" ? "▶" : entry.kind === "image" ? "▧" : "♫"}</span>
                <span class="asset-copy">
                  <strong>{fileName(entry.asset)}</strong>
                  <small>{searchText.trim() ? entry.asset : `${kindLabels[entry.kind]} · ${entry.extension}`}</small>
                </span>
              </button>
            </li>
          {/each}
        </ul>
      {:else if !loading && !errorMessage}
        <p class="empty-state">{searchText.trim() ? "一致する素材がありません。" : "このフォルダーに素材はありません。"}</p>
      {/if}
    </div>

    {#if resolvedSelectionPath}
      <p class="selected-path" data-testid="selected-asset-path">{resolvedSelectionPath}</p>
      {#if selectedEntry}
        <div class="placement-controls">
          <label for="placement-track">配置先トラック</label>
          <select id="placement-track" data-testid="placement-track" bind:value={placementTrackId}>
            <option value="auto">自動配置</option>
            {#each placementTracks as track (track.id)}
              <option value={track.id}>{track.id}</option>
            {/each}
          </select>
          <button
            type="button"
            data-testid="add-asset-to-timeline"
            disabled={!canAddSelectedAsset || !onAddToTimeline}
            onclick={addSelectedAsset}
          >タイムラインに追加</button>
        </div>
      {/if}
    {/if}
    {#if importRows.length > 0}
      <section class="import-results" aria-label="素材取り込み結果" aria-busy={importInProgress}>
        <h3>取り込み結果</h3>
        <ul>
          {#each importRows as row (row.id)}
            <li data-testid="asset-import-result" data-status={row.status}>
              <span>{row.file.name} — {row.status === "succeeded" ? "成功" : row.status === "uploading" ? "取り込み中" : row.status === "pending" ? "待機中" : "失敗"}</span>
              {#if row.asset}<small>{row.asset}</small>{/if}
              {#if row.message}<small>{row.message}</small>{/if}
            </li>
          {/each}
        </ul>
        {#if hasRetryableImports}
          <button type="button" data-testid="retry-failed-imports" onclick={retryFailedImports} disabled={importInProgress}>失敗した素材を再試行</button>
        {/if}
      </section>
    {/if}
  </div>
</section>

<style>
  .asset-browser { min-width: 0; height: 100%; border: 1px solid #2d352c; border-radius: 7px; background: #171b17; }
  .asset-browser.wide-collapsed { width: 48px; }
  .browser-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 14px 14px 12px; border-bottom: 1px solid #2a3029; }
  .wide-collapsed .browser-heading { flex-direction: column; justify-content: flex-start; padding: 8px 4px; border-bottom: 0; }
  .eyebrow { margin: 0 0 5px; color: #9ca69a; font-size: 10px; font-weight: 700; letter-spacing: .13em; }
  h2 { margin: 0; font-size: 16px; font-weight: 650; }
  .heading-actions { display: flex; gap: 6px; }
  .heading-actions button, .browser-tools input, .browser-tools select, .breadcrumbs button, .folder-entry, .asset-entry { border: 1px solid #394237; border-radius: 4px; background: #111510; color: #e1e7dc; font: inherit; }
  .heading-actions button { min-width: 31px; min-height: 31px; padding: 5px 8px; cursor: pointer; }
  .panel-toggle, .rail-toggle { display: grid; place-items: center; border: 1px solid #394237; border-radius: 5px; background: #20231f; color: #d6decf; cursor: pointer; }
  .panel-toggle { width: 32px; height: 32px; padding: 6px; }
  .rail-toggle { width: 34px; height: 34px; padding: 5px 3px; }
  .panel-toggle svg, .rail-toggle svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.5; }
  .panel-toggle:hover, .rail-toggle:hover { border-color: #809768; }
  .panel-toggle:focus-visible, .rail-toggle:focus-visible { outline: 2px solid #b8eb70; outline-offset: 2px; }
  .heading-actions button:disabled { opacity: .5; cursor: default; }
  .browser-content { display: grid; min-height: 180px; max-height: min(62vh, 620px); grid-template-rows: auto auto minmax(0, 1fr) auto auto; }
  .browser-content[hidden] { display: none; }
  .browser-tools { display: grid; gap: 7px; padding: 10px; border-bottom: 1px solid #2a3029; }
  .browser-tools input, .browser-tools select { width: 100%; min-width: 0; padding: 8px; font-size: 11px; }
  .browser-tools input:focus-visible, .browser-tools select:focus-visible, .heading-actions button:focus-visible { outline: 2px solid #b8eb70; outline-offset: 2px; }
  .catalog-warning, .catalog-error, .search-scope { margin: 0; padding: 8px 10px; color: #f4d38a; font-size: 10px; line-height: 1.4; }
  .catalog-error { color: #ffd5c8; }
  .breadcrumbs { display: flex; min-width: 0; align-items: center; gap: 4px; overflow-x: auto; padding: 8px 10px; border-bottom: 1px solid #2a3029; }
  .breadcrumbs button { flex: none; padding: 4px 6px; font-size: 10px; cursor: pointer; }
  .breadcrumbs button[aria-current="location"] { border-color: #71875a; color: #c4e99a; }
  .breadcrumbs span { color: #71806b; font-size: 10px; }
  .asset-list { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
  .folders, .assets { display: grid; gap: 4px; margin: 0; padding: 8px; list-style: none; }
  .folders { border-bottom: 1px solid #2a3029; }
  .folder-entry, .asset-entry { display: flex; width: 100%; min-width: 0; align-items: center; gap: 8px; padding: 7px; text-align: left; cursor: pointer; }
  .folder-entry { background: #1c211a; font-size: 11px; }
  .folder-entry:hover, .asset-entry:hover { border-color: #728860; }
  .asset-entry.selected { border-color: #b8eb70; background: #26301e; }
  .kind-icon { display: grid; width: 28px; height: 28px; flex: none; place-items: center; border-radius: 4px; background: #24301c; color: #c4e99a; font-size: 13px; }
  .kind-audio { background: #193034; color: #a6dce0; }
  .kind-image { background: #30263b; color: #d3b7e9; }
  .asset-copy { display: grid; min-width: 0; gap: 3px; }
  .asset-copy strong, .asset-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .asset-copy strong { font-size: 11px; font-weight: 600; }
  .asset-copy small { color: #9da69a; font-size: 9px; }
  .empty-state { margin: 0; padding: 14px 10px; color: #9da69a; font-size: 10px; }
  .selected-path { overflow-wrap: anywhere; margin: 0; padding: 8px 10px; border-top: 1px solid #2a3029; color: #9da69a; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9px; }
  .placement-controls { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 7px; padding: 9px 10px; border-top: 1px solid #2a3029; color: #a9b2a5; font-size: 10px; }
  .placement-controls select, .placement-controls button { min-width: 0; border: 1px solid #394237; border-radius: 4px; padding: 7px; background: #111510; color: #e1e7dc; font: inherit; }
  .placement-controls button { grid-column: 1 / -1; border-color: #60764d; background: #26301e; color: #dff4c6; cursor: pointer; }
  .placement-controls button:disabled { opacity: .5; cursor: default; }
  .import-results { max-height: 160px; overflow-y: auto; padding: 8px 10px; border-top: 1px solid #2a3029; }
  .import-results h3 { margin: 0 0 6px; font-size: 11px; }
  .import-results ul { display: grid; gap: 5px; margin: 0 0 8px; padding: 0; list-style: none; }
  .import-results li { display: grid; gap: 3px; font-size: 10px; }
  .import-results small { overflow-wrap: anywhere; color: #9da69a; font-size: 9px; }
  .import-results button { border: 1px solid #48533f; border-radius: 4px; padding: 5px 8px; background: #20271e; color: #dce5d4; font: inherit; cursor: pointer; }
  .import-results button:focus-visible { outline: 2px solid #b8eb70; outline-offset: 2px; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; clip-path: inset(50%); }
  @media (max-width: 1279px) { .browser-content { max-height: min(40vh, 420px); } }
</style>

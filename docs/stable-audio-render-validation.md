# Stable Audio 音声統合とレンダー検証

2026-12-13に `MacBookPro18,4`（Apple Silicon、macOS 27.0.1）で、既に導入済みのMLXランタイムを使って検証しました。モデル重みのダウンロードや新しいライセンス条件への同意は行っていません。生成物と一時プロジェクトは検証後に削除しました。

## 実機検証

`mise run music status` で固定ランタイムと依存関係が導入済みであること、Small Music/SFX用の重み5ファイルがモデルrevision `30cb2644da54bfa63275d1bc7f1fa67fc718680f` と一致することを確認しました。

`sm-music` で5秒のBGM WAV（seed `42`、SHA-256 `b9821c6d226274bf8a824e60c48dea9ab5285b4c7245ac3d4e7567319a4b7834`）を、`sm-sfx` で2秒のSFX WAV（seed `42`、SHA-256 `b37501369216b5b33b8bdabc6b60544a6b173dfd008d9747cc52f4f019424a81`）を生成しました。両コマンドは成功し、由来情報のsidecarも作成しました。検証前とレンダー前の両方でMLX Pythonプロセスが終了していることを確認しました。

隔離した30 FPS、150フレームの編集計画では、生成BGMを音量 `0.15`、尺150フレーム、macOSのローカル音声読み上げを音量 `0.8`、尺111フレーム、生成SFXを音量 `0.5`、開始フレーム60、尺30フレームで指定しました。`validate`、`build`、HyperFrames `check` は成功しました。HyperFramesは `ok: true` で音声findingはありません。映像素材を静止画像にしたため、レイアウトに `sweep_static` の警告が1件出ました。

横・縦の両レンダーが期待尺の5秒で完了しました。横は1920×1080のH.264とAAC音声、縦は1080×1920のH.264とAAC音声でした。`ffprobe` で映像・音声ストリームと解像度を確認し、各画角の2.5秒地点からフレームを抽出しました。実機出力のスクリーンショットは目視確認前に削除しました。短い再生成レンダーの目視確認は次節に記録します。

## 既存編集計画の仕様

スキーマ変更は不要でした。schema version 1の `audio.music` は生成WAVを受け付け、`durationFrames` を省略すると作品全体の尺が使われます。尺を明確にする場合は `durationFrames` を指定できます。`audio.sfx` の位置と尺は整数の `startFrame` / `durationFrames` で指定します。このスキーマにはBGMのループやフェードを指定する項目がないため、実機では作品と同じ尺のBGMを使い、ループやフェードがあるとは扱っていません。フェードの既存動作はV2音声レンダーテストで確認しています。

モデルを必要としないレンダースモークでは、自作の短いWAVをBGM・ナレーション・SFXとして `edit-plan.json` から参照し、HyperFrames checkと横・縦のMP4出力まで確認します。デコード後の信号は、指定された尺と音量、BGMより大きいナレーション帯域、SFX区間で増加するSFX帯域を確認します。この合成信号によるレベル検査は、生成音源の試聴や主観的なミキシング確認の代わりにはなりません。

## フォローアップレビュー

2026-12-13に、既存の固定重みだけで3秒の `sm-music` と1秒の `sm-sfx` を一時worktree `/private/tmp/stable-audio-issue-9-review-jukwu008/repo` から再生成し、`/private/tmp/stable-audio-issue-9-review-jukwu008/data/projects/issue9-listening-review/edit-plan.json` を使って両画角を再レンダーしました。生成WAVとsidecarはworktreeの `assets/music/issue9-listen-music.wav` / `.json` と `assets/audio/issue9-listen-sfx.wav` / `.json` に置きました。出力は `/private/tmp/stable-audio-issue-9-review-jukwu008/data/output/issue9-listening-review-landscape.mp4` と `/private/tmp/stable-audio-issue-9-review-jukwu008/data/output/issue9-listening-review-portrait.mp4`、代表フレームは `/private/tmp/stable-audio-issue-9-review-jukwu008/landscape-frame.png` と `/private/tmp/stable-audio-issue-9-review-jukwu008/portrait-frame.png` でした。検証後にこの一時worktreeとファイルを削除しました。

両出力は3秒、30 FPS、90映像フレームで、横が1920×1080、縦が1080×1920、どちらもH.264映像とAAC音声でした。`validate`、`build`、HyperFrames check、`ffprobe` は成功し、音声チェックのfindingはありませんでした。HyperFramesには静止画だけのテスト映像による `sweep_static` 警告が1件ありました。

フレームの目視では横画角の円と下部テキストは全て画面内に収まりました。縦画角では同じ横長SVGに既定の `cover` が適用され、下部テキストの左右が切れていました。これは隔離用テストカードで起きたため、実素材を縦動画に置く場合は `portrait` の `fit`/`framing` も確認してください。

試聴はできませんでした。QuickTime Playerは一時MP4を開けましたが、この実行環境のcomputer audio captureは `Computer audio recording requires a model that supports audio input` を返しました。動画確認ツールでも音声は `present` と判定された一方、音声入力非対応として音声内容は渡されませんでした。そのため生成BGM、SFX、読み上げを含むミックスの聴感評価は未実施です。

## CIスモーク素材の画角対応

前回の一時カードで見つかった縦画角のテキスト切れを受け、`scripts/prepare-render-smoke-fixture.mjs` の絵素材を640×640のテストカードにし、主題とSVG内タイトルを横・縦の共通セーフエリア内に置きました。既存のHTML字幕もフレーム内に残ることを目視で確認しました。`scripts/run-render-smoke.mjs` の空フレーム判定は、中央の小さな主題でも検出できるようYMIN/YMAXを比較します。

最終の `pnpm run test:render:smoke` は `/private/tmp/stable-audio-issue-9-smoke-review-mcuf1yak` にデータと出力を隔離して成功しました。レンダーは同ディレクトリの `user-data/output/ci-render-smoke-landscape.mp4` と `user-data/output/ci-render-smoke-portrait.mp4`、フレームは `snapshots/ci-render-smoke-landscape-frame-30.png` と `snapshots/ci-render-smoke-portrait-frame-30.png` に作られました。横・縦とも2秒、30 FPS、60フレーム、H.264映像とAAC音声で、HyperFrames checkは `ok: true`、音声findingなしでした。2秒のスモーク字幕に `line_unread` 警告が1件あります。目視では両画角ともSVGの円と「CI audio render」タイトル、HTML字幕「CI smoke frame」が切れずに表示されました。出力と一時データは確認後に削除しました。

この実行環境では再生音をモデル入力へ渡せないため、生成BGM・SFX・ナレーションの聴感確認は引き続き未実施です。

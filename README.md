# Tempenchi Reel AI

素材を配置してAIに指示を出すだけで、動画を自動編集・書き出しするためのローカル開発環境です。

1. CodexなどのAIが編集計画を作る
2. HyperFramesのHTML/GSAPランタイムがアニメーションを構成
3. FFmpegが映像をエンコード

より詳細に編集をするためのエディターも用意しています。

## セットアップ（for Users）

Node.js、pnpm、FFmpeg、ffprobeを用意します。
バージョン管理に mise を使う場合は、クローンしたソースディレクトリで以下を実行してください。

```sh
mise install
pnpm install --frozen-lockfile
pnpm run build:editor
```

通常のビルド、編集、レンダーにはシークレット管理サービスへのログインは不要です。

編集計画と素材はユーザーデータディレクトリへ保存されます。ソースディレクトリにはアプリ本体とプリセットがあり、ビルド・編集・レンダーの作業ディレクトリとして使われます。

## データの保存場所

既定のユーザーデータとキャッシュの場所はOSごとに分かれます。

| OS      | ユーザーデータ                                                       | 再生成可能なキャッシュ                                          |
| ------- | -------------------------------------------------------------------- | --------------------------------------------------------------- |
| macOS   | `~/Library/Application Support/Video Studio`                         | `~/Library/Caches/Video Studio`                                 |
| Windows | `%LOCALAPPDATA%\Video Studio\Data`                                   | `%LOCALAPPDATA%\Video Studio\Cache`                             |
| Linux   | `$XDG_DATA_HOME/video-studio`（既定: `~/.local/share/video-studio`） | `$XDG_CACHE_HOME/video-studio`（既定: `~/.cache/video-studio`） |

保存場所は`VIDEO_STUDIO_DATA_DIR`と`VIDEO_STUDIO_CACHE_DIR`で個別に変更できます。ユーザーデータには`projects/`、`assets/`、`output/`が作られます。編集計画に記録する素材パスはこれまでどおり`assets/...`形式です。

## 編集計画と素材

作品ごとに`<ユーザーデータ>/projects/<作品名>/edit-plan.json`を置きます。素材は`<ユーザーデータ>/assets/`以下に保存し、編集計画からは`assets/`相対パスで参照します。パスのトラバーサル、URL、絶対パス、シンボリックリンクを使ったデータディレクトリ外への参照は許可されません。

まず`projects/<作品名>/`を作成して、依頼内容や尺、画角、字幕、音声、素材の使い方を`brief.md`に整理します。続けて`edit-plan.json`を編集し、映像・画像・音声の参照先を`assets/videos/`、`assets/images/`、`assets/audio/`などの相対パスで指定します。パスは実際に存在する素材を指す必要があります。素材の利用条件とクレジット要件も作品ごとに確認してください。

自然言語の演出指示は`brief.md`と`edit-plan.json`の両方へ反映し、尺や時刻は整数フレームで指定します。素材の尺・解像度・FPSだけでは構図を判断できない場合、代表フレームを確認してから編集計画を決めてください。HTMLは生成物なので、テンプレートや編集計画を変更してからビルドします。16:9と9:16は同じ編集計画から別々に生成でき、主題の位置が異なる場合は画角ごとの`framing`を指定します。

動画に画像を重ねる、ピクチャーインピクチャー、分割画面などは`scene.layers`で表現します。レイヤーは配列順に背面から前面へ重なり、画面上の`layout`は`x`、`y`、`width`、`height`を0〜1の割合で指定します。追加した動画レイヤーは既定で消音されるため、その音声が必要な場合は音声トラックに別素材として配置し、主素材とのバランスを確認してください。

```sh
pnpm run validate <作品名>
pnpm run build <作品名>
pnpm run check <作品名>
pnpm run render <作品名>
pnpm run verify <作品名>
```

編集計画は`edit-plan.json`を正本とし、生成HTMLは`output/.work/`に出力されます。完成動画とレンダージョブの状態も`output/`に保存します。レンダーは既定で並列数1です。

編集画面は次のコマンドで起動します。

```sh
pnpm run edit <作品名>
```

作品フォルダーを作成し、`edit-plan.json`を用意してから実行してください。素材の追加は編集画面から行えます。編集計画を保存してからプレビューし、`validate`、`build`、`check`、`render`、`verify`の順に確認します。レンダー後は解像度、FPS、尺、映像・音声ストリームを検査し、代表フレームも目視してください。PNG/JPEG/WebPの縮小プレビュー、動画proxy、タイムラインサムネイル、VOICEVOX Engineの展開データはキャッシュディレクトリに保存され、削除しても必要時に再生成されます。

## Stable AudioによるローカルBGM/SFX生成

Stable Audio MLXは任意機能で、Apple Silicon搭載macOS 15以降で動作します。Python 3.11と10 GiB以上の空き容量が必要です。最初に`mise run music status`で状態を確認し、未導入なら`mise run music install`を実行します。インストール時にはStability AI Community LicenseとGemma Termsを自分で確認し、明示確認の`DOWNLOAD`を入力した場合にだけ、固定版ランタイムとSmall Music/SFXの重み約2.9 GBを取得します。この入力はライセンスへの同意や商用利用資格の確認・登録を代行しません。インストールにはネットワークが必要ですが、インストール済み重みを使う生成処理はローカルで行い、クラウドへ自動フォールバックしません。

```sh
mise run music status
mise run music install
mise run music status
mise run music generate --kind bgm --prompt "Soft ambient piano with warm sustained strings, instrumental, no vocals" --duration 5 --model sm-music --seed 42 --output assets/music/intro.wav
```

生成には`--kind`、`--prompt`、`--duration`、`--model`、`--seed`、`--output`が必要です。モデルは`sm-music`（BGM、最大120秒）、`sm-sfx`（SFX、最大120秒）、`medium`（BGM、最大380秒）から選びます。現在の`install`は`sm-music`と`sm-sfx`のみを取得し、`medium`重みの取得手順はCLIにありません。Mediumを選んでも重みがなければエラーで停止し、代替サービスへ送信しません。`music status`の重み確認もSmall用ファイルだけが対象です。

生成後はWAVを実際に試聴し、同じ場所にできるJSON sidecarのprompt、model revision、seed、`licenses[]`各要素のライセンスURL/版/`confirmation_status`、SHA-256、開示フラグを確認します。各ライセンスの`licenses[].confirmation_status`は`not_recorded`であり、ライセンス適格性の自動判定・保証ではありません。再生環境の例は`afplay assets/music/intro.wav`です。生成CLIの出力先はソースcheckoutの`assets/`ですが、編集計画とレンダーはユーザーデータ領域の`assets/`を使います。採用する音源とsidecarをユーザーデータ領域へ一意な名前でコピーし、WAVとJSONの両方がコピー元と一致することを検証してから、作品の`edit-plan.json`で`audio.music.asset`を実際の`DEST_NAME`に置き換えた`assets/music/<DEST_NAME>.wav`に設定します。事前確認は既存パスを検出し、コピー後の存在・通常ファイル・byte一致確認は`cp -n`のスキップや競合を検出します。どちらかの検証に失敗したら停止し、編集計画を更新しません。SFXの場合は`assets/audio/`へコピーし、既存スキーマの`audio.sfx`へ整数フレームの開始位置と尺を設定してください。BGMは`durationFrames`を省略すると作品尺になり、現行スキーマにループ指定はありません。

```sh
set -eu
DATA_DIR="${VIDEO_STUDIO_DATA_DIR:-$HOME/Library/Application Support/Video Studio}"
mkdir -p "$DATA_DIR/assets/music"
DEST_NAME="intro-$(date +%Y%m%d-%H%M%S)-$$"
DEST_WAV="$DATA_DIR/assets/music/$DEST_NAME.wav"
DEST_JSON="$DATA_DIR/assets/music/$DEST_NAME.json"
if [ -e "$DEST_WAV" ] || [ -L "$DEST_WAV" ] || [ -e "$DEST_JSON" ] || [ -L "$DEST_JSON" ]; then
  printf '音源またはsidecarが既にあります。上書きせず停止します: %s\n' "$DEST_NAME" >&2
  exit 1
fi
cp -n assets/music/intro.wav "$DEST_WAV"
cp -n assets/music/intro.json "$DEST_JSON"
if [ ! -f "$DEST_WAV" ] || [ -L "$DEST_WAV" ] || ! cmp -s assets/music/intro.wav "$DEST_WAV" || [ ! -f "$DEST_JSON" ] || [ -L "$DEST_JSON" ] || ! cmp -s assets/music/intro.json "$DEST_JSON"; then
  printf 'WAVとsidecarのコピーを検証できません。編集計画は更新せず停止します: %s\n' "$DEST_NAME" >&2
  exit 1
fi
```

その後、いつもの順に編集計画を更新・試聴確認し、`pnpm run validate <作品名>`、`pnpm run build <作品名>`、`pnpm run check <作品名>`、`pnpm run render <作品名>`、`pnpm run verify <作品名>`を実行します。レンダー前にStable AudioのMLXプロセスが終了していることを確認し、レンダー出力は`ffprobe`と代表フレームで確認してください。生成、試聴、編集計画、レンダーの判断記録とライセンス証拠の保存方針は[音声素材運用・ライセンス記録](docs/research/audio-asset-strategy.md)を参照してください。

Stable Audio APIとElevenLabs Music APIは将来の候補であり、導入には別Issueでの検討が必要です。現在の運用でこれらへ音源やプロンプトを送信することはありません。

## 任意の音声機能

VOICEVOX、AivisSpeech、Whisper、ElevenLabsは任意の補助機能です。利用できない場合も基本の編集・ビルド・レンダーは動作します。ElevenLabsを使う場合は、プロセス環境に`ELEVENLABS_API_KEY`を設定します。キーはソースコードや編集計画へ記録しないでください。

Infisical CLIとElevenLabs CLIは別途インストールしてください（[Infisical CLIのインストール手順](https://infisical.com/docs/cli/overview)、[ElevenLabs CLIのインストール手順](https://github.com/elevenlabs/cli#installation)）。ElevenLabs CLIをnpmから導入する場合は`npm install -g @elevenlabs/cli`を使えます。Infisicalを使う場合は、自分のアカウントでログインした後、現在のProject・Environment・Secret pathを確認できます。リポジトリには接続先やシークレットを保存しません。

```sh
mise run infisical login
mise run infisical context
```

ElevenLabsタスクは現在のInfisicalプロファイルを使います。`INFISICAL_PROJECT_ID`、`INFISICAL_ENVIRONMENT`、`INFISICAL_SECRET_PATH`を設定した場合は、その値を使います。プロファイルに接続先がない、または設定値の形式が無効な場合は停止します。

```sh
mise run elevenlabs login
mise run elevenlabs credits
mise run elevenlabs convert-test --voice <your-voice-id>
mise run elevenlabs say-test --voice <your-voice-id>
```

voice IDは`--voice`または`ELEVENLABS_VOICE_ID`で指定できます。省略して対話実行すると入力を求めます。変換テストの音声はユーザーデータ領域の`assets/audio/elevenlabs-test-<id>.mp3`へ保存されます。既定の認証はElevenLabs CLI側の認証を使い、`--auth api-key`を指定すると現在のInfisicalコンテキストにある`ELEVENLABS_API_KEY`を使います。

既存キーを登録するには`mise run elevenlabs key-register`、CLIで新しいキーを発行して登録するには`mise run elevenlabs connect`を実行します。いずれも保存先を表示して明示的な確認を求め、キー値はログやコマンド引数へ出しません。これらのタスクは外部サービスの認証・利用量を伴うため、明示的に実行した場合のみキー操作や音声生成を行います。

## 開発チェック

```sh
pnpm run check:editor
pnpm run test:editor:unit
pnpm run test:editor:server
pnpm test
```

テスト用の作品、SVG、無音WAV、短い動画はOSの一時ディレクトリに生成され、ソースツリーには保存されません。

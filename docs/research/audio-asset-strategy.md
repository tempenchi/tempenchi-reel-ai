# 音声素材の選択・生成・ライセンス記録

この文書はBGM/SFXを編集計画とレンダーで使うときの運用を定めます。素材はユーザー提供音源、利用条件を確認した素材ライブラリ、任意のローカルStable Audio MLXから選びます。既存音源を再利用できる場合はその条件と編集目的を確認し、必要な音がない場合にだけ生成を検討します。利用条件が未確認、または実行に失敗した場合は作業を止めて確認し、別の素材提供元やクラウドへ黙って切り替えません。

Stable Audio APIとElevenLabs Music APIは将来の候補です。導入・外部送信を行うには、必要性、規約、認証、コスト、データ送信範囲を扱う別Issueが必要です。ElevenLabsの既存音声合成（TTS）利用案内はREADMEの「任意の音声機能」を参照してください。

## Stable Audio MLXの対応範囲

現在の生成CLIはApple Silicon搭載macOS 15以降で動作し、Python 3.11と10 GiB以上の空き容量が必要です。CLIはmiseタスク `music` から利用します。

```sh
mise run music status
mise run music install
mise run music status
```

`install`は規約と取得量の案内を表示し、`DOWNLOAD`の入力があった場合だけネットワークから固定版のソース、依存関係、Small Music/SFX重み約2.9 GBを取得します。これはライセンスの同意・登録や商用適格性の確認を行いません。インストール済み重みを使う推論はローカルで、ネットワークを使わずに動作します。非対応OS、未導入、規約未確認、重み不足、実行失敗時にStable Audio APIや別クラウドへ自動フォールバックしません。

| モデル     | `--kind` | 用途・上限        | 現行installで取得                     |
| ---------- | -------- | ----------------- | ------------------------------------- |
| `sm-music` | `bgm`    | BGM、最大120秒    | はい                                  |
| `sm-sfx`   | `sfx`    | 効果音、最大120秒 | はい                                  |
| `medium`   | `bgm`    | BGM、最大380秒    | いいえ。現行CLIには重み取得手順がない |

`music status`はSmall用の5ファイルだけを確認します。Mediumを選ぶ前にその重みが存在する必要があり、重みがなければ生成はエラーで停止します。Mediumのインストール方法が追加されるまでは、CLIから取得済みのSmallモデルを使ってください。乱数seedはすべての生成で明示します。

## generate → listen → edit plan → render

生成コマンドの必須引数は `--kind`、`--prompt`、`--duration`、`--model`、`--seed`、`--output` です。BGMの出力先は `assets/music/`、SFXは `assets/audio/` 直下のWAVに限られます。次の例は5秒の短いBGMを生成します。

```sh
mise run music generate --kind bgm --prompt "Soft ambient piano with warm sustained strings, instrumental, no vocals" --duration 5 --model sm-music --seed 42 --output assets/music/intro.wav
afplay assets/music/intro.wav
```

生成CLIはソースcheckout内の `assets/` にWAVと同名のJSON sidecarを作ります。sidecarにはprompt、モデルと固定revision、source revision、seed、生成日時、尺、`licenses`配列（各要素にライセンス名・URL・版・`confirmation_status`）、SHA-256、`ai_disclosure_required`が入ります。WAVを聴いて内容、長さ、ノイズや破綻を確認し、sidecarの値も確認してから採用します。SFXは同様に以下の引数を使い、WAVを `assets/audio/` へ出します。

```sh
mise run music generate --kind sfx --prompt "A short, clean metallic bell chime fading into a quiet room tone" --duration 2 --model sm-sfx --seed 42 --output assets/audio/bell.wav
afplay assets/audio/bell.wav
```

編集計画・レンダーが読む `assets/` はソースcheckoutではなくユーザーデータ領域にあります。OSごとの標準位置や `VIDEO_STUDIO_DATA_DIR` の指定はREADME「データの保存場所」を参照し、採用したWAVとsidecarの両方を一意な名前でそこへコピーします。macOSの既定位置にコピーする例です。WAVとJSON sidecarは同じstemを使います。事前確認で既存パスがあれば停止し、コピー後は2ファイルが通常ファイルとして存在し、それぞれコピー元とbyte単位で一致するか検証します。macOSの `cp -n` は既存宛先をスキップしても成功を返すことがあるため、この事後確認でスキップやコピー時の競合を検出します。どちらかの検証に失敗したら編集計画を更新せず停止し、既存ファイルは削除しません。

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

その後、作品の `projects/<作品名>/edit-plan.json` で生成WAVを既存の音声フィールドから参照します。schema version 1では `audio.music.asset` に `assets/music/$DEST_NAME.wav` と実際の `DEST_NAME` を指定し、`durationFrames`を省略するとBGMは作品全体の尺になります。SFXは `audio.sfx` に `assets/audio/bell.wav`、`startFrame`、`durationFrames`を整数フレームで指定します。以下は5秒、30 FPS、150フレームの1画像シーンに、全編のBGMと60フレーム目から1秒のSFXを置くschema version 1の例です。画像とWAVファイルをユーザーデータ領域の `assets/` に用意し、音楽assetのファイル名をREADMEのコピー手順で得た実際の `DEST_NAME` に置き換えます。

```json
{
  "schemaVersion": 1,
  "id": "audio-example",
  "title": "Audio example",
  "fps": 30,
  "style": "cinematic",
  "scenes": [
    {
      "id": "still",
      "type": "image",
      "asset": "assets/images/project-image.png",
      "durationFrames": 150,
      "framing": {
        "landscape": { "x": 0.5, "y": 0.5 },
        "portrait": { "x": 0.5, "y": 0.5 }
      }
    }
  ],
  "audio": {
    "music": {
      "asset": "assets/music/intro-20261213-120000-4242.wav",
      "durationFrames": 150,
      "volume": 0.15
    },
    "sfx": [
      {
        "asset": "assets/audio/bell.wav",
        "startFrame": 60,
        "durationFrames": 30,
        "volume": 0.5
      }
    ]
  }
}
```

この例の音楽ファイル名は形式を示す見本です。編集計画では実際にコピーしたファイル名を設定し、画像・WAVの参照先に各ファイルが存在することを確認してください。現行schema version 1にBGMループ指定はありません。音源を組み込んだ後は次の順でレンダーを確認します。

```sh
pnpm run validate <作品名>
pnpm run build <作品名>
pnpm run check <作品名>
pnpm run render <作品名>
pnpm run verify <作品名>
```

MLX推論プロセスが終了してからレンダーします。完了後は `ffprobe` で映像/音声ストリーム、解像度、FPS、尺を確認し、代表フレームも目視します。#9の実機検証では横・縦レンダーを確認しましたが、実行環境で生成音源を聴けなかったため、聴感評価は未実施です。レンダーや自動レベル検査は試聴の代わりになりません。

## 規約確認・証拠・クレジット

重み取得の前と作品への採用前に、取得物に付属する規約の現行本文、モデルrevision、全構成要素を確認します。現在の配布物ではStable AudioのStability AI Community Licenseに加えて共有T5GemmaのGoogle Gemma Termsが関係します。登録要件、個人/法人利用、売上基準、禁止用途、配布条件が用途に合うかを利用者が判断します。モデル配布側が公開・非gatedであることは、ライセンス条件を満たしたことを意味しません。

sidecarの各ライセンス要素にある `licenses[].confirmation_status` は `not_recorded` で、利用資格・登録・規約への適合性を自動判定・保証しません。モデル選択、sidecar、生成成功も法的な利用許諾を保証しません。ライセンス上利用できると判断できない場合は、その素材を公開・商用利用せず、担当者へ確認します。

作品ごとに `projects/<作品名>/audio-provenance.md` などの記録を作り、少なくとも以下を記録します。

- 音源の取得元、ファイル名、SHA-256、生成prompt、model/source revision、seed、生成日。
- 適用規約名、規約URLと確認時点の版、確認日、利用者の用途・資格判断、必要な登録の有無と確認結果。
- 出力物に適用される条件、素材・モデルの再配布時に必要なライセンスコピー、Notice、表示、その他のクレジット要件。
- YouTubeへ公開する場合のAI生成音楽開示の判断と実際のアップロード申告。

Stability AI Community LicenseやGemma TermsのNotice/表示条件は、ライセンス対象のモデルや派生物等を第三者へ配布する場合に本文の対象範囲と条件を読んで適用します。生成音源のクレジット要否をsidecarだけで決めず、実際の利用・配布形態と規約本文を確認してください。規約のコピー、必要なNoticeや「Powered by Stability AI」表示などが必要な場合は、その条件どおりに提供します。資格情報や登録時の個人情報は記録へ保存しません。

YouTubeへStable Audio生成音楽を含む動画をアップロードするときは、YouTube Studioの「AI use」/AI利用欄で該当する生成音楽を開示します。YouTubeの[生成AIコンテンツの開示ヘルプ](https://support.google.com/youtube/answer/14328491?hl=en)はAI生成音楽を開示例として挙げています。YouTube側の申告とライセンス上のクレジットは別の要件です。

ライセンス適格性は自動化されず保証されません。生成音源がContent IDに検出されないこと、申し立てを受けないこと、第三者の権利を侵害しないことも保証されません。利用者は公開前に素材の権利と規約を確認し、必要な申告とクレジットを行います。

## Gitと保存場所

Stable Audioのインストール先・MLX runtime・重みcacheはユーザー領域の `~/Library/Application Support/Video Studio/stable-audio-mlx/` に置かれ、リポジトリには追加しません。生成CLIの `assets/` はgitignore対象で、生成WAV、JSON sidecar、実撮影素材、完成動画はGit管理しません。編集計画や素材をユーザーデータ領域に置く設計も変えません。

モデルや音源を再現・共有する必要がある場合は、ファイル本体ではなくrevision、seed、SHA-256、規約記録、生成手順を作品記録へ残し、音源やモデルの共有・再配布はそれぞれの規約で許されると確認できた場合だけ行います。ライセンス証拠と利用判断はチームで必要な範囲に限って保管し、秘密情報や登録の個人情報をGitへ追加しません。

## 主な規約・開示資料

- [Stable Audio MLX実機評価と規約調査](stable-audio-3-mlx-evaluation.md)
- [Stable Audio音声統合とレンダー検証](../stable-audio-render-validation.md)
- [Stability AI Community License](https://huggingface.co/stabilityai/stable-audio-3-optimized/blob/30cb2644da54bfa63275d1bc7f1fa67fc718680f/LICENSE.md)
- [Google Gemma Terms](https://ai.google.dev/gemma/terms)
- [Google Gemma Prohibited Use Policy](https://ai.google.dev/gemma/prohibited_use_policy)
- [YouTube: Disclosing use of GenAI content](https://support.google.com/youtube/answer/14328491?hl=en)

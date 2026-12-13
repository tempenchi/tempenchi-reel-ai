# AI動画制作ルール

## 制作の進め方

- 作品ごとの依頼内容を `projects/<作品名>/brief.md` にまとめ、同じフォルダの `edit-plan.json` を編集計画の正本として扱う。
- 自然言語の演出指示は `brief.md` と `edit-plan.json` に反映する。素材の尺・解像度・FPSだけで内容を決めず、構図や被写体が不明なときは代表フレームをsnapshotして確認する。
- HyperFrames向けHTMLは生成物である。変更は `edit-plan.json` または `src/` のテンプレートへ反映してから `pnpm run build <作品名>` を実行する。
- ユーザーが提供した映像・写真・音声を優先する。追加素材が必要な場合は使用条件を確認し、外部サービスへのアップロードを前提にしない。
- 作品ごとにスタイルプリセット、字幕、ズーム、トランジション、効果音、ナレーションを選択・調整する。
- 16:9と9:16は同じ編集計画から別々に生成する。人物や主題の位置が異なる場合、計画の `framing` で画角ごとに焦点を指定する。
- 「動画に画像を重ねる」「ピクチャーインピクチャー」「分割画面」などの指示は `scene.layers` に変換する。主素材は背面、layers配列は背面から前面の順に重ねる。
- 分割画面では主素材の `scene.layout` と各追加素材の `layout` に、横・縦それぞれの矩形を指定する。指定がなければ横は左右、縦は上下に並べる。ユーザーの意図と異なる可能性があるときは、プレビューで確認する。
- `layout` のx/y/width/heightは画面全体に対する0〜1の割合で記述する。レイヤーの `startFrame` はシーン内の相対フレーム、`durationFrames` は表示尺とする。
- 追加video layerは既定で消音する。その音を使う指示がある場合は音声を別ファイルに抽出して既存の音声トラックへ置き、主素材の音声とのバランスを確認する。
- BGM/SFXはユーザー提供素材、利用条件を確認した素材ライブラリ、任意のローカルStable Audio MLXの順に用途と条件を比較する。Stable Audioを使う前に `mise run music status` で状態を確認し、未導入時の `mise run music install` はOS・空き容量・両モデル規約を確認してから明示実行する。
- Stable Audioは `mise run music generate --kind <bgm|sfx> --prompt <prompt> --duration <秒> --model <sm-music|sm-sfx|medium> --seed <整数> --output <assets/music|assets/audio/...wav>` を使う。生成後にWAVを聴き、sidecarを確認してからユーザーデータ領域の `assets/` へ配置し、編集計画を更新する。MLXプロセスを終了してからレンダーする。
- 音声生成はローカル推論を基本とし、未導入、非対応OS、規約未確認、重み不足、実行失敗時に外部APIやクラウドへ黙って切り替えない。Stable Audio APIとElevenLabs Music APIは将来候補であり、導入判断は別Issueで扱う。ElevenLabsの既存TTS案内はREADMEに従う。

## タイムラインと安全性

- `edit-plan.json` の尺・素材トリム・字幕・効果音の時刻は整数フレームで記述する。秒への変換はビルダーだけで行う。
- 入力された素材パスは `assets/` 配下の相対パスに限る。`..`、絶対パス、URL、実在しないファイルを許可しない。
- レンダーは `pnpm run render <作品名>` を使い、初期設定の並列数1を維持する。
- 出力後に `ffprobe` で解像度、FPS、尺、音声・映像ストリームを確かめ、代表フレームも目視する。
- 生成音声を採用するときは `generate → listen → edit plan → render` の順に進める。sidecarはメタデータであり、ライセンス適格性、Content IDの一致・申し立て回避、非侵害を自動判定・保証しない。

## 素材と権利

- 実撮影素材と完成動画はGit管理しない。秘密情報やAPIキーをソースへ記載しない。
- BGM・効果音・フォント・音声モデル・写真・動画について、取得元・版・確認日・適用規約・利用資格・必要な登録・クレジット/Notice要件を確認する。Stable Audio sidecarの各ライセンスにある `licenses[].confirmation_status: not_recorded` を確認済みと解釈しない。
- 生成WAVとJSON sidecar、Stable Audioモデル重み・ランタイム・Hugging Face cacheはGitへ追加しない。これらは `assets/` のignore対象またはユーザーデータ外のローカルcacheに置く。規約の根拠、利用判断、必要なクレジットは作品ごとの記録として残し、資格情報や登録時の個人情報は記録しない。
- Stable Audioで生成した音楽をYouTubeへ公開するときは、アップロード時のAI利用開示を確認し、該当するAI生成音楽として申告する。開示状況を作品の記録へ残す。
- Whisper、AivisSpeech、外部MCPは任意の補助機能であり、導入されていなくても基本レンダーが動く構成を保つ。

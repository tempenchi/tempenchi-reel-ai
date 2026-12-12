# Stable Audio 3 MLX: 実機評価前の公式情報とゲート

検証日: 2026-12-12
対象: reel-ai [Issue #6](https://github.com/tempenchi/tempenchi-reel-ai/issues/6)（コピー元: [video-studio #161](https://github.com/%53eika139/video-studio/issues/161)）
状態: 公式情報と実機仕様を確認し、公開・非gatedの固定リビジョン重みを取得して性能評価を実施。モデル生成とファイル形式は確認済み。商用利用区分・Stability AI 登録・主観的な試聴評価は未完了のため、商用採用可否は未確定。

## 要約と判断待ち

- Stability AI の公式 `stable-audio-3` リポジトリには Apple Silicon 用の pure-MLX 実装 `optimized/mlx` があり、Small Music、Small SFX、Medium をサポートする。今回確認した Git HEAD は `4007b6f2987bcb760626c2b4ae3e3541753984e9`、Hugging Face の共通 MLX 重みリポジトリ `stabilityai/stable-audio-3-optimized` の確認時リビジョンは `30cb2644da54bfa63275d1bc7f1fa67fc718680f`。[公式 MLX README](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/README.md) [Hugging Face モデルAPI](https://huggingface.co/api/models/stabilityai/stable-audio-3-optimized)
- Hugging Face のモデルAPIでは当該重みリポジトリは公開 (`private: false`)・非gated (`gated: false`) で、配布側のクリック式アクセス申請は不要だった。オーナーは「ライセンス条件を確認したうえで、モデルをダウンロードして実機評価を進めて」と承認したため、匿名アクセスで重みと実機ベンチマークを実施した。HFのライセンス同意ボタン、アカウント作成、登録手続きは行っていない。[Hugging Face モデルAPI](https://huggingface.co/api/models/stabilityai/stable-audio-3-optimized) [Stability AI Community License](https://huggingface.co/stabilityai/stable-audio-3-optimized/blob/30cb2644da54bfa63275d1bc7f1fa67fc718680f/LICENSE.md)
- 3モデル一式の実ファイル合計は **9,154,794,562 bytes = 9.155 GB = 8.526 GiB**。セットアップ開始時の空き容量は **33,842,937,856 bytes = 33.843 GB = 31.519 GiB**、依存導入・重み取得・ベンチマーク完了後の空きは **23,025,364,992 bytes = 23.025 GB = 21.444 GiB**。重みcacheの実割当量は **9,154,850,816 bytes**、隔離venvは約 **336 MB**。容量は十分残った。システム全体の uv cache には元から約14 GBがあり、この調査では共有cacheの削除を行っていない。
- 商用利用区分（個人/法人、Affiliates合算年間売上を含む）と Stability AI Community License 登録は未回答・未実施。年間売上が利用者またはその Affiliates 合算で USD 1,000,000 を超える場合は Community License の商用許諾を使えず、Stability AI Enterprise License が必要。商用資格や登録済みとは主張しない。[Stability AI Community License §III](https://huggingface.co/stabilityai/stable-audio-3-optimized/blob/30cb2644da54bfa63275d1bc7f1fa67fc718680f/LICENSE.md) [Stability AI 登録ページ](https://stability.ai/community-license) [Enterprise License](https://stability.ai/enterprise)
- 実機の性能測定は完了した。生成物は期待尺の 44.1 kHz、stereo、16-bit PCM WAV だった。主観的な試聴による音楽品質/破綻チェックは未実施として残す。モデル選定の最終結論と商用利用可否はまだ未確定。

## 公式実装と正確なモデル識別

Stability AI の公式リポジトリは `optimized/mlx` を Apple Silicon / Metal GPU (MLX) 用ランタイムとして案内し、PyTorch、Transformers、stable-audio-tools をランタイム依存としない実装と説明している。CLI のモデル指定と重みの配布元は次の通り。[公式 optimized runtime 一覧](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/README.md) [公式 MLX README](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/README.md) [公式重みマニフェスト](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/scripts/weights.py)

| 用途                     | MLX CLI の `--dit` | DiT 重みファイル           | Codec                       | 公式ドキュメント上のモデル規模/最大尺  |
| ------------------------ | ------------------ | -------------------------- | --------------------------- | -------------------------------------- |
| 音楽                     | `sm-music`         | `MLX/dit_sm-music_f16.npz` | SAME-S (`same_s_*_f32.npz`) | 50M DiT block、Small モデル 120 秒まで |
| 効果音                   | `sm-sfx`           | `MLX/dit_sm-sfx_f16.npz`   | SAME-S (`same_s_*_f32.npz`) | 50M DiT block、Small モデル 120 秒まで |
| 高品質音楽               | `medium`           | `MLX/dit_medium_f16.npz`   | SAME-L (`same_l_*_f32.npz`) | 1.4B DiT、Medium モデル 380 秒まで     |
| 共有テキストエンコーダー | —                  | `MLX/t5gemma_f16.npz`      | —                           | T5Gemma、全モデル共通                  |

公式モデル README は Small 音楽/SFX を 433M パラメータ、Medium を 1.4B パラメータと記載する一方、MLX README は Small を「50M block」と表記する。単位・数え方が明示されていないため、この2つを同一指標と見なしていない。MLX ランタイムが取得する正確な成果物は `weights.py` の上記ファイル名と Hugging Face リビジョン SHA で識別する。[公式モデル README](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/README.md) [公式 MLX README](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/README.md) [公式重みマニフェスト](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/scripts/weights.py)

## OS、Python、モデル条件

- 公式実装は Apple Silicon のみ、Python 3.10 以上を明記し、インストーラー既定を Python 3.11 とする。README に macOS の最小バージョンは記載されていないため、macOS 27.0.1 での互換性を公式に保証されたものとは扱わない。[公式 MLX README](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/README.md) [公式 installer](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/install.sh)
- 依存リストは `mlx>=0.30`, `numpy>=1.24`, `sentencepiece>=0.2`, `huggingface_hub>=0.20`, `soundfile>=0.12`, `pillow>=10.0`。ここに下限しかない依存について、再現性のある実機評価には別途依存バージョンを固定する必要がある。[公式 MLX requirements](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/requirements.txt)
- Small の最大尺は 120 秒、Medium は 380 秒と公式モデル README にある。MLX CLI は WAV を 44.1 kHz、16-bit PCM stereo で出力し、`--seconds` に指定した長さへトリムする。[公式モデル README](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/README.md) [公式 MLX README](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/README.md)

## 配布ファイルの実サイズと容量見積もり

以下は Hugging Face の `tree` API が返すファイル `size`（byte）を、確認時リビジョン SHA で取得した値。GB は 10^9 byte、GiB は 2^30 byte。共有 T5Gemma、SAME codec を重複計上していない。[Hugging Face 固定リビジョン tree API](https://huggingface.co/api/models/stabilityai/stable-audio-3-optimized/tree/30cb2644da54bfa63275d1bc7f1fa67fc718680f?recursive=true) [公式重みマニフェスト](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/scripts/weights.py)

| 重み                                |              byte |        GB |       GiB |
| ----------------------------------- | ----------------: | --------: | --------: |
| `MLX/t5gemma_f16.npz` (共有)        |       567,443,068 |     0.567 |     0.528 |
| `MLX/dit_sm-music_f16.npz`          |       919,193,814 |     0.919 |     0.856 |
| `MLX/dit_sm-sfx_f16.npz`            |       919,193,814 |     0.919 |     0.856 |
| `MLX/same_s_decoder_f32.npz` (共有) |       218,090,820 |     0.218 |     0.203 |
| `MLX/same_s_encoder_f32.npz` (共有) |       214,946,620 |     0.215 |     0.200 |
| `MLX/dit_medium_f16.npz`            |     2,907,300,946 |     2.907 |     2.708 |
| `MLX/same_l_decoder_f32.npz`        |     1,704,311,976 |     1.704 |     1.587 |
| `MLX/same_l_encoder_f32.npz`        |     1,704,313,504 |     1.704 |     1.587 |
| **3モデル合計（ユニーク重み）**     | **9,154,794,562** | **9.155** | **8.526** |

個別では共有 T5Gemma を含め Small Music = 1,919,674,322 bytes (1.920 GB / 1.787 GiB)、Small SFX も同量、Medium = 6,883,369,494 bytes (6.883 GB / 6.411 GiB)。インストーラー内の `BUNDLE_SIZES` は Medium `5.9 GB` / Small `1.3 GB` と表示するが、マニフェストでは T5Gemma を共有ファイルとして別に足す。ここでは実ファイルサイズ合計を判断値にした。[公式重みマニフェスト](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/scripts/weights.py)

実機では 2026-12-12 の `df -k .` が 33,606,904,832 bytes 空きと報告した。8.526 GiB の重みはその範囲内だが、依存環境・キャッシュ・出力を含む全必要容量とは見なせない。現行 README は Hugging Face cache へ保存後、プロジェクトから symlink する挙動を説明している。[公式重みマニフェスト](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/scripts/weights.py)

## アクセス条件、ライセンス、商用利用

1. **配布アクセス:** HF API 上のモデルは `gated: false`。HFアカウントやアクセストークンは技術的なダウンロード前提ではない。公式コードは匿名取得可能とし、アカウント登録・Read token は任意のレート制限緩和策と説明している。[HF モデルAPI](https://huggingface.co/api/models/stabilityai/stable-audio-3-optimized) [公式重みマニフェスト](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/scripts/weights.py)
2. **Stability AI の規約:** Stable Audio 3 の重みは Stability AI Community License の対象。ライセンスは受諾または Stability AI Materials の利用/配布で同意を成立させると規定し、研究・非商用利用には評価・テストを例示する。商用目的で使用または配布する場合、Stability AI に登録する必要がある。利用者と Affiliates の合算年間売上が USD 1,000,000 を超えた場合、Community License の許諾は終了し、別途 Enterprise License を求めなければならない。[ライセンス本文 §I–III](https://huggingface.co/stabilityai/stable-audio-3-optimized/blob/30cb2644da54bfa63275d1bc7f1fa67fc718680f/LICENSE.md) [登録ページ](https://stability.ai/community-license) [Enterprise License](https://stability.ai/enterprise)
3. **帰属と出力:** Stability AI との関係では、適用法が認める範囲でモデル出力は利用者が所有するとライセンスは述べる。ただし出力の適法性・非侵害を保証するものではない。モデルまたは派生物等を第三者に配布する場合は、ライセンス本文のコピー、指定 Notice 文、関連ウェブサイト/UI/文書への “Powered by Stability AI” 表示が必要。[ライセンス本文 §IV(a),(c)](https://huggingface.co/stabilityai/stable-audio-3-optimized/blob/30cb2644da54bfa63275d1bc7f1fa67fc718680f/LICENSE.md)
4. **Google T5Gemma:** MLX README は T5Gemma を共有テキストエンコーダーとして使うと記載し、HF リポジトリには `LICENSE_GEMMA.md` が含まれる。Google Gemma Terms は Gemma の利用・複製・改変・配布・表示等によって適用され、Prohibited Use Policy と法令順守を要求する。第三者へ Gemma を再配布する場合は規約コピー、使用制限の通知、改変表示、指定 Notice が必要。したがって Stability AI の規約だけで全構成要素の規約確認は完了しない。[HF 配布ファイル一覧](https://huggingface.co/api/models/stabilityai/stable-audio-3-optimized) [Google Gemma Terms](https://ai.google.dev/gemma/terms) [Gemma Prohibited Use Policy](https://ai.google.dev/gemma/prohibited_use_policy)

## この実機で確認した仕様と評価環境

`system_profiler SPHardwareDataType`、`sw_vers`、`uname -a`、`df -k .` を実行。個体識別子は記録しない。

| 項目                         | 実測値                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| 機種識別子                   | MacBookPro18,4                                                                                          |
| チップ                       | Apple M1 Max、CPU 10 core (P 8 + E 2)                                                                   |
| メモリ                       | 32 GB                                                                                                   |
| OS                           | macOS 27.0.1 (build 26A434)、arm64                                                                      |
| ボリューム容量               | 約 994.66 GB                                                                                            |
| セットアップ前の空き容量     | 33,842,937,856 bytes (約 33.843 GB / 31.519 GiB)、使用率 97%                                            |
| 評価完了後の空き容量         | 23,025,364,992 bytes (約 23.03 GB / 21.44 GiB)、使用率 98%                                              |
| シェルの `python3 --version` | Python 3.15.2                                                                                           |
| `uv`                         | 0.13.7                                                                                                  |
| Python runtime               | 3.11.16 (arm64)                                                                                         |
| MLX                          | `mlx==0.32.5`, `mlx-metal==0.32.5`                                                                      |
| その他の実行時依存           | `numpy==2.4.6`, `huggingface-hub==2.7.0`, `sentencepiece==0.2.3`, `soundfile==0.14.0`, `pillow==13.0.0` |
| HF weight revision           | `30cb2644da54bfa63275d1bc7f1fa67fc718680f`                                                              |
| Source code revision         | `4007b6f2987bcb760626c2b4ae3e3541753984e9`                                                              |

この機材は Issue #6 の対象条件「Apple Silicon / 32GB」に合い、M1 Max であることを確認した。Issue 文面が比較対象として挙げる M1 Pro/Max のうち、M1 Pro ではなく Max である。公式 installer の既定 Python 3.11 系を使って動作し、MLX GPU (`mx.default_device() == gpu`) と Metal 利用可 (`mx.metal.is_available() == True`) を確認した。installer の最初の起動は `uv venv --python 3.11` が Python 自動取得禁止設定で失敗したため、既存の uv-managed Python 3.11.16 の絶対パスを指定して再実行した。[公式 MLX README](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/README.md) [公式 installer](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/install.sh)

## 実機ベンチマーク結果

公式 MLX CLI を Python 3.11.16、MLX 0.32.5、同一 seed `42`、既定8 steps、同一モデルごとの固定プロンプトで実行した。各 `done ... wall` は上流 CLI が報告した推論処理の壁時計時間、Realtime は音声尺÷wall、Peak RAM は上流 CLI のステージ別測定値。10秒の初回/直後の2回は別プロセス実行であり、OSコールドブート測定ではない。先行した初回sm-music実行はインストール直後で 3.87 秒、2.58× realtime、1.68 GB peak RAM となり、以降の行はMLX/Metal初期化済み環境での測定値。GPU/Metal kernel cache、OS file cache、温度、電力状態の影響を含む一台での実測なので、他機器の性能保証ではない。

| モデル (`--dit`) |    尺 | 行列内の初回プロセス | 直後の再実行 | Realtime (初回/再実行) | Peak RAM |
| ---------------- | ----: | -------------------: | -----------: | ---------------------: | -------: |
| `sm-music`       |  10 s |               1.34 s |       1.17 s |          7.47× / 8.57× |  1.68 GB |
| `sm-music`       |  30 s |               1.75 s |            — |                 17.11× |  1.94 GB |
| `sm-music`       | 120 s |               4.34 s |            — |                 27.63× |  2.38 GB |
| `sm-sfx`         |  10 s |               1.27 s |       1.17 s |          7.84× / 8.53× |  1.68 GB |
| `sm-sfx`         |  30 s |               1.75 s |            — |                 17.10× |  1.94 GB |
| `sm-sfx`         | 120 s |               4.36 s |            — |                 27.54× |  2.38 GB |
| `medium`         |  10 s |               4.41 s |       3.32 s |          2.27× / 3.01× |  3.89 GB |
| `medium`         |  30 s |               5.40 s |            — |                  5.56× |  3.89 GB |
| `medium`         | 120 s |              14.23 s |            — |                  8.43× |  5.04 GB |
| `medium`         | 380 s |              52.00 s |            — |                  7.31× |  4.88 GB |

`sm-music` の初回実行前には同環境でMLXを初期化するスモーク生成を行ったため、上表の「行列内の初回」は冷起動ではなく「モデル尺マトリクスでの最初の実行」を指す。インストール直後・モデル用Metal cache構築前の Small Music 10秒は 3.87秒、2.58×、1.68 GBだった。直後の再実行列は同一コマンド・別プロセスでの繰り返しで、モデルを常駐させたwarm推論ではない。SFX 10秒のCLI signal-level valuesは peak 0.220 / RMS 0.010、Mediumは peak 0.935 / RMS 0.111、Musicは peak 0.415 / RMS 0.066。これはレベルの記録であり、音質評価ではない。

全10/30/120秒の組み合わせと Medium 380秒で正常終了し、`ffprobe` ではすべて `pcm_s16le`, 44100 Hz, 2 channels, 16 bit、要求尺ぴったりのWAVを確認した。Small各モデルは120秒、Mediumは380秒まで正常に生成できた。公式 benchmark.py 自体は実行していない。同スクリプトは Small SFX と10秒を対象に含まず、Smallの公式上限を超える380秒セルも設定しているため、Issueに必要な三モデル×10/30/120秒とMedium 380秒を公式CLIから直接測定した。[公式 MLX CLI](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/scripts/sa3_mlx.py) [公式 benchmark script](https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/scripts/benchmark.py)

音声ファイルは10秒サンプル3本のみ `/tmp/sa3-issue6/results/` に残し、長尺出力は `ffprobe` 検査後に削除した。いずれもGit管理外。主観的な試聴は行っていないため、音質・楽曲品質・SFXとしての妥当性は評価未完了。

## 再現コマンド

以下のシステム・メタデータ調査コマンドは重みを取得しない。検証日・実機値の再確認に使える。

```sh
date -u '+%Y-%m-%d %H:%M:%S UTC'
uname -a
sw_vers
system_profiler SPHardwareDataType
df -k .
python3 --version
uv --version
git ls-remote https://github.com/Stability-AI/stable-audio-3.git HEAD
curl -fsSL 'https://huggingface.co/api/models/stabilityai/stable-audio-3-optimized'
curl -fsSL 'https://huggingface.co/api/models/stabilityai/stable-audio-3-optimized/tree/30cb2644da54bfa63275d1bc7f1fa67fc718680f?recursive=true'
```

以下は再実行可能なセットアップと評価コマンド。実際の重みはHF APIで確認した revision SHA に固定し、HF cache と checkout を `/tmp` の隔離ディレクトリに作った。上流 installer は依存だけ導入し、ライセンス画面やアカウント作成は要求しなかった。

```sh
# 公式リポジトリの確認済みコミットを取得し、MLX runtime へ移動
git clone --filter=blob:none --no-checkout https://github.com/Stability-AI/stable-audio-3.git /tmp/sa3-issue6/source
git -C /tmp/sa3-issue6/source fetch --depth 1 origin 4007b6f2987bcb760626c2b4ae3e3541753984e9
git -C /tmp/sa3-issue6/source checkout --detach 4007b6f2987bcb760626c2b4ae3e3541753984e9
cd /tmp/sa3-issue6/source
cd optimized/mlx

# このホストではuvのPython自動取得が無効だったため、既存のPython 3.11.16を指定
./install.sh --python "$(uv python find 3.11)"

# 8個の推論用ファイルだけを固定revisionでHF cacheへ取得し、上流のbundle pathから参照
HF_HUB_CACHE=/tmp/sa3-issue6/hf-cache .venv/bin/python - <<'PY'
from pathlib import Path
from huggingface_hub import hf_hub_download
repo, revision = 'stabilityai/stable-audio-3-optimized', '30cb2644da54bfa63275d1bc7f1fa67fc718680f'
files = ['MLX/t5gemma_f16.npz', 'MLX/dit_sm-music_f16.npz', 'MLX/dit_sm-sfx_f16.npz',
         'MLX/same_s_decoder_f32.npz', 'MLX/same_s_encoder_f32.npz', 'MLX/dit_medium_f16.npz',
         'MLX/same_l_decoder_f32.npz', 'MLX/same_l_encoder_f32.npz']
root = Path('models/mlx')
for name in files:
    cached = Path(hf_hub_download(repo_id=repo, filename=name, revision=revision, cache_dir='/tmp/sa3-issue6/hf-cache'))
    target = root / Path(name).name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.symlink_to(cached.resolve())
    print(name, target.stat().st_size)
PY

# ネットワークを切り、公式CLIから全モデル×尺を評価
export HF_HUB_OFFLINE=1
export HF_HUB_CACHE=/tmp/sa3-issue6/hf-cache
for model in sm-music sm-sfx medium; do
  case "$model" in
    sm-music) decoder=same-s; prompt='Minimal ambient piano and soft synthesizer pad, gentle development, instrumental, no vocals.' ;;
    sm-sfx) decoder=same-s; prompt='A short, clean metallic bell chime fading into a quiet room tone.' ;;
    medium) decoder=same-l; prompt='Cinematic piano and soft string ensemble, slow crescendo, instrumental, no vocals.' ;;
  esac
  for seconds in 10 30 120; do
    .venv/bin/python scripts/sa3_mlx.py --prompt "$prompt" --dit "$model" --decoder "$decoder" \
      --seconds "$seconds" --steps 8 --seed 42 --out "/tmp/${model}-${seconds}.wav"
    ffprobe -v error -show_entries format=duration -show_entries stream=codec_name,sample_rate,channels,bits_per_sample \
      -of json "/tmp/${model}-${seconds}.wav"
    rm "/tmp/${model}-${seconds}.wav"
    if [ "$seconds" = 10 ]; then
      .venv/bin/python scripts/sa3_mlx.py --prompt "$prompt" --dit "$model" --decoder "$decoder" \
        --seconds 10 --steps 8 --seed 42 --out "/tmp/${model}-10-repeat.wav"
      ffprobe -v error -show_entries format=duration -show_entries stream=codec_name,sample_rate,channels,bits_per_sample \
        -of json "/tmp/${model}-10-repeat.wav"
      rm "/tmp/${model}-10-repeat.wav"
    fi
  done
done
.venv/bin/python scripts/sa3_mlx.py --prompt 'Cinematic piano and soft string ensemble, slow crescendo, instrumental, no vocals.' \
  --dit medium --decoder same-l --seconds 380 --steps 8 --seed 42 --out /tmp/medium-380.wav
ffprobe -v error -show_entries format=duration -show_entries stream=codec_name,sample_rate,channels,bits_per_sample -of json /tmp/medium-380.wav
rm /tmp/medium-380.wav
```

注: 実際には `.venv/bin/python scripts/sa3_mlx.py` を新しいプロセスで各設定に対して実行した。最初と直後の10秒実行を比較したが、これはプロセスごとにモデルを再ロードする比較で、モデル常駐warm benchmarkではない。Small Musicの最初の値には別途インストール直後の初回実行も報告した。生成WAVは重みやレポートと一緒にGit管理しない。

## 参照資料

- Issue #6: <https://github.com/tempenchi/tempenchi-reel-ai/issues/6>
- Stability AI official repo, reviewed Git HEAD `4007b6f2987bcb760626c2b4ae3e3541753984e9`: <https://github.com/Stability-AI/stable-audio-3/tree/4007b6f2987bcb760626c2b4ae3e3541753984e9>
- Official optimized MLX README: <https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/README.md>
- Official MLX weights manifest: <https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/scripts/weights.py>
- Official MLX dependency requirements: <https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/requirements.txt>
- Official MLX install script: <https://github.com/Stability-AI/stable-audio-3/blob/4007b6f2987bcb760626c2b4ae3e3541753984e9/optimized/mlx/install.sh>
- HF optimized weight repository, reviewed revision `30cb2644da54bfa63275d1bc7f1fa67fc718680f`: <https://huggingface.co/stabilityai/stable-audio-3-optimized/tree/30cb2644da54bfa63275d1bc7f1fa67fc718680f>
- HF metadata API: <https://huggingface.co/api/models/stabilityai/stable-audio-3-optimized>
- HF fixed-revision file metadata: <https://huggingface.co/api/models/stabilityai/stable-audio-3-optimized/tree/30cb2644da54bfa63275d1bc7f1fa67fc718680f?recursive=true>
- Stability AI Community License file: <https://huggingface.co/stabilityai/stable-audio-3-optimized/blob/30cb2644da54bfa63275d1bc7f1fa67fc718680f/LICENSE.md>
- Stability AI Community License registration: <https://stability.ai/community-license>
- Stability AI Enterprise licensing: <https://stability.ai/enterprise>
- Google Gemma Terms: <https://ai.google.dev/gemma/terms>
- Google Gemma Prohibited Use Policy: <https://ai.google.dev/gemma/prohibited_use_policy>

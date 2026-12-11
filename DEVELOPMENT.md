# Tempenchi Reel AI (for Developers)

本リポジトリの開発者向けのドキュメントです。

## セットアップ（for Developers）

ローカルで [mise](https://mise.jdx.dev/) を実行できるようにしておくことを推奨します。

ソースコードのクローン後に以下を実行してください。

```bash
mise install
mise run setup-hooks
pnpm install --frozen-lockfile
pnpm run setup:skills
pnpm exec hyperframes doctor
```

コードに不用意に秘匿性のある情報を入れないために `mise run setup-hooks` を実行して git-secrets と betterleaks のコミットフックを設定します。`mise run setup-hooks` は一度だけ実行すればよいです。

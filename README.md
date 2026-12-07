# Agent Discord Notify

Herdr のエージェント状態が `done` または `blocked` になったとき、Discord の Webhook に通知する Herdr プラグイン。

## 通知する状態

- `done` — 未読の完了（緑）
- `blocked` — 承認待ち・入力待ち（赤）
- `working` → `idle` — 見ているペインの完了（緑）

`working` 単体や `unknown` は通知しない。
Herdrは「見ているペインの完了」を `done` ではなく `idle` にすることがあるため、
前回状態が `working` のときの `idle` も完了として扱う。

## セットアップ

### 1. Discord Webhook を作る

1. Discord（PCのアプリまたはブラウザ）で自分専用サーバーを作る
2. 通知用のテキストチャンネル（例: `#herdr`）を作る
3. サーバー設定 → 連携サービス → Webhooks → 新しいWebhook
4. チャンネルを `#herdr` にして Webhook URL をコピー

### 2. プラグインをインストールして設定する

```sh
herdr plugin install --yes --ref main \
  ogawadeniro/agent-discord-notify

CONFIG_DIR="$(herdr plugin config-dir dotfiles.agent-discord-notify)"
printf 'DISCORD_WEBHOOK_URL=\n' > "$CONFIG_DIR/.env"
chmod 600 "$CONFIG_DIR/.env"
$EDITOR "$CONFIG_DIR/.env"
```

`$CONFIG_DIR/.env` を編集して `DISCORD_WEBHOOK_URL` を設定する。

### 3. テスト

```sh
herdr plugin action invoke dotfiles.agent-discord-notify.test
```

スマホの Discord にテスト通知が届けばOK。チャンネル通知は「すべてのメッセージ」にしておく。

## 手動テスト（Webhookを送らずに確認）

```sh
cd /path/to/herdr_plugin/agent-discord-notify
HERDR_PLUGIN_EVENT_JSON='{"data":{"agent_status":"done","display_agent":"opencode"}}' \
HERDR_PLUGIN_CONTEXT_JSON='{"workspace_id":"w3","tab_label":"opencode","cwd":"/home/rogawa/.dotfiles"}' \
node notify.mjs --dry-run
```

`--dry-run` は送信せず、Discordへ送るJSONだけを表示する。

## トラブルシューティング

- 通知が来ない: `DISCORD_WEBHOOK_URL` が設定されているか確認
- ログ: `herdr plugin log list --plugin dotfiles.agent-discord-notify`
- Webhook URLが漏れた: DiscordでWebhookを削除して作り直す（URLは再発行される）
- レート制限: 完了/承認待ちのみなので通常は問題ない
- 受信状態を確認したい: `.env` に `HERDR_NOTIFY_DEBUG=1` を追加し、`herdr plugin log list --plugin dotfiles.agent-discord-notify` を見る
- 前回状態: `HERDR_PLUGIN_STATE_DIR/state.json` にペインごとの状態を保存

## セキュリティ

- Webhook URL は秘密情報。gitにコミットしない
- `$CONFIG_DIR/.env` は `chmod 600` にする
- 通知内容に機密情報を含めない（agent名・workspace・cwdのみ）

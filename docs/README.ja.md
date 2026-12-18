# dev-digest

[English](../README.md)

dev contextをローカルに集めるツール。

- 対応済み: Forgejo, Matrix
- 対応予定: GitHub, GitLab, Discord, Slack

## セットアップ

```sh
nix develop
pnpm install
cp config.example.json config.json   # 仕様: schema/config.schema.json
cp .env.example .env
```

## 使い方

```sh
pnpm sync [--source <id>]
sqlite3 ~/.local/share/dev-digest/project-name.db "select key, title from items order by updated_at desc limit 20"
```

### crontab

```crontab
0 * * * * cd /path/to/dev-digest && nix develop -c pnpm sync >> /tmp/dev-digest.log 2>&1
```

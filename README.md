# dev-digest

[日本語](docs/README.ja.md)

Collects dev context locally.

- Supported: Forgejo, Matrix
- Planned: GitHub, GitLab, Discord, Slack

## Setup

```sh
nix develop
pnpm install
cp config.example.json config.json   # spec: schema/config.schema.json
cp .env.example .env
```

## Usage

```sh
pnpm sync [--source <id>]
sqlite3 ~/.local/share/dev-digest/project-name.db "select key, title from items order by updated_at desc limit 20"
```

### crontab

```crontab
0 * * * * cd /path/to/dev-digest && nix develop -c pnpm sync >> /tmp/dev-digest.log 2>&1
```

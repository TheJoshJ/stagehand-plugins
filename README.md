# Stagehand Plugins

Official sandboxed plugins repository for **[Stagehand](https://github.com/TheJoshJ/stagehand)**.

## Using in Stagehand

Stagehand automatically includes `TheJoshJ/stagehand-plugins` as its built-in plugin storefront. Open **Plugins → Browse** to install or update plugins with one click.

Community plugin authors can host their own plugin collections using this same layout (or publish standalone single-plugin repositories) and share `owner/repo` for anyone to add under **Plugins → Sources**.

## Official Plugins

- **Chat Commands** (`plugins/chat-commands`) — Searchable table of every `!command` across Stagehand (custom responses + commands registered by other plugins) with an instant quick-add bar, template variables, role gating, cooldowns, and usage counters.
- **OBS Studio** (`plugins/obs-controls`) — Control OBS Studio 28+ via WebSocket v5: switch scenes, toggle stream/recording/replay buffer, mute audio sources, and automate OBS with Twitch Channel Points.
- **Govee Lights** (`plugins/govee-lights`) — Link Twitch Channel Point rewards to Govee light colors, brightness, power, and timed auto-revert actions.
- **RuneScape 3 Tracker** (`plugins/rs3-tracker`) — Hardcore Ironman lives tracker (3 hearts), all 49 RS3 Boss Collection Logs with bundled item sprites, and real-time local OBS Browser Sources (dynamic active boss or static pinned boss).

## Building Your Own Plugin

- **TypeScript SDK types:** [`sdk/stagehand-plugin.d.ts`](sdk/stagehand-plugin.d.ts)
- **Starter Template:** [`templates/starter-plugin/`](templates/starter-plugin/)

### Publishing a Plugin

1. Create a folder under `plugins/<plugin-id>/` containing:
   - `plugin.json` (manifest with `id`, `name`, `version`, `description`, `permissions`, optional `tags`, `changelog`, `screenshots`)
   - `plugin.js` (optional sandboxed background worker)
   - `panel.html` (optional dockable panel UI)
   - `banner.png` (optional 16:9 640×360 storefront cover graphic)
2. Push to `main` — GitHub Actions automatically zips each plugin, uploads it to the `plugins-latest` GitHub Release, and regenerates `plugins.json` with SHA-256 checksums and storefront metadata.

# Stagehand Plugins

Official sandboxed plugins repository for **Stagehand**.

## Using in Stagehand

Stagehand subscribes to `TheJoshJ/stagehand-plugins` by default. Open **Plugins → Browse** to install or update plugins with one click.

You can also add this (or any compatible public GitHub repo) under **Plugins → Sources**:

```text
TheJoshJ/stagehand-plugins
```

## Included Plugins

- **Govee Lights** (`plugins/govee-lights`): Control Govee smart lights from Twitch Channel Point redemptions or manual color swatches.
- **NTH Tracker** (`plugins/nth-tracker`): Dark-mode overlay controls for Group Lives, Signs of Life, Boss Trackers, Wheel spins, and OBS overlay links.

## Adding a Plugin

1. Create a folder under `plugins/<plugin-id>/` containing `plugin.json`, optional `plugin.js`, and optional `panel.html`.
2. Push to `main` — GitHub Actions automatically zips each plugin, publishes it to the `plugins-latest` release, and regenerates `plugins.json` with SHA-256 checksums.

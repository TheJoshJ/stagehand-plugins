# Stagehand Starter Plugin

Copy this folder to start building your own sandboxed Stagehand plugin!

## Quickstart

1. Copy `templates/starter-plugin/` to your own folder and edit `plugin.json` (`id`, `name`, `author`, `permissions`).
2. Add `/// <reference path="../../sdk/stagehand-plugin.d.ts" />` at the top of `plugin.js` (or copy `sdk/stagehand-plugin.d.ts` into your project) for full IDE IntelliSense on `window.stagehandPlugin`.
3. In Stagehand, open **Plugins → + Add → Load local folder…** and pick your folder to test live.
4. Click the gear icon on your docked plugin pane anytime to inspect settings and live plugin logs.
5. Publish to your own public GitHub repo (or open a PR to `TheJoshJ/stagehand-plugins` under `plugins/<your-id>/`). Add a 16:9 `banner.png` (640×360 recommended) and `tags` in `plugin.json` for a crisp storefront card.

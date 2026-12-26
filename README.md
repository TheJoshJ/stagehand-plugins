# Stagehand Plugins

Official sandboxed plugins repository for **[Stagehand](https://github.com/TheJoshJ/stagehand)**.

## Using in Stagehand

Stagehand automatically includes `TheJoshJ/stagehand-plugins` as its built-in plugin storefront. Open **Plugins → Browse** to install or update plugins with one click.

Community plugin authors can host their own plugin collections using this same layout (or publish standalone single-plugin repositories) and share `owner/repo` for anyone to add under **Plugins → Sources**.

## Stagehand UI

New panels can load the host library from `/__ui__/v1/stagehand.css` and use native elements with `sh-btn`, `sh-input` and `sh-switch` inside a `sh` container. The starter panel shows a minimal example.

Existing official panels load `/__ui__/v1/plugins.css` after their local styles with `class="sh-plugin"` on the body. This maps existing controls to the shared styles while keeping the original layouts and local fallbacks for older hosts. Browser-source overlays are independently themed.

Load `/__ui__/v1/icons.js` followed by `/__ui__/v1/stagehand.js` for the shared controls. Use `window.StagehandUI` for collapsible sections, overflow menus, drag ordering and local panel preferences. Preferences belong to the plugin origin. Keep credentials in the secrets API.

Run `node --test scripts/worker.test.mjs` for simulated plugin interactions and `node scripts/package-plugins.mjs --check` to validate the manifests.

The publisher includes the CSS, scripts, Figtree font and licenses from `sdk/__ui__/v1` in every ZIP for Stagehand 0.3.2. Refresh this snapshot from Core’s `plugin-ui/v1` when updating the fallback.

## Official Plugins

- **Sponsor Slideshow** (`plugins/sponsor-slideshow`) — Upload PNG, JPG, WebP, GIF, WebM, or MP4 sponsor banners locally and cycle them in an OBS Browser Source on a continuous or periodic schedule with live deck controls and `!sponsors`.
- **Stream Alerts & Goals** (`plugins/stream-alerts`) — Real-time local OBS Browser Source alert box and live Sub/Follower/Bits Goal Bar with queue controls, per-event custom media/audio, and built-in Web Audio synth chimes.
- **StreamElements** (`plugins/streamelements`) — Manage StreamElements live tips (pushed directly into Stagehand's Activity Feed), chatbot commands, timers, loyalty points leaderboard, and Bot Say, with optional forwarding to Stream Alerts & Automations.
- **Automations** (`plugins/automations`) — Visual "When → Do" rule engine connecting Twitch events, chat commands, global hotkeys, stream status, and every plugin's cross-plugin bus actions.
- **Chat Commands** (`plugins/chat-commands`) — Searchable list of every `!command` across Stagehand (custom responses + commands registered by other plugins) with an expandable Add command form, template variables, role gating, cooldowns, and usage counters.
- **Chat Timers** (`plugins/chat-timers`) — Scheduled recurring Twitch chat messages gated by interval, minimum chat activity, and live status so you never spam a quiet chat.
- **Polls & Giveaways** (`plugins/polls-giveaways`) — Saved Twitch Poll and Prediction presets with 1-click launch, plus a weighted Chat Giveaway / Raffle manager (`!enter`) and animated OBS winner overlay.
- **Soundboard & TTS** (`plugins/soundboard-tts`) — Tactile soundboard pads (built-in SFX + custom uploaded audio), 4 global hotkey slots, Channel Point audio triggers, and a live TTS queue routed through one OBS Browser Source.
- **Now Playing** (`plugins/now-playing`) — OBS Now Playing overlay (Card, Compact, Minimal themes) and `!song` chat command supporting Last.fm, Spotify Web API, and Manual mode.
- **Chat Overlay** (`plugins/chat-overlay`) — Clean, transparent OBS chat box (Stack, Compact, Ticker) with bot filtering, auto fade-out, and instant deleted-message removal.
- **Notepad** (`plugins/notepad`) — Plain text notes that save as you type, with an eye button to blur them and automatic blurring in the background.
- **OBS Studio** is built into Stagehand 0.4+. The old plugin remains in this repository for reference and is excluded from new packages.
- **Govee Lights** (`plugins/govee-lights`) — Link Channel Point rewards and Twitch events like subs, bits and raids to Govee light colors, brightness, power, and timed auto-revert actions.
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

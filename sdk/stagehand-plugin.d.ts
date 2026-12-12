/**
 * TypeScript definitions for Stagehand Sandboxed Plugins (`window.stagehandPlugin`).
 * Copy this file into your plugin project for full autocomplete and type checking.
 */

export type StagehandPluginUnsubscribe = () => void

export interface StagehandPluginInfo {
  id: string
  name: string
  version: string
  permissions: string[]
}

export interface StagehandHttpRequestInit {
  method?: string
  /** Header values may contain `{{secret:keyName}}` placeholders substituted in the main process. */
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}

export interface StagehandHttpResponse {
  ok: boolean
  status: number
  statusText: string
  headers: Record<string, string>
  bodyText: string
}

export interface StagehandWsEvent {
  socketId: string
  type: 'open' | 'message' | 'close' | 'error'
  data?: string
  code?: number
  reason?: string
  error?: string
}

export interface StagehandTwitchReward {
  id: string
  title: string
  cost: number
  prompt: string
  backgroundColor: string
  isEnabled: boolean
  userInputRequired: boolean
}

export interface StagehandStreamEvent {
  id: string
  type: 'sub' | 'resub' | 'gift_sub' | 'redemption' | 'cheer' | 'follow' | 'raid' | 'tip' | 'custom'
  timestamp: number
  userId: string
  userName: string
  userDisplayName: string
  headline: string
  message?: string
  acknowledged?: boolean
  meta?: {
    tier?: '1000' | '2000' | '3000' | 'Prime'
    months?: number
    streakMonths?: number
    giftCount?: number
    bits?: number
    rewardTitle?: string
    rewardCost?: number
    viewers?: number
    isAnonymous?: boolean
    amount?: number
    currency?: string
    provider?: string
    source?: string
    sourcePluginId?: string
    isTest?: boolean
    silent?: boolean
  }
}

export interface StagehandActivityPushInput {
  /** Optional stable ID for deduplication (automatically namespaced per plugin). */
  id?: string
  /** Event category. Defaults to `'custom'`. */
  type?: 'tip' | 'custom'
  /** Display name of the viewer or donor. */
  user: string
  /** Optional handle/login (defaults to lowercased `user`). */
  userName?: string
  /** Optional external user ID. */
  userId?: string
  /** Summary headline shown in Stagehand's Activity Feed (e.g. `"tipped $10.00"`). */
  headline: string
  /** Optional donor or viewer message. */
  message?: string
  /** Optional Unix timestamp in ms (defaults to `Date.now()`). */
  timestamp?: number
  /** Mark as already acknowledged (ideal for startup backfill). */
  acknowledged?: boolean
  /** Suppress chimes and downstream alert fanout (ideal for startup backfill). */
  silent?: boolean
  /** Optional structured metadata (amount, currency, provider, source label). */
  meta?: {
    amount?: number
    currency?: string
    provider?: string
    source?: string
    isAnonymous?: boolean
    isTest?: boolean
  }
}

export interface StagehandChatMessage {
  id: string
  timestamp: number
  userId: string
  userName: string
  userDisplayName: string
  color: string
  text: string
  isBroadcaster: boolean
  isMod: boolean
  isVip: boolean
  isSubscriber: boolean
  isFirstMessage?: boolean
  deleted?: boolean
}

export interface StagehandStreamInfo {
  isLive: boolean
  title: string
  categoryId: string
  categoryName: string
  categoryBoxArtUrl?: string
  tags: string[]
  viewerCount: number
  startedAt: string | null
  followerCount: number
  subscriberCount: number
}

export interface StagehandChatSettings {
  slowMode: boolean
  slowModeWaitTime: number
  followerMode: boolean
  followerModeDuration: number
  subscriberMode: boolean
  emoteMode: boolean
  uniqueChatMode: boolean
}

export interface StagehandActionResult<T = void> {
  ok: boolean
  data?: T
  error?: string
}

export type StagehandChatCommandRole =
  | 'everyone'
  | 'subscriber'
  | 'vip'
  | 'moderator'
  | 'broadcaster'

export interface StagehandChatCommandDefinition {
  trigger: string
  aliases?: string[]
  description?: string
  usage?: string
  minRole?: StagehandChatCommandRole
  cooldownSec?: number
  userCooldownSec?: number
  broadcasterBypassCooldown?: boolean
  enabled?: boolean
}

export interface StagehandRegisteredChatCommand {
  trigger: string
  aliases: string[]
  description: string
  usage?: string
  minRole: StagehandChatCommandRole
  cooldownSec: number
  userCooldownSec: number
  broadcasterBypassCooldown: boolean
  enabled: boolean
  pluginId: string
  pluginName: string
  usageCount: number
  lastUsedAt: number | null
}

export interface StagehandChatCommandInvocation {
  trigger: string
  matchedAlias: string
  args: string[]
  rawArgs: string
  target?: string
  message: StagehandChatMessage
}

export interface StagehandHotkeyBinding {
  id: string
  label: string
  description?: string
  defaultAccelerator?: string
  accelerator: string | null
  active: boolean
  conflict?: string
}

export interface StagehandPaletteCommandInput {
  id: string
  label: string
  description?: string
  keywords?: string
}

export interface StagehandToastOptions {
  level?: 'info' | 'success' | 'warn' | 'error'
  title: string
  description?: string
}

export interface StagehandBusActionInfo {
  pluginId: string
  pluginName: string
  action: string
  description?: string
}

export interface StagehandBusEvent<T = unknown> {
  fromPluginId: string
  fromPluginName: string
  topic: string
  payload: T
  timestamp: number
}

export interface StagehandTwitchRewardPatch {
  title?: string
  prompt?: string
  cost?: number
  isEnabled?: boolean
  isPaused?: boolean
}

export interface StagehandTwitchPollInput {
  title: string
  choices: string[]
  durationSeconds: number
  channelPointsPerVote?: number
}

export interface StagehandTwitchPredictionInput {
  title: string
  outcomes: string[]
  durationSeconds: number
}

export interface StagehandTwitchClipResult {
  id: string
  editUrl: string
  url: string
}

export type StagehandMediaKind = 'image' | 'audio' | 'video'

export interface StagehandMediaAsset {
  id: string
  name: string
  kind: StagehandMediaKind
  mime: string
  sizeBytes: number
  createdAt: number
  /** URL usable inside this plugin's panel.html / setup.html (`stagehand-plugin://...`). */
  panelUrl: string
  /** URL usable inside this plugin's OBS Browser Source overlay (non-null only when `overlay` permission is granted). */
  overlayUrl: string | null
}

export interface StagehandMediaPickOptions {
  /** Filter native picker by media category (default: `'all'`). */
  accept?: StagehandMediaKind | 'all'
  /** Allow selecting multiple files at once (default: `false`). */
  multiple?: boolean
  /** Optional native file picker dialog title. */
  title?: string
}

export interface StagehandPluginApi {
  getInfo: () => Promise<StagehandPluginInfo>

  http: {
    fetch: (url: string, init?: StagehandHttpRequestInit) => Promise<StagehandHttpResponse>
  }

  ws: {
    connect: (url: string) => Promise<{ socketId: string }>
    send: (socketId: string, data: string) => Promise<void>
    close: (socketId: string) => Promise<void>
    onEvent: (cb: (event: StagehandWsEvent) => void) => StagehandPluginUnsubscribe
  }

  overlay: {
    /** Returns the plugin's localhost OBS Browser Source base URL (requires `overlay` permission). */
    getBaseUrl: () => Promise<string>
    /** Publishes JSON state to `/state.json` and pushes an instant SSE `state` event to connected OBS overlays. */
    setState: (state: unknown) => Promise<{ ok: true; url: string }>
  }

  media: {
    /** Open a native file picker to import local images, audio, or video into this plugin's sandboxed media library. */
    pick: (options?: StagehandMediaPickOptions) => Promise<StagehandMediaAsset[]>
    /** List all media assets currently stored in this plugin's sandboxed media library. */
    list: () => Promise<StagehandMediaAsset[]>
    /** Delete a media asset by ID from this plugin's sandboxed media library. */
    delete: (assetId: string) => Promise<boolean>
  }

  twitch: {
    onEvent: (cb: (event: StagehandStreamEvent) => void) => StagehandPluginUnsubscribe
    onChat: (cb: (msg: StagehandChatMessage) => void) => StagehandPluginUnsubscribe
    onStreamInfoChange: (cb: (info: StagehandStreamInfo) => void) => StagehandPluginUnsubscribe
    onChatDelete: (cb: (messageId: string) => void) => StagehandPluginUnsubscribe
    getRewards: () => Promise<StagehandTwitchReward[]>
    getStreamInfo: () => Promise<StagehandStreamInfo>
    getChatSettings: () => Promise<StagehandChatSettings>
    updateChatSettings: (
      patch: Partial<StagehandChatSettings>
    ) => Promise<StagehandActionResult<StagehandChatSettings>>
    sendChat: (message: string, replyParentMessageId?: string) => Promise<StagehandActionResult>
    sendAnnouncement: (message: string, color?: string) => Promise<StagehandActionResult>
    createMarker: (description?: string) => Promise<StagehandActionResult>
    updateStreamInfo: (patch: {
      title?: string
      categoryId?: string
      tags?: string[]
    }) => Promise<StagehandActionResult<StagehandStreamInfo>>
    banUser: (input: {
      userId: string
      durationSeconds?: number
      reason?: string
    }) => Promise<StagehandActionResult>
    unbanUser: (userId: string) => Promise<StagehandActionResult>
    deleteMessage: (messageId: string) => Promise<StagehandActionResult>
    runCommercial: (length: 30 | 60 | 90 | 120 | 150 | 180) => Promise<StagehandActionResult>
    shoutout: (targetLogin: string) => Promise<StagehandActionResult>
    updateRedemptionStatus: (
      rewardId: string,
      redemptionId: string,
      status: 'FULFILLED' | 'CANCELED'
    ) => Promise<StagehandActionResult>
    updateReward: (
      rewardId: string,
      patch: StagehandTwitchRewardPatch
    ) => Promise<StagehandActionResult>
    createClip: () => Promise<StagehandActionResult<StagehandTwitchClipResult>>
    getVotingResults?: (kind: 'poll' | 'prediction', id: string) => Promise<StagehandActionResult<{
      status: string
      options: { title: string; count: number }[]
    }>>
    createPoll: (
      input: StagehandTwitchPollInput
    ) => Promise<StagehandActionResult<{ id: string; title: string }>>
    createPrediction: (
      input: StagehandTwitchPredictionInput
    ) => Promise<StagehandActionResult<{ id: string; title: string }>>
  }

  commands: {
    /** Register a managed `!command` with role gating, cooldowns, and collision protection (requires `twitch:chat:read`). */
    register: (
      def: StagehandChatCommandDefinition,
      handler: (invocation: StagehandChatCommandInvocation) => void | Promise<void>
    ) => Promise<StagehandPluginUnsubscribe>
    /** Unregister a previously registered command owned by this plugin. */
    unregister: (trigger: string) => Promise<boolean>
    /** List all currently registered managed chat commands across Stagehand. */
    list: () => Promise<StagehandRegisteredChatCommand[]>
    /** Subscribe to updates whenever registered chat commands change (requires `twitch:chat:read`). */
    onChange: (cb: (commands: StagehandRegisteredChatCommand[]) => void) => StagehandPluginUnsubscribe
  }

  hotkeys: {
    /** Returns the current bindings and active/conflict status for hotkeys declared in `plugin.json` (requires `hotkeys`). */
    list: () => Promise<StagehandHotkeyBinding[]>
    /** Subscribe to triggers for a hotkey ID declared in `plugin.json` (requires `hotkeys`). */
    onTrigger: (hotkeyId: string, cb: () => void) => StagehandPluginUnsubscribe
    /** Subscribe to updates whenever this plugin's hotkey bindings change (requires `hotkeys`). */
    onChange: (cb: (bindings: StagehandHotkeyBinding[]) => void) => StagehandPluginUnsubscribe
  }

  /** Stagehand 0.4+. State and events require obs:read. Commands require the corresponding OBS permission. */
  obs: {
    getState(): Promise<{
      status: 'connecting' | 'connected' | 'disconnected' | 'error'
      scene: string
      scenes: string[]
      transition: string
      transitions: string[]
      sources: string[]
      inputs: { name: string; muted: boolean; db: number; inScene: boolean }[]
      replay: boolean
      camera: boolean
      telemetry: { streaming: boolean; recording: boolean; recordingPaused: boolean; fps: number | null; bitrateKbps: number | null } | null
    }>
    onEvent(cb: (event: { topic: 'obs:scene' | 'obs:stream' | 'obs:record' | 'obs:camera' | 'obs:replay'; value: string }) => void): StagehandPluginUnsubscribe
    command(cmd:
      | { action: 'scene' | 'transition' | 'toggleMute'; name: string; revertAfterSec?: number }
      | { action: 'mute' | 'source'; name: string; value: boolean; revertAfterSec?: number }
      | { action: 'volume'; name: string; value: number }
      | { action: 'startStream' | 'stopStream' | 'startRecord' | 'stopRecord' | 'pauseRecord' | 'resumeRecord' |
          'startReplay' | 'stopReplay' | 'saveReplay' | 'startCamera' | 'stopCamera' }
    ): Promise<void>
    /** Add your own overlay to the current scene. Requires overlay and obs:sources. */
    addOverlay(page?: string, width?: number, height?: number): Promise<string>
  }
  bus: {
    /** Expose a callable action to other plugins (requires `plugins:bus`). */
    expose: (
      action: string,
      handler: (
        payload: unknown,
        meta: { fromPluginId: string; fromPluginName: string }
      ) => unknown | Promise<unknown>,
      description?: string
    ) => Promise<StagehandPluginUnsubscribe>
    /** Invoke an action exposed by another plugin (requires `plugins:bus`). */
    invoke: <T = unknown>(
      targetPluginId: string,
      action: string,
      payload?: unknown
    ) => Promise<StagehandActionResult<T>>
    /** List all actions currently exposed by plugins (requires `plugins:bus`). */
    listActions: () => Promise<StagehandBusActionInfo[]>
    /** Broadcast a pub/sub event topic to other plugins (requires `plugins:bus`). */
    emit: (topic: string, payload?: unknown) => Promise<void>
    /** Subscribe to pub/sub events on a topic (requires `plugins:bus`). */
    on: <T = unknown>(
      topic: string,
      cb: (event: StagehandBusEvent<T>) => void
    ) => StagehandPluginUnsubscribe
  }

  activity: {
    /**
     * Push an external event (e.g. a StreamElements tip/donation or custom milestone)
     * into Stagehand's native Activity Feed. Requires `activity:write` permission.
     */
    push: (
      input: StagehandActivityPushInput
    ) => Promise<{ event: StagehandStreamEvent; duplicate: boolean }>
  }

  ui: {
    /** Show a non-intrusive toast notification in Stagehand. */
    toast: (options: StagehandToastOptions) => Promise<void>
    /** Set or clear a short badge label on this plugin's left-rail icon. */
    setBadge: (badge: string | null) => Promise<void>
    /** Register a command in Stagehand's Command Palette (`Ctrl+K`). */
    registerPaletteCommand: (
      cmd: StagehandPaletteCommandInput,
      handler: () => void | Promise<void>
    ) => Promise<StagehandPluginUnsubscribe>
  }

  settings: {
    getAll: () => Promise<Record<string, string | number | boolean>>
    get: (key: string) => Promise<string | number | boolean | undefined>
    onChange: (
      cb: (values: Record<string, string | number | boolean>) => void
    ) => StagehandPluginUnsubscribe
  }

  secrets: {
    has: (key: string) => Promise<boolean>
    get: (key: string) => Promise<string | null>
  }

  storage: {
    getAll: () => Promise<Record<string, unknown>>
    get: <T = unknown>(key: string) => Promise<T | undefined>
    set: (key: string, value: unknown) => Promise<void>
    delete: (key: string) => Promise<void>
  }

  ipc: {
    handle: (
      channel: string,
      handler: (payload: unknown) => unknown | Promise<unknown>
    ) => StagehandPluginUnsubscribe
    invoke: <T = unknown>(
      channel: string,
      payload?: unknown
    ) => Promise<{ ok: boolean; data?: T; error?: string }>
    emit: (channel: string, payload?: unknown) => void
    on: <T = unknown>(channel: string, cb: (payload: T) => void) => StagehandPluginUnsubscribe
  }

  log: {
    info: (...args: unknown[]) => void
    warn: (...args: unknown[]) => void
    error: (...args: unknown[]) => void
  }

  openExternal: (url: string) => Promise<void>
  openSetup: () => Promise<StagehandActionResult>
}

declare global {
  interface Window {
    stagehandPlugin: StagehandPluginApi
  }
}

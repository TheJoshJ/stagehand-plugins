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
  type: 'sub' | 'resub' | 'gift_sub' | 'redemption' | 'cheer' | 'follow' | 'raid'
  timestamp: number
  userId: string
  userName: string
  userDisplayName: string
  headline: string
  message?: string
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

export interface StagehandActionResult<T = void> {
  ok: boolean
  data?: T
  error?: string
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

  twitch: {
    onEvent: (cb: (event: StagehandStreamEvent) => void) => StagehandPluginUnsubscribe
    onChat: (cb: (msg: StagehandChatMessage) => void) => StagehandPluginUnsubscribe
    getRewards: () => Promise<StagehandTwitchReward[]>
    getStreamInfo: () => Promise<StagehandStreamInfo>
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

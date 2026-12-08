(async function () {
  const api = window.stagehandPlugin
  const RULES_STORAGE_KEY = 'obs_rules_v1'

  let socketId = null
  let status = 'disconnected' // 'disconnected' | 'connecting' | 'connected' | 'auth_failed'
  let lastError = null
  let manualDisconnect = false
  let reconnectTimer = null
  let nextReqId = 1
  const pendingRequests = new Map()
  const activeReverts = new Map()

  const state = {
    status: 'disconnected',
    lastError: null,
    wsUrl: 'ws://127.0.0.1:4455',
    currentScene: '',
    scenes: [],
    streaming: false,
    streamTimecode: '',
    recording: false,
    recordingPaused: false,
    recordTimecode: '',
    replayActive: false,
    replaySupported: true,
    inputs: [], // { name, kind, muted }
    rules: [],
    lastTriggered: null
  }

  function broadcastState() {
    state.status = status
    state.lastError = lastError
    api.ipc.emit('obs:state', { ...state })
    syncOutputPoll()
  }

  // OBS only sends output state-change events, not timecodes. While streaming or
  // recording, poll once per second so the live deck shows a ticking timecode.
  let outputPollTimer = null
  let outputPollBusy = false

  function syncOutputPoll() {
    const want = status === 'connected' && (state.streaming || state.recording)
    if (want && !outputPollTimer) {
      outputPollTimer = setInterval(pollOutputs, 1000)
    } else if (!want && outputPollTimer) {
      clearInterval(outputPollTimer)
      outputPollTimer = null
    }
  }

  async function pollOutputs() {
    if (outputPollBusy || status !== 'connected') return
    outputPollBusy = true
    try {
      const [streamRes, recRes] = await Promise.all([
        obsRequest('GetStreamStatus'),
        obsRequest('GetRecordStatus')
      ])
      state.streaming = Boolean(streamRes?.outputActive)
      state.streamTimecode = streamRes?.outputTimecode || ''
      state.recording = Boolean(recRes?.outputActive)
      state.recordingPaused = Boolean(recRes?.outputPaused)
      state.recordTimecode = recRes?.outputTimecode || ''
      broadcastState()
    } catch {
      // Transient; the next tick or a reconnect will catch up
    } finally {
      outputPollBusy = false
    }
  }

  async function sha256Base64(input) {
    const data = new TextEncoder().encode(input)
    const digest = await crypto.subtle.digest('SHA-256', data)
    const bytes = new Uint8Array(digest)
    let bin = ''
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i])
    }
    return btoa(bin)
  }

  async function computeObsAuth(password, salt, challenge) {
    const secret = await sha256Base64(password + salt)
    return sha256Base64(secret + challenge)
  }

  function clearReconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  function scheduleReconnect() {
    clearReconnect()
    if (manualDisconnect || status === 'auth_failed') return
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null
      const settings = await api.settings.getAll()
      if (settings.autoConnect !== false && !manualDisconnect && !socketId) {
        connectObs().catch(() => {})
      }
    }, 5000)
  }

  function failAllPending(reason) {
    for (const [, p] of pendingRequests) {
      clearTimeout(p.timer)
      p.reject(new Error(reason))
    }
    pendingRequests.clear()
  }

  function sendObs(op, d) {
    if (!socketId) throw new Error('Not connected to OBS')
    return api.ws.send(socketId, JSON.stringify({ op, d }))
  }

  function obsRequest(requestType, requestData) {
    return new Promise((resolve, reject) => {
      if (!socketId || status !== 'connected') {
        reject(new Error('OBS is not connected'))
        return
      }
      const requestId = 'sh_' + nextReqId++
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId)
        reject(new Error(`OBS request timed out: ${requestType}`))
      }, 8000)
      pendingRequests.set(requestId, { resolve, reject, timer })
      sendObs(6, {
        requestType,
        requestId,
        ...(requestData ? { requestData } : {})
      }).catch((err) => {
        clearTimeout(timer)
        pendingRequests.delete(requestId)
        reject(err)
      })
    })
  }

  async function refreshObsState() {
    if (status !== 'connected') return
    try {
      const [sceneRes, streamRes, recRes, inputRes] = await Promise.all([
        obsRequest('GetSceneList'),
        obsRequest('GetStreamStatus'),
        obsRequest('GetRecordStatus'),
        obsRequest('GetInputList')
      ])

      state.currentScene = sceneRes?.currentProgramSceneName || ''
      const rawScenes = Array.isArray(sceneRes?.scenes) ? sceneRes.scenes : []
      // OBS returns scenes bottom-to-top; reverse so top scenes appear first
      state.scenes = rawScenes
        .slice()
        .reverse()
        .map((s) => s.sceneName)
        .filter(Boolean)

      state.streaming = Boolean(streamRes?.outputActive)
      state.streamTimecode = streamRes?.outputTimecode || ''
      state.recording = Boolean(recRes?.outputActive)
      state.recordingPaused = Boolean(recRes?.outputPaused)
      state.recordTimecode = recRes?.outputTimecode || ''

      try {
        const repRes = await obsRequest('GetReplayBufferStatus')
        state.replaySupported = true
        state.replayActive = Boolean(repRes?.outputActive)
      } catch {
        state.replaySupported = false
        state.replayActive = false
      }

      const rawInputs = Array.isArray(inputRes?.inputs) ? inputRes.inputs : []
      const audioInputs = []
      for (const inp of rawInputs) {
        if (!inp?.inputName) continue
        try {
          const muteRes = await obsRequest('GetInputMute', { inputName: inp.inputName })
          if (typeof muteRes?.inputMuted === 'boolean') {
            audioInputs.push({
              name: inp.inputName,
              kind: inp.inputKind || '',
              muted: muteRes.inputMuted
            })
          }
        } catch {
          // Non-audio input (e.g. image/browser/game capture without audio), skip
        }
      }
      state.inputs = audioInputs
      broadcastState()
    } catch (err) {
      api.log.warn('Failed to refresh OBS state:', err instanceof Error ? err.message : String(err))
    }
  }

  async function handleObsMessage(raw) {
    let msg
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    const { op, d } = msg
    if (op === 0) {
      // Hello -> Identify
      try {
        const identify = {
          rpcVersion: 1,
          eventSubscriptions: 1 | 4 | 8 | 64 // General | Scenes | Inputs | Outputs
        }
        if (d?.authentication?.challenge && d?.authentication?.salt) {
          const password = (await api.secrets.get('password')) || ''
          if (!password) {
            lastError = 'OBS requires a WebSocket password. Set it in Plugin Settings.'
            status = 'auth_failed'
            broadcastState()
            if (socketId) {
              const sid = socketId
              socketId = null
              api.ws.close(sid).catch(() => {})
            }
            return
          }
          identify.authentication = await computeObsAuth(
            password,
            d.authentication.salt,
            d.authentication.challenge
          )
        }
        await sendObs(1, identify)
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
        status = 'auth_failed'
        broadcastState()
      }
      return
    }

    if (op === 2) {
      // Identified!
      status = 'connected'
      lastError = null
      api.log.info('Connected to OBS Studio WebSocket v5')
      broadcastState()
      await refreshObsState()
      return
    }

    if (op === 7) {
      // RequestResponse
      const pending = pendingRequests.get(d?.requestId)
      if (!pending) return
      pendingRequests.delete(d.requestId)
      clearTimeout(pending.timer)
      if (d?.requestStatus?.result) {
        pending.resolve(d.responseData || {})
      } else {
        const comment = d?.requestStatus?.comment || `OBS error code ${d?.requestStatus?.code}`
        pending.reject(new Error(comment))
      }
      return
    }

    if (op === 5) {
      // Event
      const type = d?.eventType
      const ed = d?.eventData || {}
      if (type === 'CurrentProgramSceneChanged' && ed.sceneName) {
        state.currentScene = ed.sceneName
        broadcastState()
      } else if (type === 'SceneListChanged' && Array.isArray(ed.scenes)) {
        state.scenes = ed.scenes
          .slice()
          .reverse()
          .map((s) => s.sceneName)
          .filter(Boolean)
        broadcastState()
      } else if (type === 'StreamStateChanged') {
        state.streaming = Boolean(ed.outputActive)
        broadcastState()
      } else if (type === 'RecordStateChanged') {
        state.recording = Boolean(ed.outputActive)
        if (!state.recording) state.recordingPaused = false
        broadcastState()
      } else if (type === 'RecordPausedStateChanged') {
        state.recordingPaused = Boolean(ed.outputPaused)
        broadcastState()
      } else if (type === 'ReplayBufferStateChanged') {
        state.replayActive = Boolean(ed.outputActive)
        broadcastState()
      } else if (type === 'InputMuteStateChanged' && ed.inputName) {
        const idx = state.inputs.findIndex((i) => i.name === ed.inputName)
        if (idx >= 0) {
          state.inputs[idx] = { ...state.inputs[idx], muted: Boolean(ed.inputMuted) }
          broadcastState()
        }
      } else if (
        type === 'InputCreated' ||
        type === 'InputRemoved' ||
        type === 'InputNameChanged'
      ) {
        refreshObsState()
      }
    }
  }

  api.ws.onEvent((ev) => {
    if (!socketId || ev.socketId !== socketId) return
    if (ev.type === 'message' && typeof ev.data === 'string') {
      handleObsMessage(ev.data)
    } else if (ev.type === 'error') {
      if (status !== 'auth_failed') {
        lastError = 'Could not reach OBS WebSocket. Make sure OBS is running with WebSocket Server enabled (port 4455).'
      }
      broadcastState()
    } else if (ev.type === 'close') {
      socketId = null
      failAllPending('OBS WebSocket closed')
      if (ev.code === 4009) {
        status = 'auth_failed'
        lastError = 'OBS WebSocket password rejected (4009). Check Plugin Settings.'
      } else if (status !== 'auth_failed') {
        status = 'disconnected'
        if (!manualDisconnect && !lastError) {
          lastError = 'Disconnected from OBS Studio.'
        }
      }
      broadcastState()
      scheduleReconnect()
    }
  })

  async function connectObs() {
    clearReconnect()
    manualDisconnect = false
    if (socketId) {
      const old = socketId
      socketId = null
      await api.ws.close(old).catch(() => {})
    }
    const settings = await api.settings.getAll()
    const wsUrl = String(settings.wsUrl || 'ws://127.0.0.1:4455').trim()
    state.wsUrl = wsUrl
    status = 'connecting'
    lastError = null
    broadcastState()

    try {
      const res = await api.ws.connect(wsUrl)
      socketId = res.socketId
    } catch (err) {
      status = 'disconnected'
      lastError = err instanceof Error ? err.message : String(err)
      broadcastState()
      scheduleReconnect()
      throw err
    }
  }

  async function disconnectObs() {
    clearReconnect()
    manualDisconnect = true
    if (socketId) {
      const old = socketId
      socketId = null
      await api.ws.close(old).catch(() => {})
    }
    status = 'disconnected'
    lastError = null
    broadcastState()
  }

  async function loadRules() {
    const saved = await api.storage.get(RULES_STORAGE_KEY)
    state.rules = Array.isArray(saved) ? saved : []
  }

  async function saveRules(rules) {
    state.rules = Array.isArray(rules) ? rules : []
    await api.storage.set(RULES_STORAGE_KEY, state.rules)
    broadcastState()
    return state.rules
  }

  async function executeRule(rule, sourceLabel) {
    if (status !== 'connected') {
      throw new Error('OBS is not connected')
    }
    const action = rule.action
    const revertSec = Number(rule.revertAfterSec) || 0

    if (action === 'switch_scene' && rule.sceneName) {
      const prevScene = state.currentScene
      await obsRequest('SetCurrentProgramScene', { sceneName: rule.sceneName })
      if (revertSec > 0 && prevScene && prevScene !== rule.sceneName) {
        const key = 'scene:' + rule.id
        if (activeReverts.has(key)) clearTimeout(activeReverts.get(key))
        activeReverts.set(
          key,
          setTimeout(() => {
            activeReverts.delete(key)
            obsRequest('SetCurrentProgramScene', { sceneName: prevScene }).catch(() => {})
          }, revertSec * 1000)
        )
      }
    } else if (action === 'save_replay') {
      await obsRequest('SaveReplayBuffer')
    } else if (action === 'mute_input' && rule.inputName) {
      await obsRequest('SetInputMute', { inputName: rule.inputName, inputMuted: true })
      if (revertSec > 0) {
        const key = 'mute:' + rule.inputName
        if (activeReverts.has(key)) clearTimeout(activeReverts.get(key))
        activeReverts.set(
          key,
          setTimeout(() => {
            activeReverts.delete(key)
            obsRequest('SetInputMute', { inputName: rule.inputName, inputMuted: false }).catch(
              () => {}
            )
          }, revertSec * 1000)
        )
      }
    } else if (action === 'toggle_mute' && rule.inputName) {
      await obsRequest('ToggleInputMute', { inputName: rule.inputName })
    } else {
      throw new Error('Incomplete OBS rule configuration')
    }

    state.lastTriggered = {
      ruleId: rule.id,
      rewardTitle: rule.rewardTitle,
      source: sourceLabel,
      at: Date.now()
    }
    api.log.info(`Executed OBS rule "${rule.rewardTitle}" (${action}) via ${sourceLabel}`)
    broadcastState()
  }

  // Listen to Twitch Channel Point redemptions
  api.twitch.onEvent((event) => {
    if (!event || event.type !== 'redemption') return
    // Stagehand delivers the reward title in event.meta.rewardTitle
    const title = String(event.meta?.rewardTitle || event.rewardTitle || event.title || '')
      .trim()
      .toLowerCase()
    if (!title) return
    const matching = state.rules.filter(
      (r) => r.enabled !== false && String(r.rewardTitle || '').trim().toLowerCase() === title
    )
    for (const rule of matching) {
      executeRule(rule, `Twitch (${event.userDisplayName || event.userName || event.user || 'viewer'})`).catch((err) => {
        api.log.error(`Rule "${rule.rewardTitle}" failed:`, err instanceof Error ? err.message : String(err))
      })
    }
  })

  // React to settings changes
  api.settings.onChange((values) => {
    const newUrl = String(values.wsUrl || 'ws://127.0.0.1:4455').trim()
    if (newUrl !== state.wsUrl && status === 'connected') {
      connectObs().catch(() => {})
    }
  })

  // RPC handlers for panel.html and setup.html
  api.ipc.handle('obs:get-state', () => ({ ...state, status, lastError }))
  api.ipc.handle('obs:connect', async () => {
    await connectObs()
    return { ok: true }
  })
  api.ipc.handle('obs:disconnect', async () => {
    await disconnectObs()
    return { ok: true }
  })
  api.ipc.handle('obs:refresh', async () => {
    await refreshObsState()
    return { ok: true }
  })
  api.ipc.handle('obs:set-scene', async (sceneName) => {
    await obsRequest('SetCurrentProgramScene', { sceneName: String(sceneName) })
    return { ok: true }
  })
  api.ipc.handle('obs:toggle-stream', async () => {
    await obsRequest('ToggleStream')
    return { ok: true }
  })
  api.ipc.handle('obs:toggle-record', async () => {
    await obsRequest('ToggleRecord')
    return { ok: true }
  })
  api.ipc.handle('obs:toggle-record-pause', async () => {
    await obsRequest('ToggleRecordPause')
    return { ok: true }
  })
  api.ipc.handle('obs:toggle-replay', async () => {
    await obsRequest('ToggleReplayBuffer')
    return { ok: true }
  })
  api.ipc.handle('obs:save-replay', async () => {
    await obsRequest('SaveReplayBuffer')
    return { ok: true }
  })
  api.ipc.handle('obs:toggle-mute', async (inputName) => {
    await obsRequest('ToggleInputMute', { inputName: String(inputName) })
    return { ok: true }
  })
  api.ipc.handle('obs:save-rules', async (rules) => saveRules(rules))
  api.ipc.handle('obs:test-rule', async (rule) => {
    await executeRule(rule, 'Manual test')
    return { ok: true }
  })
  api.ipc.handle('obs:get-twitch-rewards', async () => {
    try {
      const rewards = await api.twitch.getRewards()
      return { ok: true, rewards: Array.isArray(rewards) ? rewards : [] }
    } catch (err) {
      return { ok: false, rewards: [], error: err instanceof Error ? err.message : String(err) }
    }
  })

  // Startup
  await loadRules()
  const settings = await api.settings.getAll()
  state.wsUrl = String(settings.wsUrl || 'ws://127.0.0.1:4455').trim()
  broadcastState()
  if (settings.autoConnect !== false) {
    connectObs().catch(() => {})
  }
})()

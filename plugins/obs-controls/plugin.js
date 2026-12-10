(async function () {
  const api = window.stagehandPlugin
  const RULES_STORAGE_KEY = 'obs_rules_v1'
  const MIXER_PREFS_STORAGE_KEY = 'obs_mixer_prefs_v1'
  const MAX_ACTIVITY_LOG = 10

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
    streamState: 'idle', // 'idle' | 'starting' | 'active' | 'stopping' | 'reconnecting'
    streamTimecode: '',
    recording: false,
    recordState: 'idle', // 'idle' | 'starting' | 'active' | 'paused' | 'stopping'
    recordingPaused: false,
    recordTimecode: '',
    replayActive: false,
    replayState: 'idle', // 'idle' | 'starting' | 'active' | 'stopping'
    replaySupported: true,
    lastReplaySaved: null, // { fileName, fullPath, at }
    inputs: [], // { name, kind, muted, volumeDb, volumeMul, inCurrentScene, isGlobal }
    mixerPrefs: {
      scope: 'scene', // 'scene' | 'all'
      pinned: [],
      hidden: []
    },
    stats: {
      bitrateKbps: null,
      fps: null,
      cpuUsage: null,
      memoryMb: null,
      droppedFrames: null,
      totalFrames: null,
      renderMissedFrames: null,
      outputSkippedFrames: null
    },
    rules: [],
    activityLog: [], // last 10 { id, at, rewardTitle, viewer, action, detail, ok, error }
    lastTriggered: null
  }

  let prevStreamBytes = null
  let prevStreamBytesAt = 0

  function resetStats() {
    prevStreamBytes = null
    prevStreamBytesAt = 0
    state.stats = {
      bitrateKbps: null,
      fps: null,
      cpuUsage: null,
      memoryMb: null,
      droppedFrames: null,
      totalFrames: null,
      renderMissedFrames: null,
      outputSkippedFrames: null
    }
  }

  function publishTelemetry() {
    if (!api.bus || typeof api.bus.publish !== 'function') return
    try {
      const p = api.bus.publish('obs:telemetry', {
        connected: status === 'connected',
        streaming: Boolean(state.streaming),
        recording: Boolean(state.recording),
        recordingPaused: Boolean(state.recordingPaused),
        streamTimecode: state.streamTimecode || '',
        recordTimecode: state.recordTimecode || '',
        bitrateKbps: state.stats.bitrateKbps,
        fps: state.stats.fps,
        cpuUsage: state.stats.cpuUsage,
        memoryMb: state.stats.memoryMb,
        droppedFrames: state.stats.droppedFrames,
        totalFrames: state.stats.totalFrames,
        renderMissedFrames: state.stats.renderMissedFrames,
        outputSkippedFrames: state.stats.outputSkippedFrames
      })
      if (p && typeof p.catch === 'function') p.catch(() => {})
    } catch {
      // Ignore if plugins:bus permission is not granted yet
    }
  }

  function broadcastState() {
    state.status = status
    state.lastError = lastError
    if (status !== 'connected') {
      resetStats()
      state.streamState = 'idle'
      state.recordState = 'idle'
      state.replayState = 'idle'
    }
    api.ipc.emit('obs:state', {
      ...state,
      stats: { ...state.stats },
      mixerPrefs: {
        scope: state.mixerPrefs.scope,
        pinned: [...state.mixerPrefs.pinned],
        hidden: [...state.mixerPrefs.hidden]
      },
      activityLog: [...state.activityLog]
    })
    publishTelemetry()
    syncOutputPoll()
  }

  function mapObsOutputState(rawState, fallbackActive, isPaused) {
    switch (rawState) {
      case 'OBS_WEBSOCKET_OUTPUT_STARTING':
        return 'starting'
      case 'OBS_WEBSOCKET_OUTPUT_STARTED':
      case 'OBS_WEBSOCKET_OUTPUT_RESUMED':
      case 'OBS_WEBSOCKET_OUTPUT_RECONNECTED':
        return 'active'
      case 'OBS_WEBSOCKET_OUTPUT_STOPPING':
        return 'stopping'
      case 'OBS_WEBSOCKET_OUTPUT_STOPPED':
        return 'idle'
      case 'OBS_WEBSOCKET_OUTPUT_RECONNECTING':
        return 'reconnecting'
      case 'OBS_WEBSOCKET_OUTPUT_PAUSED':
        return 'paused'
      default:
        if (isPaused) return 'paused'
        return fallbackActive ? 'active' : 'idle'
    }
  }

  // OBS only sends output state-change events, not timecodes or live telemetry.
  // Poll every 1s while streaming/recording (crisp timecodes + bitrate) and every 3s while idle.
  let outputPollTimer = null
  let outputPollIntervalMs = 0
  let outputPollBusy = false

  function syncOutputPoll() {
    const desiredMs =
      status !== 'connected' ? 0 : state.streaming || state.recording ? 1000 : 3000
    if (desiredMs === outputPollIntervalMs) return
    if (outputPollTimer) {
      clearInterval(outputPollTimer)
      outputPollTimer = null
    }
    outputPollIntervalMs = desiredMs
    if (desiredMs > 0) {
      outputPollTimer = setInterval(pollOutputs, desiredMs)
    }
  }

  function updateStatsFromResponses(streamRes, statsRes) {
    const now = Date.now()
    const streaming = Boolean(streamRes?.outputActive)
    if (streaming && typeof streamRes?.outputBytes === 'number' && Number.isFinite(streamRes.outputBytes)) {
      if (prevStreamBytes !== null && now > prevStreamBytesAt && streamRes.outputBytes >= prevStreamBytes) {
        const deltaBytes = streamRes.outputBytes - prevStreamBytes
        const deltaMs = now - prevStreamBytesAt
        state.stats.bitrateKbps = Math.round((deltaBytes * 8) / deltaMs)
      }
      prevStreamBytes = streamRes.outputBytes
      prevStreamBytesAt = now
    } else {
      prevStreamBytes = null
      prevStreamBytesAt = 0
      state.stats.bitrateKbps = null
    }

    if (streaming) {
      state.stats.droppedFrames =
        typeof streamRes?.outputSkippedFrames === 'number' ? streamRes.outputSkippedFrames : null
      state.stats.totalFrames =
        typeof streamRes?.outputTotalFrames === 'number' ? streamRes.outputTotalFrames : null
    } else {
      state.stats.droppedFrames = null
      state.stats.totalFrames = null
    }

    if (statsRes && typeof statsRes === 'object') {
      state.stats.fps =
        typeof statsRes.activeFps === 'number' && Number.isFinite(statsRes.activeFps)
          ? Math.round(statsRes.activeFps * 10) / 10
          : null
      state.stats.cpuUsage =
        typeof statsRes.cpuUsage === 'number' && Number.isFinite(statsRes.cpuUsage)
          ? Math.round(statsRes.cpuUsage * 10) / 10
          : null
      state.stats.memoryMb =
        typeof statsRes.memoryUsage === 'number' && Number.isFinite(statsRes.memoryUsage)
          ? Math.round(statsRes.memoryUsage)
          : null
      state.stats.renderMissedFrames =
        typeof statsRes.renderSkippedFrames === 'number' ? statsRes.renderSkippedFrames : null
      state.stats.outputSkippedFrames =
        typeof statsRes.outputSkippedFrames === 'number' ? statsRes.outputSkippedFrames : null
    }
  }

  async function pollOutputs() {
    if (outputPollBusy || status !== 'connected') return
    outputPollBusy = true
    try {
      const [streamRes, recRes, statsRes] = await Promise.all([
        obsRequest('GetStreamStatus'),
        obsRequest('GetRecordStatus'),
        obsRequest('GetStats').catch(() => null)
      ])
      state.streaming = Boolean(streamRes?.outputActive)
      state.streamTimecode = streamRes?.outputTimecode || ''
      if (state.streaming && state.streamState !== 'reconnecting' && state.streamState !== 'stopping') {
        state.streamState = 'active'
      } else if (!state.streaming && state.streamState !== 'starting' && state.streamState !== 'reconnecting') {
        state.streamState = 'idle'
      }
      state.recording = Boolean(recRes?.outputActive)
      state.recordingPaused = Boolean(recRes?.outputPaused)
      state.recordTimecode = recRes?.outputTimecode || ''
      if (state.recording) {
        state.recordState = state.recordingPaused ? 'paused' : 'active'
      } else if (state.recordState !== 'starting') {
        state.recordState = 'idle'
      }
      updateStatsFromResponses(streamRes, statsRes)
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

  async function collectSceneSourceNames(sceneName) {
    const names = new Set()
    if (!sceneName || status !== 'connected') return names
    try {
      const res = await obsRequest('GetSceneItemList', { sceneName })
      const items = Array.isArray(res?.sceneItems) ? res.sceneItems : []
      const groupPromises = []
      for (const item of items) {
        if (item?.sourceName) names.add(item.sourceName)
        if (item?.isGroup && item?.sourceName) {
          groupPromises.push(
            obsRequest('GetGroupSceneItemList', { sceneName: item.sourceName })
              .then((gRes) => {
                const gItems = Array.isArray(gRes?.sceneItems) ? gRes.sceneItems : []
                for (const gi of gItems) {
                  if (gi?.sourceName) names.add(gi.sourceName)
                }
              })
              .catch(() => {})
          )
        }
      }
      if (groupPromises.length > 0) await Promise.all(groupPromises)
    } catch {
      // ignore scene item lookup failures
    }
    return names
  }

  async function collectGlobalInputNames() {
    const globals = new Set()
    if (status !== 'connected') return globals
    try {
      const special = await obsRequest('GetSpecialInputs')
      if (special && typeof special === 'object') {
        for (const val of Object.values(special)) {
          if (typeof val === 'string' && val.trim()) globals.add(val.trim())
        }
      }
    } catch {
      // ignore if unsupported
    }
    return globals
  }

  async function refreshCurrentSceneInputFlags() {
    if (status !== 'connected' || state.inputs.length === 0) return
    const [sceneSources, globalSources] = await Promise.all([
      collectSceneSourceNames(state.currentScene),
      collectGlobalInputNames()
    ])
    state.inputs = state.inputs.map((inp) => ({
      ...inp,
      isGlobal: globalSources.has(inp.name),
      inCurrentScene: globalSources.has(inp.name) || sceneSources.has(inp.name)
    }))
    broadcastState()
  }

  async function refreshObsState() {
    if (status !== 'connected') return
    try {
      const [sceneRes, streamRes, recRes, inputRes, statsRes, globalSources] = await Promise.all([
        obsRequest('GetSceneList'),
        obsRequest('GetStreamStatus'),
        obsRequest('GetRecordStatus'),
        obsRequest('GetInputList'),
        obsRequest('GetStats').catch(() => null),
        collectGlobalInputNames()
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
      state.streamState = streamRes?.outputReconnecting
        ? 'reconnecting'
        : state.streaming
          ? 'active'
          : 'idle'
      state.streamTimecode = streamRes?.outputTimecode || ''
      state.recording = Boolean(recRes?.outputActive)
      state.recordingPaused = Boolean(recRes?.outputPaused)
      state.recordState = state.recording ? (state.recordingPaused ? 'paused' : 'active') : 'idle'
      state.recordTimecode = recRes?.outputTimecode || ''
      updateStatsFromResponses(streamRes, statsRes)

      const [repResult, sceneSources] = await Promise.all([
        obsRequest('GetReplayBufferStatus')
          .then((repRes) => ({ supported: true, active: Boolean(repRes?.outputActive) }))
          .catch(() => ({ supported: false, active: false })),
        collectSceneSourceNames(state.currentScene)
      ])
      state.replaySupported = repResult.supported
      state.replayActive = repResult.active
      state.replayState = repResult.active ? 'active' : 'idle'

      const rawInputs = Array.isArray(inputRes?.inputs) ? inputRes.inputs : []
      const hydrated = await Promise.all(
        rawInputs.map(async (inp) => {
          if (!inp?.inputName) return null
          try {
            const [muteRes, volRes] = await Promise.all([
              obsRequest('GetInputMute', { inputName: inp.inputName }),
              obsRequest('GetInputVolume', { inputName: inp.inputName }).catch(() => null)
            ])
            if (typeof muteRes?.inputMuted !== 'boolean') return null
            const rawDb = volRes?.inputVolumeDb
            const rawMul = volRes?.inputVolumeMul
            const isGlobal = globalSources.has(inp.inputName)
            return {
              name: inp.inputName,
              kind: inp.inputKind || '',
              muted: muteRes.inputMuted,
              volumeDb:
                typeof rawDb === 'number' && Number.isFinite(rawDb)
                  ? Math.max(-60, Math.min(0, Math.round(rawDb * 10) / 10))
                  : rawMul === 0
                    ? -60
                    : 0,
              volumeMul: typeof rawMul === 'number' && Number.isFinite(rawMul) ? rawMul : 1,
              isGlobal,
              inCurrentScene: isGlobal || sceneSources.has(inp.inputName)
            }
          } catch {
            // Non-audio input (e.g. image/browser/game capture without audio), skip
            return null
          }
        })
      )
      state.inputs = hydrated.filter(Boolean)
      broadcastState()
    } catch (err) {
      api.log.warn('Failed to refresh OBS state:', err instanceof Error ? err.message : String(err))
    }
  }

  // High-volume audio meter throttling (~15 Hz, skips redundant all-silent frames).
  let lastMeterEmitAt = 0
  let lastMetersSilent = true

  function mulToMeter(mul) {
    if (typeof mul !== 'number' || !Number.isFinite(mul) || mul <= 0.001) return 0
    const db = 20 * Math.log10(mul)
    return Math.max(0, Math.min(1, (db + 60) / 60))
  }

  function handleVolumeMeters(inputs) {
    if (!Array.isArray(inputs)) return
    const now = Date.now()
    if (now - lastMeterEmitAt < 65) return
    const levels = {}
    let anyActive = false
    for (const item of inputs) {
      const name = item?.inputName
      const channels = item?.inputLevelsMul
      if (!name || !Array.isArray(channels) || channels.length === 0) continue
      let maxMag = 0
      let maxPeak = 0
      for (const ch of channels) {
        if (!Array.isArray(ch)) continue
        const mag = typeof ch[0] === 'number' ? ch[0] : 0
        const peak = typeof ch[1] === 'number' ? ch[1] : mag
        if (mag > maxMag) maxMag = mag
        if (peak > maxPeak) maxPeak = peak
      }
      const magNorm = Math.round(mulToMeter(maxMag) * 1000) / 1000
      const peakNorm = Math.round(mulToMeter(maxPeak) * 1000) / 1000
      if (magNorm > 0 || peakNorm > 0) anyActive = true
      levels[name] = { mag: magNorm, peak: peakNorm }
    }
    if (!anyActive && lastMetersSilent) return
    lastMetersSilent = !anyActive
    lastMeterEmitAt = now
    api.ipc.emit('obs:meters', levels)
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
          // General (1) | Scenes (4) | Inputs (8) | Outputs (64) | SceneItems (128) | InputVolumeMeters (65536)
          eventSubscriptions: 1 | 4 | 8 | 64 | 128 | 65536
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
      if (type === 'InputVolumeMeters') {
        handleVolumeMeters(ed.inputs)
        return
      } else if (type === 'CurrentProgramSceneChanged' && ed.sceneName) {
        state.currentScene = ed.sceneName
        broadcastState()
        refreshCurrentSceneInputFlags().catch(() => {})
      } else if (type === 'SceneListChanged' && Array.isArray(ed.scenes)) {
        state.scenes = ed.scenes
          .slice()
          .reverse()
          .map((s) => s.sceneName)
          .filter(Boolean)
        broadcastState()
      } else if (type === 'StreamStateChanged') {
        state.streaming = Boolean(ed.outputActive)
        state.streamState = mapObsOutputState(ed.outputState, state.streaming, false)
        broadcastState()
      } else if (type === 'RecordStateChanged') {
        state.recording = Boolean(ed.outputActive)
        if (!state.recording) state.recordingPaused = false
        state.recordState = mapObsOutputState(ed.outputState, state.recording, state.recordingPaused)
        broadcastState()
      } else if (type === 'RecordPausedStateChanged') {
        state.recordingPaused = Boolean(ed.outputPaused)
        state.recordState = state.recording ? (state.recordingPaused ? 'paused' : 'active') : 'idle'
        broadcastState()
      } else if (type === 'ReplayBufferStateChanged') {
        state.replayActive = Boolean(ed.outputActive)
        state.replayState = mapObsOutputState(ed.outputState, state.replayActive, false)
        broadcastState()
      } else if (type === 'ReplayBufferSaved') {
        const fullPath = typeof ed.savedReplayPath === 'string' ? ed.savedReplayPath : ''
        const fileName = fullPath ? fullPath.split(/[\\/]/).pop() || fullPath : 'Replay saved'
        const saved = { fileName, fullPath, at: Date.now() }
        state.lastReplaySaved = saved
        api.ipc.emit('obs:replay-saved', saved)
        broadcastState()
      } else if (type === 'InputMuteStateChanged' && ed.inputName) {
        const idx = state.inputs.findIndex((i) => i.name === ed.inputName)
        if (idx >= 0) {
          state.inputs[idx] = { ...state.inputs[idx], muted: Boolean(ed.inputMuted) }
          broadcastState()
        }
      } else if (type === 'InputVolumeChanged' && ed.inputName) {
        const idx = state.inputs.findIndex((i) => i.name === ed.inputName)
        if (idx >= 0) {
          const rawDb = ed.inputVolumeDb
          const rawMul = ed.inputVolumeMul
          state.inputs[idx] = {
            ...state.inputs[idx],
            volumeDb:
              typeof rawDb === 'number' && Number.isFinite(rawDb)
                ? Math.max(-60, Math.min(0, Math.round(rawDb * 10) / 10))
                : rawMul === 0
                  ? -60
                  : state.inputs[idx].volumeDb ?? 0,
            volumeMul:
              typeof rawMul === 'number' && Number.isFinite(rawMul)
                ? rawMul
                : state.inputs[idx].volumeMul ?? 1
          }
          broadcastState()
        }
      } else if (
        type === 'SceneItemCreated' ||
        type === 'SceneItemRemoved'
      ) {
        if (!ed.sceneName || ed.sceneName === state.currentScene) {
          refreshCurrentSceneInputFlags().catch(() => {})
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

  function sanitizeMixerPrefs(raw) {
    const scope = raw?.scope === 'all' ? 'all' : 'scene'
    const pinned = Array.isArray(raw?.pinned)
      ? Array.from(new Set(raw.pinned.map((s) => String(s || '').trim()).filter(Boolean)))
      : []
    const hidden = Array.isArray(raw?.hidden)
      ? Array.from(new Set(raw.hidden.map((s) => String(s || '').trim()).filter(Boolean)))
      : []
    return { scope, pinned, hidden }
  }

  async function loadRules() {
    const [savedRules, savedMixer] = await Promise.all([
      api.storage.get(RULES_STORAGE_KEY),
      api.storage.get(MIXER_PREFS_STORAGE_KEY)
    ])
    state.rules = Array.isArray(savedRules) ? savedRules : []
    state.mixerPrefs = sanitizeMixerPrefs(savedMixer)
  }

  async function saveMixerPrefs(prefs) {
    state.mixerPrefs = sanitizeMixerPrefs(prefs)
    await api.storage.set(MIXER_PREFS_STORAGE_KEY, state.mixerPrefs)
    broadcastState()
    return state.mixerPrefs
  }

  async function saveRules(rules) {
    state.rules = Array.isArray(rules) ? rules : []
    await api.storage.set(RULES_STORAGE_KEY, state.rules)
    broadcastState()
    return state.rules
  }

  function pushActivity(entry) {
    state.activityLog = [
      {
        id: 'act_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
        at: Date.now(),
        ...entry
      },
      ...state.activityLog
    ].slice(0, MAX_ACTIVITY_LOG)
  }

  function ruleSummary(rule) {
    const rev = Number(rule.revertAfterSec) || 0
    if (rule.action === 'switch_scene') {
      return `Scene "${rule.sceneName || '?'}"${rev > 0 ? ` (${rev}s)` : ''}`
    }
    if (rule.action === 'save_replay') return 'Save replay'
    if (rule.action === 'mute_input') {
      return `Mute "${rule.inputName || '?'}"${rev > 0 ? ` (${rev}s)` : ''}`
    }
    if (rule.action === 'toggle_mute') return `Toggle "${rule.inputName || '?'}"`
    return String(rule.action || 'Action')
  }

  async function executeRule(rule, sourceLabel) {
    const action = rule.action
    const revertSec = Number(rule.revertAfterSec) || 0
    const detail = ruleSummary(rule)

    try {
      if (status !== 'connected') {
        throw new Error('OBS is not connected')
      }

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
      pushActivity({
        rewardTitle: rule.rewardTitle || 'Untitled rule',
        viewer: sourceLabel,
        action,
        detail,
        ok: true,
        error: null
      })
      api.log.info(`Executed OBS rule "${rule.rewardTitle}" (${action}) via ${sourceLabel}`)
      broadcastState()
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      pushActivity({
        rewardTitle: rule.rewardTitle || 'Untitled rule',
        viewer: sourceLabel,
        action,
        detail,
        ok: false,
        error: errMsg
      })
      broadcastState()
      throw err
    }
  }

  // Listen to Twitch Channel Point redemptions
  api.twitch.onEvent((event) => {
    if (!event || event.type !== 'redemption') return
    const rewardId = String(event.meta?.rewardId || event.rewardId || '').trim()
    // Stagehand delivers the reward title in event.meta.rewardTitle
    const title = String(event.meta?.rewardTitle || event.rewardTitle || event.title || '')
      .trim()
      .toLowerCase()
    if (!title && !rewardId) return
    const matching = state.rules.filter((r) => {
      if (r.enabled === false) return false
      if (rewardId && r.rewardId && String(r.rewardId).trim() === rewardId) return true
      return title && String(r.rewardTitle || '').trim().toLowerCase() === title
    })
    const viewer = event.userDisplayName || event.userName || event.user || 'viewer'
    for (const rule of matching) {
      executeRule(rule, viewer).catch((err) => {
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
  api.ipc.handle('obs:start-stream', async (opts) => {
    const sceneName = typeof opts?.sceneName === 'string' ? opts.sceneName.trim() : ''
    if (sceneName && sceneName !== state.currentScene) {
      await obsRequest('SetCurrentProgramScene', { sceneName })
    }
    state.streamState = 'starting'
    broadcastState()
    try {
      await obsRequest('StartStream')
    } catch (err) {
      state.streamState = state.streaming ? 'active' : 'idle'
      broadcastState()
      throw err
    }
    if (opts?.alsoRecord && !state.recording) {
      state.recordState = 'starting'
      broadcastState()
      await obsRequest('StartRecord').catch((err) => {
        state.recordState = state.recording ? 'active' : 'idle'
        broadcastState()
        api.log.warn('Auto-record failed on Go Live:', err instanceof Error ? err.message : String(err))
      })
    }
    return { ok: true }
  })
  api.ipc.handle('obs:set-mixer-prefs', async (prefs) => saveMixerPrefs(prefs))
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
  api.ipc.handle('obs:set-volume', async (payload) => {
    const inputName = String(payload?.inputName || '')
    if (!inputName) throw new Error('Input name is required')
    const db = Number(payload?.volumeDb)
    if (!Number.isFinite(db)) throw new Error('Invalid volume')
    if (db <= -60) {
      await obsRequest('SetInputVolume', { inputName, inputVolumeMul: 0 })
    } else {
      await obsRequest('SetInputVolume', {
        inputName,
        inputVolumeDb: Math.min(0, Math.max(-60, db))
      })
    }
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

// Sandboxed Govee Lights plugin worker for Stagehand
// Runs with NO Node.js access; every external call goes through window.stagehandPlugin.

const COLOR_MAP = {
  red: '#ef4444',
  crimson: '#c83232',
  orange: '#f97316',
  yellow: '#eab308',
  gold: '#f59e0b',
  green: '#22c55e',
  emerald: '#10b981',
  teal: '#14b8a6',
  cyan: '#06b6d4',
  blue: '#3b82f6',
  indigo: '#6366f1',
  purple: '#a855f7',
  pink: '#ec4899',
  white: '#ffffff'
}

function hexToRgbInt(hex) {
  const clean = String(hex).trim().replace(/^#/, '')
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null
  return parseInt(clean, 16)
}

function parseColorInput(text) {
  const raw = String(text || '').trim().toLowerCase()
  if (COLOR_MAP[raw]) return COLOR_MAP[raw]
  const hexMatch = /#?[0-9a-f]{6}/i.exec(raw)
  if (hexMatch) return hexMatch[0].startsWith('#') ? hexMatch[0] : `#${hexMatch[0]}`
  for (const [name, hex] of Object.entries(COLOR_MAP)) {
    if (raw.includes(name)) return hex
  }
  return null
}

async function setGoveeColor(hex) {
  const rgbInt = hexToRgbInt(hex)
  if (rgbInt === null) throw new Error(`Invalid color: ${hex}`)

  const settings = await window.stagehandPlugin.settings.getAll()
  if (!settings.deviceMac || !settings.sku) {
    throw new Error('Set Device ID (MAC) and Device Model (SKU) in plugin settings first.')
  }

  // Note: {{secret:apiKey}} is substituted by the Electron main process ONLY for approved hosts.
  const res = await window.stagehandPlugin.http.fetch(
    'https://openapi.api.govee.com/router/api/v1/device/control',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Govee-API-Key': '{{secret:apiKey}}'
      },
      body: JSON.stringify({
        requestId: `${Date.now()}`,
        payload: {
          sku: settings.sku,
          device: settings.deviceMac,
          capability: {
            type: 'devices.capabilities.color_setting',
            instance: 'colorRgb',
            value: rgbInt
          }
        }
      })
    }
  )

  if (!res.ok) {
    throw new Error(`Govee API ${res.status}: ${res.bodyText.slice(0, 160)}`)
  }

  await window.stagehandPlugin.storage.set('lastColor', hex)
  window.stagehandPlugin.log.info(`Set Govee lights to ${hex}`)
  return { hex }
}

async function listDevices() {
  const res = await window.stagehandPlugin.http.fetch(
    'https://openapi.api.govee.com/router/api/v1/user/devices',
    {
      method: 'GET',
      headers: {
        'Govee-API-Key': '{{secret:apiKey}}'
      }
    }
  )
  if (!res.ok) {
    throw new Error(`Govee API ${res.status}: ${res.bodyText.slice(0, 160)}`)
  }
  return JSON.parse(res.bodyText)
}

// Listen for Twitch Channel Point redemptions
window.stagehandPlugin.twitch.onEvent(async (evt) => {
  if (!evt || evt.type !== 'redemption') return
  const settings = await window.stagehandPlugin.settings.getAll()
  const targetReward = String(settings.rewardTitle || 'Change Lights').trim().toLowerCase()
  const rewardTitle = String(evt.meta?.rewardTitle || '').trim().toLowerCase()
  if (rewardTitle !== targetReward) return

  const hex = parseColorInput(evt.message)
  if (!hex) {
    window.stagehandPlugin.log.warn(
      `Redemption from ${evt.userDisplayName} had unrecognized color: "${evt.message || ''}"`
    )
    return
  }

  try {
    await setGoveeColor(hex)
    window.stagehandPlugin.log.info(`Redemption by ${evt.userDisplayName} -> ${hex}`)
  } catch (err) {
    window.stagehandPlugin.log.error(err instanceof Error ? err.message : String(err))
  }
})

// RPC handlers callable from panel.html
window.stagehandPlugin.ipc.handle('setColor', async ({ hex }) => setGoveeColor(hex))
window.stagehandPlugin.ipc.handle('listDevices', async () => listDevices())
window.stagehandPlugin.ipc.handle('getLastColor', async () =>
  window.stagehandPlugin.storage.get('lastColor')
)

window.stagehandPlugin.log.info('Govee Lights worker ready')

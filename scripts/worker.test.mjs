import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { webcrypto } from 'node:crypto'

async function worker(id, saved = {}, overrides = {}) {
  const handlers = new Map(), storage = new Map(Object.entries(saved)), timers = []
  const events = { sent: [] }
  const stub = new Proxy({}, { get: (_, k) => async () => ['list','listActions','getRewards'].includes(k) ? [] : null })
  const api = new Proxy({
    ipc: { handle: (name, fn) => handlers.set(name, fn), emit() {} },
    log: console,
    obs: { getState: async () => ({}), command: async cmd => { events.obsCommand = cmd }, onEvent: fn => { events.obs = fn } },
    http: { fetch: async (url, req) => { events.http = JSON.parse(req.body); return { ok: true } } },
    storage: { getAll: async () => Object.fromEntries(storage), get: async k => storage.get(k), set: async (k,v) => storage.set(k, structuredClone(v)) },
    settings: { getAll: async () => ({}), onChange() {} },
    twitch: Object.assign(Object.create(stub), {
      onEvent: fn => { events.twitch = fn },
      getBadgeImage: async url => events.badgeImages?.[url],
      onChat: fn => { events.chat = fn },
      sendChat: async msg => { events.sent.push(msg); return { ok: true } },
      createPoll: async () => ({ ok: true, data: { id: '123' } }),
      getVotingResults: async () => ({ ok: true, data: { status: 'COMPLETED', options: [{title:'Zuk',count:4}] } })
    }),
    overlay: Object.assign(Object.create(stub), { setState: async state => { events.overlay = state } }),
    ...overrides
  }, { get: (o, k) => o[k] ?? stub })
  const context = { window: { stagehandPlugin: api }, console, crypto: webcrypto, URL, structuredClone,
    setTimeout: (fn, ms) => timers.push({fn, ms}), clearTimeout() {}, setInterval() {}, clearInterval() {} }
  await vm.runInNewContext(readFileSync(new URL('../plugins/' + id + '/plugin.js', import.meta.url), 'utf8'), context, { filename: id })
  const call = (name, data) => handlers.get(name)(data)
  await call('getState')
  return { call, timers, events }
}

test('KC and drop undo respect the session baseline', async () => {
  const { call } = await worker('rs3-tracker')
  const bossId = 'rasial'
  await call('updateKc', {bossId, value: 50})
  await call('updateKc', {bossId, delta: 1})
  await call('updateDrop', {bossId, dropId:'crown', delta:1})
  const first = await call('undo', {bossId})
  assert.equal(first.bosses.rasial.drops.crown, undefined)
  assert.equal(first.session.kills, 1)
  const second = await call('undo', {bossId})
  assert.equal(second.session.kills, 0)
  assert.equal(second.bosses.rasial.kc, 50)
})

test('preview renders the recipe without logging a run', async () => {
  const { call, events } = await worker('automations')
  const recipe = (await call('getState')).recipes[0]
  await call('addRecipe', recipe.id)
  const rule = (await call('getState')).rules[0]
  const steps = await call('previewRule', {id:rule.id})
  assert.equal(steps.length, rule.actions.length)
  assert.equal((await call('getState')).runLog.length, 0)
  assert.equal(events.sent.length, 0)
})

test('only the winner can acknowledge a draw', async () => {
  const { call, events } = await worker('polls-giveaways')
  for (const action of ['addTestEntrants','draw']) await call('giveawayAction', {action})
  const winner = async () => (await call('getState')).giveaway.winner
  events.chat({userId:'other'})
  assert.equal((await winner()).acknowledgedAt, undefined)
  events.chat({userId:(await winner()).userId})
  assert.ok((await winner()).acknowledgedAt)
})

test('poll reads final results and stops refreshing', async () => {
  const { call, timers } = await worker('polls-giveaways')
  await call('launchPoll', {title:'Next?', choices:['Zuk','Rasial'], durationSeconds:60})
  await timers.find(t => t.ms === 1500).fn()
  assert.equal((await call('getState')).lastPoll.results.options[0].count, 4)
  assert.equal(timers.some(t => t.ms === 5000), false)
})

test('a held alert stays queued on resume and plays when released', async () => {
  const { call } = await worker('stream-alerts')
  const action = (action, alertId) => call('queueAction',{action, alertId})
  await action('togglePause')
  await call('testAlert', {type:'sub'})
  const id = (await call('getState')).queue[0].alertId
  await action('hold', id)
  await action('togglePause')
  assert.equal((await call('getState')).activeAlert, null)
  await action('hold', id)
  assert.equal((await call('getState')).activeAlert.alertId, id)
  await call('manualGoal',{title:'Kills', target:100})
  const goal = (await call('getState')).extraGoals[0]
  await call('manualGoal',{id:goal.id,delta:1})
  assert.equal((await call('getState')).extraGoals[0].current,1)
})

test('feed replay queues distinct alerts without advancing the subscription goal', async () => {
  const { call } = await worker('stream-alerts')
  await call('updateGoal', { kind: 'subs', mode: 'session', autoTrack: true })
  const before = (await call('getState')).config.goal.current
  const event = { type: 'sub', userDisplayName: 'Viewer', timestamp: 1 }
  const first = await call('replayEvent', event)
  const second = await call('replayEvent', event)
  const state = await call('getState')
  assert.notEqual(first.alertId, second.alertId)
  assert.equal(state.activeAlert.user, 'Viewer')
  assert.equal(state.queue[0].alertId, second.alertId)
  assert.equal(state.config.goal.current, before)
  await call('replayEvent', { type: 'tip', headline: 'A tip', userName: 'Viewer' })
  assert.equal((await call('getState')).queue[1].headline, 'A tip')
})

test('overlay shares Twitch badge images and preserves explicit fade settings', async () => {
  const { call, events } = await worker('chat-overlay')
  const url = 'https://static-cdn.jtvnw.net/badges/v1/channel/2'
  events.badgeImages = { [url]: 'data:image/png;base64,AA==' }
  events.chat({ id: 'a', userName: 'Viewer', text: 'Hello', badges: [{ label: 'Sub', imageUrl: url }] })
  const state = await call('getState')
  assert.equal(state.config.fadeAfterSec, 30)
  assert.equal(events.overlay.messages[0].badges[0].url, url)
  assert.equal(events.overlay.badgeImages[url], events.badgeImages[url])
  await call('updateConfig', { fadeAfterSec: 0 })
  assert.equal(events.overlay.config.fadeAfterSec, 0)
})

test('hiding OBS chat keeps local messages', async () => {
  const { call, events } = await worker('chat-overlay')
  await call('sendTestMessage', {})
  await call('updateConfig', { hidden:true })
  assert.equal(events.overlay.messages.length, 0)
  assert.equal((await call('getState')).messages.length, 1)
  await call('updateConfig', { hidden:false })
  assert.equal(events.overlay.messages.length, 1)
})

test('manual command counters do not change usage', async () => {
  const { call } = await worker('chat-commands')
  await call('addCommand', {trigger:'!kills',response:'Kills {count}',manualCounter:true})
  const cmd = async () => (await call('getState')).custom.find(c => c.trigger === '!kills')
  const {id} = await cmd()
  await call('resetCounter',{id,delta:1})
  assert.equal((await call('testCommand',{id})).data.preview,'Kills 1')
  assert.equal((await cmd()).usageCount,0)
  await call('resetCounter',{id})
  assert.equal((await cmd()).counter,0)
})

test('recent tracks are only shared on request', async () => {
  const { call, events } = await worker('now-playing')
  for (const title of ['First','Second']) await call('setManualTrack',{title,artist:'Test',isPlaying:true})
  assert.equal((await call('getState')).recent[0].title,'First')
  assert.equal(events.sent.length,0)
  await call('shareTrack')
  assert.match(events.sent[0], /Second/)
  await assert.rejects(call('playback',{action:'next'}))
})

test('OBS reward recipe uses the native command and ignores unrelated rewards', async () => {
  const { call, events } = await worker('automations')
  await call('addRecipe','obs-replay')
  const rule = (await call('getState')).rules[0]
  if (!rule.enabled) await call('toggleRule',{id:rule.id, enabled:true})
  events.twitch({ type:'redemption', meta:{rewardTitle:'Other'} })
  assert.equal(events.obsCommand,undefined)
  events.twitch({ type:'redemption', meta:{rewardTitle:'Save replay'} })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(events.obsCommand.action,'saveReplay')
})

test('OBS scene triggers only match the selected scene', async () => {
  const {call,events} = await worker('automations')
  await call('saveRule',{
    name:'BRB mute', enabled:true,
    trigger:{type:'bus_event',topic:'obs:scene',fromPluginId:'stagehand-obs',obsValue:'BRB'},
    actions:[{type:'bus_invoke',targetPluginId:'stagehand-obs',action:'mute',payloadJson:'{"name":"Mic","value":true}'}]
  })
  events.obs({topic:'obs:scene',value:'Game'})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(events.obsCommand,undefined)
  events.obs({topic:'obs:scene',value:'BRB'})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(events.obsCommand.action,'mute')
  assert.equal(events.obsCommand.name,'Mic')
})

test('Govee rules react to Twitch events with fixed, palette and random colors', async () => {
  const { call, events } = await worker('govee-lights', {
    devices: [{ device: 'a', sku: 'H1', selected: true }],
    rules: [{ id: 'old', rewardTitle: 'Lights', actionType: 'random' }]
  })
  const fire = async (type, meta) => {
    events.http = null
    await events.twitch({ type, meta, userDisplayName: 'Zuk' })
    return events.http?.payload.capability.value
  }
  const save = (id, rule) => call('saveRule', { id, ...rule })

  const old = (await call('getState')).rules[0]
  assert.equal(old.trigger, 'redemption')
  assert.equal(old.palette.length, 8)
  assert.equal(await fire('sub'), undefined)
  assert.ok(await fire('redemption', { rewardTitle: 'lights' }))

  await save('sub', { trigger: 'any-sub', actionType: 'color', color: '#0000ff' })
  for (const type of ['sub', 'resub', 'gift_sub']) assert.equal(await fire(type), 0xff)
  assert.equal(await fire('follow'), undefined)
  assert.equal(await fire('redemption', { rewardTitle: 'Any sub' }), undefined)

  await save('raid', { trigger: 'raid', actionType: 'random', palette: ['#000001', '#000002', 'bad'] })
  const first = await fire('raid')
  assert.ok([1, 2].includes(first))
  assert.equal(await fire('raid'), 3 - first)

  await save('cheer', { trigger: 'cheer', actionType: 'random-any' })
  const any = await fire('cheer')
  assert.ok(any > 0 && any <= 0xffffff)
  await assert.rejects(save('x', { trigger: 'follow', actionType: 'random', palette: [] }))
})

test('StreamElements starts empty and only delivers current session tips once', async () => {
  const requests = [], feed = []
  let receive
  const api = {
    getInfo: async () => ({ permissions: ['activity:write'] }),
    secrets: { has: async () => true },
    activity: { push: async tip => feed.push(tip) },
    ws: { connect: async () => 'socket', onEvent: fn => { receive = fn } },
    http: { fetch: async url => {
      requests.push(url)
      return { ok: true, bodyText: JSON.stringify(url.endsWith('/channels/me') ? { _id: 'channel' } : []) }
    } }
  }
  const saved = { config: { backfillTips: true } }
  const { call } = await worker('streamelements', saved, api)
  const initial = await call('getState')
  assert.equal(initial.tips.length, 0)
  const start = initial.session.startedAt
  const send = (topic, data, ts) => receive({
    type: 'message', socketId: 'socket', data: JSON.stringify({ type: 'message', topic, data, ts })
  })
  send('channel.tips', { _id: 'old', amount: 7 }, String(start - 60000))
  send('channel.activities', { type: 'tip', createdAt: new Date(start - 1).toISOString(), data: { amount: 9 } })
  assert.equal((await call('getState')).session.count, 0)
  const live = { _id: 'live', username: 'Kai', amount: 5, createdAt: start }
  send('channel.tips', live)
  await call('reconnect')
  send('channel.activities', { type: 'tip', _id: 'other-id', data: live, createdAt: start })
  const state = await call('refreshSection', { section: 'all' })
  assert.equal(state.tips.length, 1)
  assert.equal(state.session.totalsByCurrency.USD, 5)
  assert.deepEqual(feed.map(tip => tip.id), ['live'])
  const next = await worker('streamelements', saved, api)
  assert.equal((await next.call('getState')).tips.length, 0)
  assert.equal(requests.some(url => url.includes('/tips/')), false)
})

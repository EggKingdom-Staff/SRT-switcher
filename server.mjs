import http from 'node:http';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ObsConnection } from './obs.mjs';
import { layouts, obsTransform } from './public/layouts.mjs';
import { syncInfo, applySync } from './sync.mjs';
import { CasterRoom } from './ocs.mjs';

if (typeof WebSocket !== 'function') throw new Error('Node.js 22.15 以降を使ってください');

const port = Number(process.env.EGK_SWITCHER_PORT || 17744);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid EGK_SWITCHER_PORT');
const origin = `http://127.0.0.1:${port}`;
const allowedOrigins = new Map([[new URL(origin).host, origin]]);
if (process.env.EGK_SWITCHER_PUBLIC_ORIGIN) {
  const publicOrigin = new URL(process.env.EGK_SWITCHER_PUBLIC_ORIGIN);
  if (publicOrigin.protocol !== 'https:' || publicOrigin.href !== publicOrigin.origin + '/') {
    throw new Error('EGK_SWITCHER_PUBLIC_ORIGIN must be an HTTPS origin without a path');
  }
  allowedOrigins.set(publicOrigin.host, publicOrigin.origin);
}
const remoteObs = process.env.EGK_SWITCHER_REMOTE_OBS === '1';
const defaultObsPort = Number(process.env.EGK_SWITCHER_OBS_PORT || (remoteObs ? 17745 : 4455));
if (!Number.isInteger(defaultObsPort) || defaultObsPort < 1 || defaultObsPort > 65535) {
  throw new Error('Invalid EGK_SWITCHER_OBS_PORT');
}
const configPath = process.env.EGK_SWITCHER_CONFIG || join(
  process.env.LOCALAPPDATA || process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
  'EGK SRT Switcher', 'settings.json',
);
const caster = await CasterRoom.open(join(dirname(configPath), 'ocs-caster.json'),
  process.env.EGK_SWITCHER_PUBLIC_ORIGIN ? new URL(process.env.EGK_SWITCHER_PUBLIC_ORIGIN).origin : origin, allowedOrigins);
let profiles = new Map();
try {
  profiles = new Map(Object.entries(JSON.parse(await readFile(configPath, 'utf8')).collections));
} catch (error) {
  if (error.code !== 'ENOENT') throw new Error(`設定を読み込めませんでした。 ${configPath}`, { cause: error });
}
async function saveProfiles() {
  await mkdir(dirname(configPath), { recursive: true });
  const temporary = configPath + '.tmp';
  await writeFile(temporary, JSON.stringify({ collections: Object.fromEntries(profiles) }, null, 2), { mode: 0o600 });
  await rename(temporary, configPath);
}
const blankProfile = () => ({ cameras: [], banks: [], managedNames: [], backgroundSource: '', backgroundItems: {} });
// Preserve a previous scene-based background until an operator selects a new source.
const backgroundName = (profile) => profile?.backgroundSource ?? profile?.backgroundScene ?? '';
const legacyBackground = (profile) => !!profile?.backgroundScene && !Object.hasOwn(profile, 'backgroundSource');
function eligibleBackgroundInput(input, profile) {
  return !!input?.inputName && input.inputName !== profile?.mapFrameName &&
    !(profile?.cameras || []).some((camera) => camera.sourceName === input.inputName);
}
const obs = new ObsConnection();
let collection = '';
let switchingCollection = false;
let session = 0;
let program = '';
let prepared = null;
let programShot = null;
let pendingWrite = Promise.resolve();
const backgroundChecks = new Map();
let screenshots = { key: '', task: null, time: 0 };
let reconnectPlan = null;
let reconnectTimer;
const blankDesk = () => ({ scenes: [], inputs: [], previewScene: '', studioModeEnabled: false,
  transitions: [], transitionName: '', transitionDuration: 0, transitionFixed: false,
  streaming: false, recording: false, recordPaused: false });
let desk = blankDesk();
let deskTime = 0;
let deskEpoch = 0;
let deskTask;
function invalidateDesk() { deskTime = 0; deskEpoch += 1; }
function clearDesk() { desk = blankDesk(); invalidateDesk(); deskTask = undefined; }
async function refreshDesk(force = false) {
  if (!obs.ready || switchingCollection) return;
  if (!force && Date.now() - deskTime < 2000) return;
  if (!force && deskTask) return deskTask;
  const expected = session;
  const epoch = ++deskEpoch;
  const task = (async () => {
    const [sceneData, studio, transitions, current, stream, record, { inputs }] = await obs.batch([
      ['GetSceneList'], ['GetStudioModeEnabled'], ['GetSceneTransitionList'],
      ['GetCurrentSceneTransition'], ['GetStreamStatus'], ['GetRecordStatus'], ['GetInputList'],
    ]);
    guard(expected);
    if (epoch !== deskEpoch) return;
    const previewScene = studio.studioModeEnabled ? (sceneData.currentPreviewSceneName || '') : '';
    desk = { scenes: sceneData.scenes.map(({ sceneName }) => sceneName).reverse(),
      inputs: inputs.map(({ inputName, inputKind }) => ({ inputName, inputKind })),
      previewScene, studioModeEnabled: studio.studioModeEnabled,
      transitions: transitions.transitions.map(({ transitionName }) => transitionName),
      transitionName: current.transitionName || transitions.currentSceneTransitionName || '',
      transitionDuration: current.transitionDuration || 0, transitionFixed: !!current.transitionFixed,
      streaming: !!stream.outputActive, recording: !!record.outputActive, recordPaused: !!record.outputPaused };
    if (sceneData.currentProgramSceneName) setProgram(sceneData.currentProgramSceneName);
    if (prepared && prepared.sceneName !== previewScene) prepared = null;
    deskTime = Date.now();
  })();
  deskTask = task;
  try { await task; } finally { if (deskTask === task) deskTask = undefined; }
}
async function previewSceneInObs(sceneName, expected) {
  const { studioModeEnabled } = await obs.call('GetStudioModeEnabled');
  guard(expected);
  if (!studioModeEnabled) {
    await obs.call('SetStudioModeEnabled', { studioModeEnabled: true });
    guard(expected);
  }
  await obs.call('SetCurrentPreviewScene', { sceneName });
  guard(expected);
  const actual = await obs.call('GetCurrentPreviewScene');
  guard(expected);
  if ((actual.sceneName || actual.currentPreviewSceneName) !== sceneName) {
    throw new Error('OBSのプレビューを確認できませんでした');
  }
  desk.studioModeEnabled = true;
  desk.previewScene = sceneName;
  invalidateDesk();
  resetMonitors();
}

function stopReconnect() {
  reconnectPlan = null;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
}
function tryReconnect() {
  if (!remoteObs || !reconnectPlan || reconnectTimer || obs.ready) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    const plan = reconnectPlan;
    if (!plan) return;
    const task = pendingWrite.then(async () => {
      if (reconnectPlan !== plan || obs.ready) return;
      try {
        await establishObs(plan.port, plan.password);
      } catch {
        tryReconnect();
      }
    });
    pendingWrite = task.catch(() => {});
  }, 5000);
}

function resetMonitors() {
  screenshots = { key: '', task: null, time: 0 };
}
function setProgram(name) {
  if (program === name) return;
  program = name;
  if (programShot?.sceneName !== name) programShot = prepared?.sceneName === name ? prepared : null;
  if (prepared?.sceneName === name) prepared = null;
  resetMonitors();
}
// OBS index 0 is the bottom of the Sources list. Restore only the managed
// background item, keeping every other source in its existing relative order.
async function enforceBackgroundBottom(sceneName, record, expected, required = false) {
  if (!record) return;
  guard(expected);
  const { sceneItems } = await obs.call('GetSceneItemList', { sceneName });
  guard(expected);
  let item = sceneItems.find(({ sceneItemId, sourceName }) => sceneItemId === record.id && sourceName === record.name);
  if (!item) {
    const matches = sceneItems.filter(({ sourceName }) => sourceName === record.name);
    if (matches.length === 1) item = matches[0];
  }
  if (!item) {
    if (required) throw new Error('共通背景がOBSにありません。再度プレビューに反映してください');
    return;
  }
  const target = { sceneName, sceneItemId: item.sceneItemId };
  // GetSceneItemList already contains the index; use a separate request only for older implementations.
  const sceneItemIndex = Number.isInteger(item.sceneItemIndex) ? item.sceneItemIndex :
    (await obs.call('GetSceneItemIndex', target)).sceneItemIndex;
  guard(expected);
  if (sceneItemIndex !== 0) {
    await obs.call('SetSceneItemIndex', { ...target, sceneItemIndex: 0 });
    guard(expected);
    resetMonitors();
    if (required) {
      const verified = await obs.call('GetSceneItemIndex', target);
      guard(expected);
      if (verified.sceneItemIndex !== 0) throw new Error('共通背景を最背面に移動できませんでした。もう一度プレビューしてください');
    }
  }
}

function clearBackgroundChecks() {
  for (const check of backgroundChecks.values()) clearTimeout(check.timer);
  backgroundChecks.clear();
}
function queueBackgroundCheck(sceneName) {
  if (!obs.ready || switchingCollection) return;
  const profile = profiles.get(collection);
  if (!profile?.banks.includes(sceneName) || !profile.backgroundItems?.[sceneName]) return;
  const existing = backgroundChecks.get(sceneName);
  if (existing) {
    if (existing.running) existing.again = true;
    return;
  }
  const check = { expected: session, running: false, again: false };
  backgroundChecks.set(sceneName, check);
  // Coalesce OBS reorder bursts and wait for any in-progress layout operation.
  check.timer = setTimeout(() => {
    if (backgroundChecks.get(sceneName) !== check) return;
    const task = pendingWrite.then(async () => {
      if (check.expected !== session || !obs.ready || switchingCollection) return;
      check.running = true;
      const current = profiles.get(collection);
      if (current?.banks.includes(sceneName)) {
        await enforceBackgroundBottom(sceneName, current.backgroundItems?.[sceneName], check.expected);
      }
    }).catch((error) => {
      if (check.expected === session && obs.ready) console.warn('共通背景の順序確認:', error.message);
    }).finally(() => {
      if (backgroundChecks.get(sceneName) !== check) return;
      backgroundChecks.delete(sceneName);
      if (check.again) queueBackgroundCheck(sceneName);
    });
    pendingWrite = task;
  }, 75);
}
function queueAllBackgroundChecks() {
  const profile = profiles.get(collection);
  for (const name of profile?.banks || []) queueBackgroundCheck(name);
}
function handleBackgroundOrderEvent(event, data) {
  const name = data?.sceneName;
  const record = profiles.get(collection)?.backgroundItems?.[name];
  if (!record) return;
  if (event === 'SceneItemListReindexed') {
    const item = data.sceneItems?.find(({ sceneItemId }) => sceneItemId === record.id);
    // OBS emits the same event after our own reorder; a correct order needs no write.
    if (!item || item.sceneItemIndex !== 0) queueBackgroundCheck(name);
  } else if (event === 'SceneItemCreated' &&
    (data.sceneItemIndex === 0 || data.sceneItemIndex === undefined || data.sourceName === record.name)) {
    queueBackgroundCheck(name);
  }
}

obs.onDisconnect = () => {
  session += 1;
  clearBackgroundChecks();
  collection = '';
  switchingCollection = false;
  program = '';
  programShot = null;
  prepared = null;
  resetMonitors();
  clearDesk();
  tryReconnect();
};
obs.onEvent = (event, data) => {
  if (event === 'CurrentSceneCollectionChanging' || event === 'CurrentSceneCollectionChanged') {
    session += 1;
    clearBackgroundChecks();
    switchingCollection = event === 'CurrentSceneCollectionChanging';
    collection = switchingCollection ? '' : data.sceneCollectionName;
    program = '';
    programShot = null;
    prepared = null;
    resetMonitors();
    clearDesk();
    if (!switchingCollection) queueAllBackgroundChecks();
  }
  if (event === 'SceneItemListReindexed' || event === 'SceneItemCreated') handleBackgroundOrderEvent(event, data);
  if (event === 'CurrentProgramSceneChanged' && !switchingCollection) { setProgram(data.sceneName); invalidateDesk(); }
  if (event === 'CurrentPreviewSceneChanged' && !switchingCollection) {
    desk.previewScene = data.sceneName;
    if (prepared && prepared.sceneName !== data.sceneName) prepared = null;
    resetMonitors();
    invalidateDesk();
  }
  if (event === 'StudioModeStateChanged') {
    desk.studioModeEnabled = !!data.studioModeEnabled;
    if (!desk.studioModeEnabled) { desk.previewScene = ''; prepared = null; }
    invalidateDesk();
  }
  if (['SceneListChanged', 'SceneNameChanged', 'CurrentSceneTransitionChanged',
    'CurrentSceneTransitionDurationChanged', 'StreamStateChanged', 'RecordStateChanged',
    'InputCreated', 'InputRemoved', 'InputNameChanged'].includes(event)) invalidateDesk();
};

function available() {
  if (switchingCollection) throw new Error('OBSのシーンコレクション切り替え中です');
  if (!obs.ready) throw new Error('先にOBSへ接続してください');
}
function guard(expected) {
  available();
  if (expected !== session) throw new Error('OBSの接続またはシーンコレクションが変わりました。操作をやり直してください');
}
async function activeProfile() {
  available();
  const current = session;
  if (!collection) {
    const result = await obs.call('GetSceneCollectionList');
    guard(current);
    collection = result.currentSceneCollectionName;
  }
  if (!profiles.has(collection)) profiles.set(collection, blankProfile());
  return profiles.get(collection);
}
async function refreshProgram() {
  available();
  const current = session;
  const result = await obs.call('GetCurrentProgramScene');
  guard(current);
  setProgram(result.sceneName ?? result.currentProgramSceneName);
  return program;
}

function status() {
  const profile = profiles.get(collection);
  return {
    connected: obs.ready, switchingCollection, collection, program, programShot, prepared,
    remoteObs, defaultObsPort, reconnecting: !!reconnectPlan && !obs.ready,
    cameras: profile?.cameras ?? [], banks: profile?.banks ?? [],
    backgroundSource: backgroundName(profile), backgroundLegacy: legacyBackground(profile),
    backgroundSources: desk.inputs.filter((input) => eligibleBackgroundInput(input, profile)).map(({ inputName }) => inputName),
    caster: caster.status(),
    bankBackgrounds: Object.fromEntries(Object.entries(profile?.backgroundItems || {}).map(([name, value]) => [name, value.name])), desk,
  };
}

async function ensureBanks(profile, sceneList, expected, extraName) {
  const reserved = new Set(sceneList.map(({ sceneName }) => sceneName));
  const [{ inputs }, { groups }] = await Promise.all([obs.call('GetInputList'), obs.call('GetGroupList')]);
  for (const group of groups) reserved.add(group);
  if (extraName) reserved.add(extraName);
  guard(expected);
  for (const input of inputs) reserved.add(input.inputName);
  for (const index of [0, 1]) {
    if (profile.banks[index] && sceneList.some(({ sceneName }) => sceneName === profile.banks[index])) continue;
    const base = `EGK Switcher ${index === 0 ? 'A' : 'B'}`;
    let sceneName = base;
    for (let suffix = 2; reserved.has(sceneName); suffix += 1) sceneName = `${base} ${suffix}`;
    await obs.call('CreateScene', { sceneName });
    guard(expected);
    reserved.add(sceneName);
    invalidateDesk();
    profile.banks[index] = sceneName;
    await saveProfiles();
    guard(expected);
  }
}
async function idleProgram(expected) {
  guard(expected);
  const position = await obs.call('GetCurrentSceneTransitionCursor');
  guard(expected);
  if (position.transitionCursor < 1) throw new Error('OBSのトランジションが完了してから操作してください');
  return refreshProgram();
}
const mapFrameAsset = fileURLToPath(new URL('./public/map-frame.png', import.meta.url));
let mapFrameFile;
async function frameFile() {
  if (remoteObs) {
    return process.env.EGK_SWITCHER_OBS_MAP_FRAME || 'C:/Users/Public/Documents/EGK-SRT-Switcher/map-frame.png';
  }
  if (!mapFrameFile) {
    const directory = dirname(configPath);
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'map-frame.png');
    const content = await readFile(mapFrameAsset);
    let saved;
    try { saved = await readFile(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!saved?.equals(content)) {
      await writeFile(file + '.tmp', content, { mode: 0o600 });
      await rename(file + '.tmp', file);
    }
    mapFrameFile = file;
  }
  return mapFrameFile;
}

async function ensureMapFrame(profile, sceneName, sceneItems, expected) {
  const file = await frameFile();
  guard(expected);
  const [{ inputs }, { scenes }, { groups }] = await Promise.all([obs.call('GetInputList'), obs.call('GetSceneList'), obs.call('GetGroupList')]);
  guard(expected);
  const sourceName = profile.mapFrameName;
  const input = inputs.find((item) => item.inputName === sourceName && item.inputKind === 'image_source');
  if (input) {
    const existing = sceneItems.find((item) => item.sourceName === sourceName);
    if (existing) return existing.sceneItemId;
    const created = await obs.call('CreateSceneItem', { sceneName, sourceName, sceneItemEnabled: false });
    guard(expected);
    return created.sceneItemId;
  }
  const base = 'EGK Map Frame';
  const reserved = new Set([
    ...inputs.map((item) => item.inputName), ...scenes.map((item) => item.sceneName), ...groups,
  ]);
  let inputName = base;
  for (let suffix = 2; reserved.has(inputName); suffix += 1) inputName = base + ' ' + suffix;
  const created = await obs.call('CreateInput', {
    sceneName, inputName, inputKind: 'image_source',
    inputSettings: { file, unload: false }, sceneItemEnabled: false,
  });
  guard(expected);
  profile.mapFrameName = inputName;
  await saveProfiles();
  guard(expected);
  return created.sceneItemId;
}
// Only retained legacy scene backgrounds need recursive cycle checks.
async function validateLegacyBackground(name, profile, expected, sceneList) {
  if (!name) return;
  if (!sceneList.some((scene) => scene.sceneName === name)) throw new Error('背景に使うOBSシーンが見つかりません');
  const seen = new Set();
  async function walk(sceneName, isGroup = false) {
    guard(expected);
    if (profile.banks.includes(sceneName)) throw new Error('試合シーンを含むシーンは背景に設定できません');
    if (seen.has(sceneName)) return;
    seen.add(sceneName);
    if (seen.size > 128) throw new Error('背景シーンの入れ子が多すぎます');
    const { sceneItems } = await obs.call(isGroup ? 'GetGroupSceneItemList' : 'GetSceneItemList', { sceneName });
    guard(expected);
    for (const item of sceneItems) {
      if (item.isGroup) await walk(item.sourceName, true);
      else if (item.sourceType === 'OBS_SOURCE_TYPE_SCENE') await walk(item.sourceName);
    }
  }
  await walk(name);
}
function validateBackgroundSource(name, profile, inputs) {
  if (!name) return;
  const source = inputs.find(({ inputName }) => inputName === name);
  if (!source) throw new Error('背景に使うOBSソースが見つかりません。既存ソースを選択してください');
  if (!eligibleBackgroundInput(source, profile)) throw new Error('登録済みの観戦映像や標準マップ枠は背景に設定できません。別のOBSソースを選択してください');
}
async function selectBackground({ sourceName }) {
  const expected = session;
  const profile = await activeProfile();
  if (typeof sourceName !== 'string' || sourceName.length > 256) throw new Error('背景ソースを選択してください');
  const { inputs } = await obs.call('GetInputList');
  guard(expected);
  validateBackgroundSource(sourceName, profile, inputs);
  if (backgroundName(profile) !== sourceName || legacyBackground(profile)) {
    profile.backgroundSource = sourceName;
    delete profile.backgroundScene;
    // The current Program keeps its old background until the next prepared bank is taken.
    if (prepared?.type !== 'main') prepared = null;
    await saveProfiles();
    resetMonitors();
  }
  await refreshDesk(true);
  return status();
}
// A shared local-video background must keep playing when the A/B bank is
// inactive or merely in Studio Preview. Never change network/SRT source settings.
async function configureBackgroundMedia(input, expected) {
  if (input?.inputKind !== 'ffmpeg_source') return false;
  const { inputName } = input;
  const { inputSettings } = await obs.call('GetInputSettings', { inputName });
  guard(expected);
  if (inputSettings.is_local_file === false ||
      typeof inputSettings.local_file !== 'string' || !inputSettings.local_file.trim()) return false;
  const desired = { looping: true, restart_on_activate: false, close_when_inactive: false };
  const changes = Object.fromEntries(Object.entries(desired).filter(([key, value]) => inputSettings[key] !== value));
  if (Object.keys(changes).length) {
    await obs.call('SetInputSettings', { inputName, inputSettings: changes, overlay: true });
    guard(expected);
  }
  return true;
}
const runningMediaStates = new Set(['OBS_MEDIA_STATE_PLAYING', 'OBS_MEDIA_STATE_OPENING', 'OBS_MEDIA_STATE_BUFFERING']);
async function ensureBackgroundPlayback(inputName, expected, restart = false) {
  const { mediaState } = await obs.call('GetMediaInputStatus', { inputName });
  guard(expected);
  if (!restart && runningMediaStates.has(mediaState)) return;
  const mediaAction = !restart && mediaState === 'OBS_MEDIA_STATE_PAUSED'
    ? 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY' : 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART';
  await obs.call('TriggerMediaInputAction', { inputName, mediaAction });
  guard(expected);
  // OBS can change media state asynchronously just after a restart.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await obs.call('GetMediaInputStatus', { inputName });
    guard(expected);
    if (runningMediaStates.has(result.mediaState)) return;
    if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 100));
    guard(expected);
  }
  throw new Error('背景動画を再生できません。OBSで動画ファイルが開けるか確認してください');
}
async function restartBackgroundMedia() {
  const expected = session;
  const profile = await activeProfile();
  const name = backgroundName(profile);
  const { inputs } = await obs.call('GetInputList');
  guard(expected);
  if (!name || legacyBackground(profile)) throw new Error('動画のOBSメディアソースを背景として保存してください');
  validateBackgroundSource(name, profile, inputs);
  const input = inputs.find(({ inputName }) => inputName === name);
  if (!(await configureBackgroundMedia(input, expected))) throw new Error('再起動できるのはローカル動画のメディアソースです');
  await ensureBackgroundPlayback(name, expected, true);
  resetMonitors();
  return status();
}

async function backgroundLayer(profile, sceneName, sceneItems, expected) {
  const name = backgroundName(profile);
  profile.backgroundItems ||= {};
  const previous = profile.backgroundItems[sceneName];
  const existing = previous && sceneItems.find((item) => item.sceneItemId === previous.id && item.sourceName === previous.name);
  const commands = [];
  if (existing && previous.name !== name && existing.sceneItemEnabled) {
    commands.push(['SetSceneItemEnabled', { sceneName, sceneItemId: existing.sceneItemId, sceneItemEnabled: false }]);
  }
  if (!name) {
    return { commands, record: null };
  }
  let item = existing?.sourceName === name ? existing : sceneItems.find((item) => item.sourceName === name);
  if (!item) {
    item = await obs.call('CreateSceneItem', { sceneName, sourceName: name, sceneItemEnabled: false });
    guard(expected);
  }
  return { commands, id: item.sceneItemId, record: { id: item.sceneItemId, name } };
}

async function prepareShot(body) {
  const expected = session;
  const profile = await activeProfile();
  guard(expected);
  const layout = Object.hasOwn(layouts, body.layout) ? layouts[body.layout] : null;
  if (!layout || !Array.isArray(body.sources) || body.sources.length !== layout.slots.length) {
    throw new Error('レイアウトと映像を選択してください');
  }
  const mapFit = body.mapFit === 'fit' ? 'fit' : 'fill';
  const assignments = body.sources.flatMap((id, index) => !id && layout.allowEmpty ? []
    : [{ index, source: profile.cameras.find((camera) => camera.id === id) }]);
  const sources = assignments.map(({ source }) => source);
  if (sources.length < (layout.allowEmpty ? 2 : 1) || sources.some((source) => !source) ||
      new Set(sources).size !== sources.length) {
    throw new Error(layout.allowEmpty ? '比較する映像を2つ以上選択してください' : '各枠に異なる登録済みの映像を選択してください');
  }
  const [{ scenes }, { baseWidth, baseHeight }, { inputs }] = await Promise.all([
    obs.call('GetSceneList'), obs.call('GetVideoSettings'), obs.call('GetInputList'),
  ]);
  guard(expected);
  if (sources.some(({ sourceName }) => !inputs.some((input) => input.inputName === sourceName))) {
    throw new Error('登録した映像がOBSにありません。入力設定を確認してください');
  }
  await ensureBanks(profile, scenes, expected);
  if (legacyBackground(profile)) await validateLegacyBackground(backgroundName(profile), profile, expected, scenes);
  else validateBackgroundSource(backgroundName(profile), profile, inputs);
  const live = await idleProgram(expected);
  guard(expected);
  const sceneName = profile.banks.find((bank) => bank !== live);
  prepared = null;
  resetMonitors();

  const { sceneItems } = await obs.call('GetSceneItemList', { sceneName });
  guard(expected);
  const selectedItems = [];
  for (const { sourceName } of sources) {
    const existing = sceneItems.find((item) => item.sourceName === sourceName);
    if (existing) {
      selectedItems.push(existing.sceneItemId);
      continue;
    }
    const created = await obs.call('CreateSceneItem', { sceneName, sourceName, sceneItemEnabled: false });
    guard(expected);
    selectedItems.push(created.sceneItemId);
  }

  const background = await backgroundLayer(profile, sceneName, sceneItems, expected);
  const layoutCommands = [...background.commands];
  let frameId;
  if (layout.mapFirst && background.id === undefined) {
    frameId = await ensureMapFrame(profile, sceneName, sceneItems, expected);
  } else {
    const formerFrame = sceneItems.find((item) => item.sourceName === profile.mapFrameName);
    if (formerFrame?.sceneItemEnabled) {
      layoutCommands.push(['SetSceneItemEnabled', {
        sceneName, sceneItemId: formerFrame.sceneItemId, sceneItemEnabled: false,
      }]);
    }
  }
  for (const item of sceneItems) {
    if (item.sceneItemEnabled && profile.managedNames.includes(item.sourceName) && !selectedItems.includes(item.sceneItemId)) {
      layoutCommands.push(['SetSceneItemEnabled', { sceneName, sceneItemId: item.sceneItemId, sceneItemEnabled: false }]);
    }
  }
  // Move managed camera layers below any overlays added in OBS.
  // Reverse insertion keeps a PiP window above its main input.
  for (const [assignmentIndex, sceneItemId] of Array.from(selectedItems.entries()).reverse()) {
    const { index } = assignments[assignmentIndex];
    const item = { sceneName, sceneItemId };
    let sourceSize;
    if (index === 0 && layout.mapFirst && mapFit === 'fill') {
      const { sceneItemTransform } = await obs.call('GetSceneItemTransform', item);
      guard(expected);
      sourceSize = { width: sceneItemTransform.sourceWidth, height: sceneItemTransform.sourceHeight };
    }
    layoutCommands.push(
      ['SetSceneItemTransform', { ...item, sceneItemTransform: obsTransform(layout.boxes[index], baseWidth, baseHeight, sourceSize) }],
      ['SetSceneItemIndex', { ...item, sceneItemIndex: 0 }],
      ['SetSceneItemEnabled', { ...item, sceneItemEnabled: true }],
    );
  }
  const bottomId = background.id ?? frameId;
  if (bottomId !== undefined) {
    const item = { sceneName, sceneItemId: bottomId };
    layoutCommands.push(
      ['SetSceneItemTransform', { ...item, sceneItemTransform: obsTransform([0, 0, 1920, 1080], baseWidth, baseHeight) }],
      ['SetSceneItemIndex', { ...item, sceneItemIndex: 0 }],
      ['SetSceneItemEnabled', { ...item, sceneItemEnabled: true }],
    );
  }
  const current = await idleProgram(expected);
  guard(expected);
  if (current === sceneName) throw new Error('準備したシーンがOBS側で送出されました。もう一度プレビューしてください');
  await obs.batch(layoutCommands);
  guard(expected);
  await enforceBackgroundBottom(sceneName, background.record, expected, true);
  guard(expected);
  if (background.record) {
    const input = inputs.find(({ inputName }) => inputName === background.record.name);
    if (!legacyBackground(profile) && await configureBackgroundMedia(input, expected)) {
      background.record.localMedia = true;
      await ensureBackgroundPlayback(background.record.name, expected);
    }
    profile.backgroundItems[sceneName] = background.record;
  } else delete profile.backgroundItems[sceneName];
  await saveProfiles();
  guard(expected);
  await previewSceneInObs(sceneName, expected);
  guard(expected);
  if (program === sceneName) throw new Error('OBSで送出先が変わりました。もう一度プレビューしてください');
  prepared = { id: randomUUID(), type: 'match', sceneName, layout: body.layout, mapFit, backgroundSource: backgroundName(profile), labels: sources.map((source) => source.label), sources: body.sources };
  return status();
}

async function prepareMain({ sceneName }) {
  const expected = session;
  const profile = await activeProfile();
  const { scenes } = await obs.call('GetSceneList');
  guard(expected);
  if (typeof sceneName !== 'string' || !scenes.some((item) => item.sceneName === sceneName) ||
      profile.banks.includes(sceneName)) throw new Error('メインのOBSシーンを選択してください');
  const live = await idleProgram(expected);
  if (live === sceneName) throw new Error('このシーンはすでに送出中です');
  await previewSceneInObs(sceneName, expected);
  prepared = { id: randomUUID(), type: 'main', sceneName };
  return status();
}
async function takeShot({ id, sceneName }) {
  const expected = session;
  guard(expected);
  const live = await idleProgram(expected);
  const shot = prepared;
  const target = sceneName || shot?.sceneName;
  const profile = await activeProfile();
  guard(expected);
  if (profile.banks.includes(target) && (profile.backgroundItems?.[target]?.name || '') !== backgroundName(profile)) {
    throw new Error('共通背景が変更されています。試合をプレビューし直してください');
  }
  if (!target || live === target || (id && (!shot || id !== shot.id || shot.sceneName !== target))) {
    throw new Error('先に送出するシーンをプレビューしてください');
  }
  if (profile.banks.includes(target)) {
    const background = profile.backgroundItems?.[target];
    await enforceBackgroundBottom(target, background, expected, true);
    if (background?.localMedia) await ensureBackgroundPlayback(background.name, expected);
  }
  const { studioModeEnabled } = await obs.call('GetStudioModeEnabled');
  guard(expected);
  if (!studioModeEnabled) throw new Error('スタジオモードを有効にしてください');
  const preview = await obs.call('GetCurrentPreviewScene');
  guard(expected);
  if ((preview.sceneName || preview.currentPreviewSceneName) !== target) throw new Error('OBSのプレビューが変わりました。再確認してください');
  await obs.call('TriggerStudioModeTransition');
  guard(expected);
  // Some OBS transitions are asynchronous. Never send a second TAKE while waiting.
  const deadline = Date.now() + 12000;
  do {
    const actual = await refreshProgram();
    guard(expected);
    if (actual === target) {
      if (shot?.sceneName === target) programShot = shot;
      prepared = null;
      invalidateDesk();
      await refreshDesk(true);
      resetMonitors();
      return status();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    guard(expected);
  } while (Date.now() < deadline);
  throw new Error('送出先を確認できませんでした。OBSの画面を確認してください');
}
async function controlObs({ command, value, duration }) {
  const expected = session;
  guard(expected);
  switch (command) {
    case 'studio':
      if (typeof value !== 'boolean') throw new Error('スタジオモードの設定が無効です');
      await obs.call('SetStudioModeEnabled', { studioModeEnabled: value });
      if (!value) prepared = null;
      break;
    case 'transition': {
      const d = await obs.call('GetSceneTransitionList');
      guard(expected);
      if (!d.transitions.some(({ transitionName }) => transitionName === value)) throw new Error('トランジションを選んでください');
      if (duration !== undefined && (!Number.isInteger(duration) || duration < 50 || duration > 20000)) throw new Error('トランジション時間は50〜20000msです');
      await obs.call('SetCurrentSceneTransition', { transitionName: value });
      guard(expected);
      const selected = await obs.call('GetCurrentSceneTransition');
      if (duration !== undefined && !selected.transitionFixed) {
        await obs.call('SetCurrentSceneTransitionDuration', { transitionDuration: duration });
      }
      break;
    }
    case 'startStream': await obs.call('StartStream'); break;
    case 'stopStream': await obs.call('StopStream'); break;
    case 'startRecord': await obs.call('StartRecord'); break;
    case 'stopRecord': await obs.call('StopRecord'); break;
    case 'pauseRecord': await obs.call('PauseRecord'); break;
    case 'resumeRecord': await obs.call('ResumeRecord'); break;
    default: throw new Error('操作を確認してください');
  }
  guard(expected);
  invalidateDesk();
  await refreshDesk(true);
  return status();
}
async function audioControl({ inputName, muted, volumeDb }) {
  const expected = session;
  guard(expected);
  const { inputs } = await obs.call('GetInputList');
  guard(expected);
  if (typeof inputName !== 'string' || !inputs.some((input) => input.inputName === inputName)) throw new Error('音源を選択してください');
  if (muted !== undefined && typeof muted !== 'boolean') throw new Error('ミュート設定を確認してください');
  if (volumeDb !== undefined && (!Number.isFinite(volumeDb) || volumeDb < -100 || volumeDb > 0)) throw new Error('音量は-100〜0dBです');
  // Read first so non-audio inputs fail without changing them.
  await obs.call('GetInputMute', { inputName });
  guard(expected);
  if (muted !== undefined) await obs.call('SetInputMute', { inputName, inputMuted: muted });
  guard(expected);
  if (volumeDb !== undefined) await obs.call('SetInputVolume', { inputName, inputVolumeDb: volumeDb });
  guard(expected);
  const [mute, volume] = await Promise.all([obs.call('GetInputMute', { inputName }), obs.call('GetInputVolume', { inputName })]);
  guard(expected);
  return { inputName, muted: mute.inputMuted, volumeDb: Number.isFinite(volume.inputVolumeDb) ? volume.inputVolumeDb : -100 };
}

const keepSettings = { is_local_file: false, close_when_inactive: false, restart_on_activate: false };
function cleanName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 64 || /[\x00-\x1F\x7F]/.test(name)) throw new Error('1〜64文字の名前を入力してください');
  return name;
}
function srtUrl(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  let url;
  try { url = new URL(input); } catch { throw new Error('srt:// から始まる受信用URLを入力してください'); }
  if (url.protocol !== 'srt:' || !url.hostname || !url.port || input.length > 4096 || /[\x00-\x20\x7F]/.test(input)) {
    throw new Error('ホストとポートを含むSRTの受信用URLを入力してください');
  }
  return input;
}
async function registerCamera(body) {
  const expected = session;
  const profile = await activeProfile();
  guard(expected);
  if (profile.cameras.length >= 6) throw new Error('登録できる映像は6件までです');
  const label = cleanName(body.label);
  const sourceName = cleanName(body.sourceName);
  if (sourceName === profile.mapFrameName) throw new Error('別のOBSソースを選んでください');
  if (sourceName === backgroundName(profile)) throw new Error('このOBSソースは共通背景に設定されています。別の映像ソースを選んでください');
  if (profile.cameras.some((camera) => camera.sourceName === sourceName)) throw new Error('このOBSソースは登録済みです');
  const { inputs } = await obs.call('GetInputList');
  guard(expected);
  const existing = inputs.find((input) => input.inputName === sourceName);
  if (body.mode === 'srt') {
    const input = srtUrl(body.url);
    if (existing) throw new Error('同じ名前のOBSソースがあります。既存の入力から選ぶか、別の名前を入力してください');
    const [{ scenes }, { groups }] = await Promise.all([obs.call('GetSceneList'), obs.call('GetGroupList')]);
    guard(expected);
    if (scenes.some(({ sceneName }) => sceneName === sourceName) || groups.includes(sourceName)) throw new Error('同じ名前のOBSシーンまたはグループがあります。別のソース名を入力してください');
    await ensureBanks(profile, scenes, expected, sourceName);
    const live = await idleProgram(expected);
    guard(expected);
    const sceneName = profile.banks.find((bank) => bank !== live);
    await obs.call('CreateInput', {
      sceneName, inputName: sourceName, inputKind: 'ffmpeg_source',
      inputSettings: { ...keepSettings, input, hw_decode: body.hardware === true },
      sceneItemEnabled: false,
    });
    guard(expected);
  } else if (body.mode === 'existing') {
    if (!existing) throw new Error('OBSの既存ソースを選択してください');
    if (body.keep === true && existing.inputKind === 'ffmpeg_source') {
      const result = await obs.call('GetInputSettings', { inputName: sourceName });
      guard(expected);
      const settings = result.inputSettings;
      if (typeof settings.input === 'string' && settings.input.toLowerCase().startsWith('srt://') &&
          (settings.close_when_inactive === true || settings.restart_on_activate !== false)) {
        await obs.call('SetInputSettings', { inputName: sourceName, inputSettings: keepSettings, overlay: true });
        guard(expected);
      }
    }
  } else {
    throw new Error('入力の種類を選択してください');
  }
  const camera = { id: randomUUID(), label, sourceName };
  profile.cameras.push(camera);
  invalidateDesk();
  if (!profile.managedNames.includes(sourceName)) profile.managedNames.push(sourceName);
  await saveProfiles();
  guard(expected);
  return status();
}
async function unregisterCamera(id) {
  const expected = session;
  const profile = await activeProfile();
  guard(expected);
  profile.cameras = profile.cameras.filter((camera) => camera.id !== id);
  if (prepared?.sources.includes(id)) {
    prepared = null;
    resetMonitors();
  }
  await saveProfiles();
  guard(expected);
  return status();
}

async function monitors() {
  if (!obs.ready || switchingCollection) return {};
  const expected = session;
  const names = [program, desk.previewScene || ''];
  const previewId = prepared?.sceneName === names[1] ? prepared.id : names[1];
  const key = JSON.stringify([expected, names, previewId]);
  if (screenshots.key === key && (screenshots.pending || Date.now() - screenshots.time < 1250)) return screenshots.task;
  const task = Promise.all(names.map(async (sourceName) => {
    if (!sourceName || switchingCollection) return null;
    try {
      const reply = await obs.call('GetSourceScreenshot', { sourceName, imageFormat: 'jpeg', imageWidth: 480, imageCompressionQuality: 65 });
      return /^data:image\/jpe?g;base64,[A-Za-z0-9+/=]+$/.test(reply.imageData) ? reply.imageData.replace('data:image/jpg;', 'data:image/jpeg;') : null;
    } catch {
      return null;
    }
  })).then(([live, preview]) => expected === session ? {
    programScene: names[0], previewId, live, preview,
  } : {});
  screenshots = { key, task, time: Date.now(), pending: true };
  task.finally(() => { if (screenshots.task === task) screenshots.pending = false; });
  return task;
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw new Error('入力が大きすぎます');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
async function establishObs(number, password) {
  try {
    await obs.connect(number, password);
    await activeProfile();
    await refreshProgram();
    await refreshDesk(true);
    queueAllBackgroundChecks();
  } catch (error) {
    obs.disconnect();
    throw error;
  }
}
const actions = new Map([
  ['/api/connect', async ({ obsPort, password }) => {
    const number = Number(obsPort);
    if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('有効なOBSポートを入力してください');
    if (remoteObs && number !== defaultObsPort) throw new Error('EC2のOBS接続ポートを確認してください');
    if (typeof password !== 'string' || password.length > 1024) throw new Error('OBSパスワードを確認してください');
    stopReconnect();
    await establishObs(number, password);
    if (remoteObs) reconnectPlan = { port: number, password };
    return status();
  }],
  ['/api/disconnect', () => {
    stopReconnect();
    obs.disconnect();
    return status();
  }],
  ['/api/camera', registerCamera],
  ['/api/ocs-token', () => ({ token: caster.publisherToken() })],
  ['/api/ocs-rotate', async () => { await caster.rotate(); return status(); }],
  ['/api/ocs-config', async ({ iceServers }) => { await caster.setIce(iceServers); return status(); }],
  ['/api/ocs-projector', async () => {
    const expected = session;
    guard(expected);
    await obs.call('OpenVideoMixProjector', { videoMixType: 'OBS_WEBSOCKET_VIDEO_MIX_TYPE_PROGRAM', monitorIndex: -1 });
    return status();
  }],
  ['/api/unregister', ({ id }) => unregisterCamera(id)],
  ['/api/preview', prepareShot],
  ['/api/take', takeShot],
  ['/api/main-preview', prepareMain],
  ['/api/background', selectBackground],
  ['/api/background-restart', restartBackgroundMedia],
  ['/api/obs-control', controlObs],
  ['/api/audio', audioControl],
  ['/api/sync', async ({ changes }) => {
    const expected = session;
    const { cameras } = await activeProfile();
    await applySync(obs, cameras, changes, () => guard(expected));
    resetMonitors();
    return syncInfo(obs, cameras, () => guard(expected));
  }],
]);
const assets = new Map(await Promise.all([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/layouts.mjs', ['layouts.mjs', 'text/javascript']],
  ['/sync-values.mjs', ['sync-values.mjs', 'text/javascript']],
  ['/map-frame.png', ['map-frame.png', 'image/png']],
  ['/ocs-publisher.mjs', ['ocs-publisher.mjs', 'text/javascript']],
  ['/ocs/watch', ['ocs-watch.html', 'text/html']],
  ['/ocs/watch.js', ['ocs-watch.js', 'text/javascript']],
  ['/ocs/watch.css', ['ocs-watch.css', 'text/css']],
].map(async ([path, [file, mime]]) => [path, { mime, file: await readFile(new URL(`./public/${file}`, import.meta.url)) }])));
const server = http.createServer(async (request, response) => {
  const reply = (code, data) => {
    response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(data));
  };
  const path = request.url.split('?')[0];
  const requestOrigin = allowedOrigins.get(request.headers.host);
  if (!requestOrigin) {
    reply(403, { error: '設定された操作パネルのURLから開いてください' });
    return;
  }
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  const wsOrigin = requestOrigin.replace(/^http/, 'ws');
  response.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' ${wsOrigin}; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`);
  try {
    if (path === '/ocs/signal' && request.method === 'GET') {
      reply(426, { error: 'OCS WebSocket接続が必要です' });
      return;
    }
    if (request.method === 'GET' && assets.has(path)) {
      const { mime, file } = assets.get(path);
      response.writeHead(200, { 'Content-Type': mime.startsWith('text/') ? `${mime}; charset=utf-8` : mime });
      response.end(file);
      return;
    }
    if (request.headers['x-egk-switcher'] !== '1' || (request.headers.origin && request.headers.origin !== requestOrigin)) {
      reply(403, { error: '操作パネルから開いてください' });
      return;
    }
    if (request.method === 'GET') {
      if (path === '/api/state') {
        if (obs.ready && !switchingCollection) {
          if (!program) await refreshProgram();
          await refreshDesk();
        }
        reply(200, status());
        return;
      }
      if (path === '/api/ocs-settings') { reply(200, caster.settings()); return; }
      if (path === '/api/inputs') {
        available();
        const expected = session;
        const { inputs } = await obs.call('GetInputList');
        guard(expected);
        const frameName = profiles.get(collection)?.mapFrameName;
        reply(200, { inputs: inputs.filter(({ inputName }) => inputName !== frameName)
          .map(({ inputName, inputKind }) => ({ inputName, inputKind })) });
        return;
      }
      if (path === '/api/sync') {
        const expected = session;
        const { cameras } = await activeProfile();
        reply(200, await syncInfo(obs, cameras, () => guard(expected)));
        return;
      }
      if (path === '/api/monitors') {
        reply(200, await monitors());
        return;
      }
    }
    if (request.method === 'POST' && actions.has(path)) {
      if (request.headers.origin !== requestOrigin || !request.headers['content-type']?.startsWith('application/json')) {
        reply(403, { error: '操作パネルから実行してください' });
        return;
      }
      const body = await readBody(request);
      const action = actions.get(path);
      const operation = pendingWrite.then(() => action(body));
      pendingWrite = operation.catch(() => {});
      reply(200, await operation);
      return;
    }
    reply(404, { error: 'ページが見つかりません' });
  } catch (error) {
    reply(400, { error: error instanceof SyntaxError ? '入力形式を確認してください' : error.message });
  }
});
caster.attach(server);
server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? `ポート ${port} は使用中です。 ${origin} を開いてください。` : error.message);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  console.log(`EGK SRT Switcher: ${origin}`);
  if (process.platform === 'win32' && process.argv.includes('--open')) {
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', origin + '/'], (error) => {
      if (error) console.log(`ブラウザで ${origin} を開いてください。`);
    });
  }
});

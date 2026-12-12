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
const blankProfile = () => ({ cameras: [], banks: [], managedNames: [] });
const obs = new ObsConnection();
let collection = '';
let switchingCollection = false;
let session = 0;
let program = '';
let prepared = null;
let programShot = null;
let pendingWrite = Promise.resolve();
let screenshots = { key: '', task: null, time: 0 };
let reconnectPlan = null;
let reconnectTimer;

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
obs.onDisconnect = () => {
  session += 1;
  collection = '';
  switchingCollection = false;
  program = '';
  programShot = null;
  prepared = null;
  resetMonitors();
  tryReconnect();
};
obs.onEvent = (event, data) => {
  if (event === 'CurrentSceneCollectionChanging' || event === 'CurrentSceneCollectionChanged') {
    session += 1;
    switchingCollection = event === 'CurrentSceneCollectionChanging';
    collection = switchingCollection ? '' : data.sceneCollectionName;
    program = '';
    programShot = null;
    prepared = null;
    resetMonitors();
  }
  if (event === 'CurrentProgramSceneChanged' && !switchingCollection) setProgram(data.sceneName);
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
    cameras: profile?.cameras ?? [],
  };
}

async function ensureBanks(profile, sceneList, expected) {
  const reserved = new Set(sceneList.map(({ sceneName }) => sceneName));
  const { inputs } = await obs.call('GetInputList');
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
  const [{ inputs }, { scenes }] = await Promise.all([obs.call('GetInputList'), obs.call('GetSceneList')]);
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
    ...inputs.map((item) => item.inputName), ...scenes.map((item) => item.sceneName),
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

  const layoutCommands = [];
  let frameId;
  if (layout.mapFirst) {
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
    if (index === 0 && frameId !== undefined && mapFit === 'fill') {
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
  if (frameId !== undefined) {
    const item = { sceneName, sceneItemId: frameId };
    layoutCommands.push(
      ['SetSceneItemTransform', { ...item, sceneItemTransform: obsTransform([0, 0, 1920, 1080], baseWidth, baseHeight) }],
      ['SetSceneItemIndex', { ...item, sceneItemIndex: 0 }],
      ['SetSceneItemEnabled', { ...item, sceneItemEnabled: true }],
    );
  }
  const { studioModeEnabled } = await obs.call('GetStudioModeEnabled');
  const current = await idleProgram(expected);
  guard(expected);
  if (current === sceneName) throw new Error('準備したシーンがOBS側で送出されました。もう一度プレビューしてください');
  await obs.batch(layoutCommands);
  guard(expected);
  if (studioModeEnabled) await obs.call('SetCurrentPreviewScene', { sceneName });
  guard(expected);
  if (program === sceneName) throw new Error('OBSで送出先が変わりました。もう一度プレビューしてください');
  prepared = { id: randomUUID(), sceneName, layout: body.layout, mapFit, labels: sources.map((source) => source.label), sources: body.sources };
  return status();
}

async function takeShot(id) {
  const expected = session;
  guard(expected);
  const shot = prepared;
  if (!shot || id !== shot.id) throw new Error('先にこの配置をプレビューに反映してください');
  const live = await idleProgram(expected);
  guard(expected);
  if (prepared !== shot || live === shot.sceneName) throw new Error('プレビューが変わりました。もう一度準備してください');
  await obs.call('SetCurrentProgramScene', { sceneName: shot.sceneName });
  guard(expected);
  const confirmed = await refreshProgram();
  if (confirmed !== shot.sceneName) throw new Error('OBSの送出先を確認できませんでした');
  return status();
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
  if (profile.cameras.some((camera) => camera.sourceName === sourceName)) throw new Error('このOBSソースは登録済みです');
  const { inputs } = await obs.call('GetInputList');
  guard(expected);
  const existing = inputs.find((input) => input.inputName === sourceName);
  if (body.mode === 'srt') {
    const input = srtUrl(body.url);
    if (existing) throw new Error('同じ名前のOBSソースがあります。既存の入力から選ぶか、別の名前を入力してください');
    const { scenes } = await obs.call('GetSceneList');
    guard(expected);
    await ensureBanks(profile, scenes, expected);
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
  const names = [program, prepared?.sceneName ?? ''];
  const previewId = prepared?.id;
  const key = JSON.stringify([expected, names, previewId]);
  if (screenshots.key === key && Date.now() - screenshots.time < 1250) return screenshots.task;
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
  screenshots = { key, task, time: Date.now() };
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
  ['/api/unregister', ({ id }) => unregisterCamera(id)],
  ['/api/preview', prepareShot],
  ['/api/take', ({ id }) => takeShot(id)],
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
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  try {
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
        if (obs.ready && !switchingCollection && !program) await refreshProgram();
        reply(200, status());
        return;
      }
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

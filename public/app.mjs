import { layouts } from './layouts.mjs';
import { delaysForFrames, maxDelayMs } from './sync-values.mjs';
import { CasterPublisher } from './ocs-publisher.mjs';

const el = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';
let state = { connected: false, collection: '', cameras: [] };
let draft = { layout: 'single', sources: [], mapFit: 'fill' };
let busy = false;
let revision = 0;
let connectionModeInitialized = false;
let cameraToRemove = '';
let page = 'main';
let mainSelection = '';
let transitionDirty = false;
let backgroundDirty = false;
let audioState = null;
let audioLoading = false;
let casterLocal = {active:false,starting:false,text:'停止中',stream:null,audio:false,connected:0};
let casterSettings = null;
let casterSettingsLoading = false;
const publisher = new CasterPublisher(() => api('ocs-token',{}), (next) => {
  casterLocal = next;
  renderCaster();
});
const desk = () => state.desk || {};
const mainScenes = () => (desk().scenes || []).filter((name) => !(state.banks || []).includes(name));
const actualPreviewKey = () => state.prepared && state.prepared.sceneName === desk().previewScene ? state.prepared.id : (desk().previewScene || '');
function selectOptions(select, values, placeholder) {
  const key = JSON.stringify([values, placeholder]);
  if (select.dataset.options === key) return;
  const old = select.value;
  const options = placeholder !== undefined ? [new Option(placeholder, '')] : [];
  for (const value of values) options.push(new Option(value, value));
  select.replaceChildren(...options);
  if (values.includes(old)) select.value = old;
  select.dataset.options = key;
}
function setPage(value) {
  page = value;
  el('nav-main').setAttribute('aria-pressed', String(page === 'main'));
  el('nav-match').setAttribute('aria-pressed', String(page === 'match'));
  el('nav-ocs').setAttribute('aria-pressed', String(page === 'ocs'));
  el('main-page').hidden = page !== 'main';
  el('match-page').hidden = page !== 'match';
  el('ocs-page').hidden = page !== 'ocs';
  el('ocs-sidebar').hidden = page !== 'ocs';
  el('main-monitors').hidden = page === 'ocs';
  el('desk-controls').hidden = page === 'ocs';
  el('main-sidebar').hidden = page !== 'main';
  el('match-sidebar').hidden = page !== 'match';
  renderDesk();
  renderMonitors();
  renderButtons();
  if (page === 'main' && state.connected) refreshAudioList();
  if (page === 'ocs') loadCasterSettings();
}
el('nav-main').addEventListener('click', () => setPage('main'));
el('nav-match').addEventListener('click', () => setPage('match'));
el('nav-ocs').addEventListener('click', () => setPage('ocs'));
function renderDesk() {
  const d = desk();
  const names = mainScenes();
  if (!names.includes(mainSelection)) mainSelection = names.includes(d.previewScene) ? d.previewScene : (names[0] || '');
  const list = el('main-scenes');
  const key = JSON.stringify([names, state.program, d.previewScene, mainSelection]);
  if (list.dataset.key !== key) {
    const buttons = names.map((name) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'scene-button';
      button.classList.toggle('on-program', state.program === name);
      button.classList.toggle('on-preview', d.previewScene === name);
      button.setAttribute('aria-pressed', String(mainSelection === name));
      const label = document.createElement('span');
      label.textContent = name;
      const tag = document.createElement('small');
      tag.textContent = state.program === name ? 'PROGRAM' : d.previewScene === name ? 'PREVIEW' : 'SCENE';
      button.append(label, tag);
      button.addEventListener('click', () => { mainSelection = name; renderDesk(); renderButtons(); });
      return button;
    });
    if (!buttons.length) {
      const empty = document.createElement('p');
      empty.className = 'help';
      empty.textContent = state.connected ? 'OBSシーンがありません' : 'OBSに接続するとシーンが表示されます';
      buttons.push(empty);
    }
    list.replaceChildren(...buttons);
    list.dataset.key = key;
  }
  el('main-scene-count').textContent = names.length + ' シーン';
  const transition = el('transition-select');
  selectOptions(transition, d.transitions || []);
  if (!transitionDirty || !(d.transitions || []).includes(transition.value)) {
    transition.value = d.transitionName || '';
    el('transition-duration').value = d.transitionDuration || 300;
    transitionDirty = false;
  }
  const background = el('background-source');
  const saved = state.backgroundSource || '';
  const backgrounds = [...(state.backgroundSources || [])];
  const missingSaved = saved && !backgrounds.includes(saved);
  if (missingSaved) backgrounds.push(saved);
  selectOptions(background, backgrounds, 'なし / 標準マップ枠');
  if (saved) {
    const option = Array.from(background.options).find((entry) => entry.value === saved);
    if (option) {
      option.textContent = missingSaved ? saved + (state.backgroundLegacy ? '（従来のシーン背景）' : '（現在見つからないソース）') : saved;
      option.disabled = !!missingSaved;
    }
  }
  if (!backgroundDirty) background.value = saved;
  el('background-help').textContent = state.backgroundLegacy
    ? '以前のシーン背景を維持しています。新しいOBSソースを選んで保存すると切り替わります。'
    : '既存ソースを全レイアウトの最背面に配置。次のプレビューから適用します。';
  el('studio-toggle').textContent = d.studioModeEnabled ? 'スタジオモード ON' : 'スタジオモード OFF';
  el('studio-toggle').setAttribute('aria-pressed', String(!!d.studioModeEnabled));
  el('stream-status').textContent = d.streaming ? 'LIVE' : 'OFFLINE';
  el('stream-status').classList.toggle('active', !!d.streaming);
  el('stream-toggle').textContent = d.streaming ? '配信停止' : '配信開始';
  el('record-status').textContent = d.recording ? (d.recordPaused ? 'PAUSED' : 'REC') : 'STOP';
  el('record-status').classList.toggle('active', !!d.recording);
  el('record-toggle').textContent = d.recording ? '録画停止' : '録画開始';
  el('record-pause').textContent = d.recordPaused ? '録画再開' : '一時停止';
}

function renderCaster() {
  const remote = state.caster || {};
  const local = casterLocal;
  const sharing = local.active || local.starting;
  const anotherPublisher = remote.online && !sharing;
  el('ocs-count').textContent = (remote.viewers || 0) + ' / ' + (remote.maxViewers || 6) + ' VIEWERS';
  el('ocs-viewer-status').textContent = (remote.viewers || 0) + ' / ' + (remote.maxViewers || 6) + ' 視聴者・映像接続 ' + (remote.connectedViewers || 0);
  el('ocs-server-state').textContent = remote.online ? '● ONLINE' : '○ OFFLINE';
  el('ocs-server-state').classList.toggle('online',!!remote.online);
  el('ocs-local-state').textContent = anotherPublisher ? '別の配信PCが共有中' : local.text;
  el('ocs-local-state').classList.toggle('online',local.active);
  el('ocs-projector').disabled = !state.connected || !!state.switchingCollection || busy;
  el('ocs-start').disabled = sharing || anotherPublisher || busy || !remote.publicUrl;
  el('ocs-stop').disabled = !sharing;
  el('ocs-quality').disabled = sharing;
  el('ocs-audio').disabled = sharing;
  el('ocs-audio-status').textContent = local.stream ? (local.audio ? '音声：取得済み' : '音声：取得なし（映像のみ）') : '音声：未取得';
  const preview = el('ocs-preview-video');
  if (preview.srcObject !== local.stream) {
    preview.srcObject = local.stream;
    if (local.stream) preview.play().catch(()=>{});
  }
  preview.hidden = !local.stream;
  el('ocs-preview-empty').hidden = !!local.stream;
  const link = casterSettings?.watchUrl || '';
  if (el('ocs-link').value !== link) el('ocs-link').value = link;
  for (const id of ['ocs-copy','ocs-open','ocs-rotate']) el(id).disabled = !link || busy || casterSettingsLoading;
  el('ocs-config-open').disabled = busy || casterSettingsLoading;
}
async function loadCasterSettings(){
  if(casterSettingsLoading)return;
  casterSettingsLoading=true;renderCaster();
  try{
    casterSettings=await api('ocs-settings');
    el('ocs-link-note').textContent = casterSettings.watchUrl.startsWith('https://') ? 'このリンクを実況・解説者へ共有してください。' : 'このリンクはローカル用です。外部視聴にはHTTPS公開設定が必要です。';
  }catch(error){el('ocs-link-note').textContent=error.message;}
  finally{casterSettingsLoading=false;renderCaster();}
}
el('ocs-projector').addEventListener('click',()=>run('ocs-projector',{}, {success:'OBSのPROGRAMプロジェクターを開きました。配信PCで画面共有を開始してください'}));
el('ocs-start').addEventListener('click',async()=>{
  try{await publisher.start(el('ocs-quality').value,el('ocs-audio').checked);}
  catch(error){if(error.name!=='NotAllowedError')note(error.message,true);}
});
el('ocs-stop').addEventListener('click',()=>publisher.stop('共有を終了しました'));
el('ocs-copy').addEventListener('click',async()=>{
  const field=el('ocs-link');
  try{await navigator.clipboard.writeText(field.value);el('ocs-link-note').textContent='視聴リンクをコピーしました';}
  catch{field.focus();field.select();el('ocs-link-note').textContent='選択したリンクをコピーしてください';}
});
el('ocs-open').addEventListener('click',()=>{if(casterSettings?.watchUrl)window.open(casterSettings.watchUrl,'_blank','noopener,noreferrer');});
el('ocs-rotate').addEventListener('click',async()=>{
  if(!confirm('視聴リンクを再発行しますか？ 古いリンクは無効になり、視聴中の実況者は切断されます。'))return;
  if(await run('ocs-rotate',{}, {success:'視聴リンクを再発行しました'})){casterSettings=null;await loadCasterSettings();}
});
el('ocs-config-open').addEventListener('click',async()=>{
  await loadCasterSettings();
  if(!casterSettings)return;
  el('ocs-ice').value=JSON.stringify(casterSettings.iceServers,null,2);
  el('ocs-config-error').textContent='';el('ocs-config-dialog').showModal();
});
el('ocs-config-form').addEventListener('submit',async(event)=>{
  event.preventDefault();let iceServers;
  try{iceServers=JSON.parse(el('ocs-ice').value);}catch{el('ocs-config-error').textContent='JSONの形式を確認してください';return;}
  if(await run('ocs-config',{iceServers},{success:'ICE設定を保存しました。共有を終了して再開してください',errorTarget:el('ocs-config-error'),dialog:el('ocs-config-dialog')}))await loadCasterSettings();
});
el('ocs-config-dialog').addEventListener('close',()=>{el('ocs-ice').value='';});
window.addEventListener('beforeunload',()=>publisher.stop());

async function api(path, data) {
  const options = { headers: { 'X-EGK-Switcher': '1' } };
  if (data !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(data);
  }
  const response = await fetch('/api/' + path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
function note(text = '', error = false) {
  el('message').textContent = text;
  el('message').classList.toggle('error', error);
}
function savedDraft() {
  try {
    const saved = JSON.parse(localStorage.getItem('egk:draft:' + state.collection));
    if (saved && Object.hasOwn(layouts, saved.layout) && Array.isArray(saved.sources)) {
      return { ...saved, mapFit: saved.mapFit === 'fit' ? 'fit' : 'fill' };
    }
  } catch {}
  return { layout: 'single', sources: [], mapFit: 'fill' };
}
function fillSlots() {
  const cameras = state.cameras.map((camera) => camera.id);
  const count = layouts[draft.layout].slots.length;
  const selected = draft.sources.slice(0, count).map((id) => cameras.includes(id) ? id : '');
  const mapCamera = state.cameras.find(({ label, sourceName }) => /マップ|map/i.test(label + ' ' + sourceName));
  if (layouts[draft.layout].mapFirst && !selected[0] && mapCamera) {
    const existingSlot = selected.indexOf(mapCamera.id);
    if (existingSlot !== -1) selected[existingSlot] = '';
    selected[0] = mapCamera.id;
  }
  const used = new Set(selected);
  draft.sources = Array.from({ length: count }, (_, index) => {
    if (selected[index]) return selected[index];
    const unused = cameras.find((id) => !used.has(id));
    if (unused) used.add(unused);
    return unused ?? '';
  });
}
function edit(layout, sources) {
  draft = { ...draft, layout, sources };
  fillSlots();
  if (state.collection) {
    try { localStorage.setItem('egk:draft:' + state.collection, JSON.stringify(draft)); } catch {}
  }
  renderEditor();
}
function renderButtons() {
  const ready = state.connected && !state.switchingCollection && !busy;
  el('open-input').disabled = !ready || state.cameras.length >= 6;
  el('open-sync').disabled = !ready || !state.cameras.length;
  const selected = draft.sources.filter(Boolean);
  const layout = layouts[draft.layout];
  const complete = layout.allowEmpty ? selected.length >= 2 : selected.length === layout.slots.length;
  el('prepare').disabled = !ready || !complete || new Set(selected).size !== selected.length;
  const d = desk();
  const staleBackground = (state.banks || []).includes(d.previewScene) &&
    ((state.bankBackgrounds || {})[d.previewScene] || '') !== (state.backgroundSource || '');
  el('take').disabled = !ready || !d.studioModeEnabled || !d.previewScene || d.previewScene === state.program || staleBackground;
  el('take').title = staleBackground ? '共通背景が変更されています。試合をプレビューし直してください' : '';
  el('main-prepare').disabled = !ready || !mainSelection || mainSelection === state.program;
  el('transition-select').disabled = !ready || !d.transitions?.length;
  el('transition-duration').disabled = !ready || (!transitionDirty && d.transitionFixed);
  el('apply-transition').disabled = !ready || !el('transition-select').value;
  el('studio-toggle').disabled = !ready;
  el('background-source').disabled = !ready;
  el('apply-background').disabled = !ready || el('background-source').value === (state.backgroundSource || '');
  const mediaBackground = !state.backgroundLegacy && (d.inputs || []).some(({ inputName, inputKind }) =>
    inputName === state.backgroundSource && inputKind === 'ffmpeg_source');
  el('background-restart').hidden = !mediaBackground;
  el('background-restart').disabled = !ready || !mediaBackground || el('background-source').value !== state.backgroundSource;
  el('stream-toggle').disabled = !ready;
  el('record-toggle').disabled = !ready;
  el('record-pause').disabled = !ready || !d.recording;
  el('audio-refresh').disabled = !ready || audioLoading;
  el('audio-source').disabled = !ready || audioLoading;
  for (const id of ['audio-volume', 'audio-mute', 'audio-apply']) el(id).disabled = !ready || audioLoading || !audioState;
  for (const button of el('main-scenes').querySelectorAll('button')) button.disabled = !ready;
  renderCaster();
  el('disconnect').disabled = (!state.connected && !state.reconnecting) || busy;
}
function svgNode(tag, attrs) {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}
function layoutDiagram(id, labeled = false) {
  const layout = layouts[id];
  const svg = svgNode('svg', { viewBox: '0 0 1920 1080', 'aria-hidden': 'true' });
  if (!labeled) svg.classList.add('diagram');
  for (const [index, [x, y, width, height]] of layout.boxes.entries()) {
    const camera = labeled && state.cameras.find((item) => item.id === draft.sources[index]);
    const rect = svgNode('rect', { x: x + 4, y: y + 4, width: width - 8, height: height - 8 });
    rect.classList.add('plan-box');
    if (camera) rect.classList.add('assigned');
    svg.append(rect);
    if (!labeled) continue;
    const label = svgNode('text', { x: x + width / 2, y: y + height / 2 });
    label.classList.add('plan-label');
    const title = camera?.label ?? layout.slots[index];
    const limit = Math.max(6, Math.floor(width / 53) - 1);
    label.textContent = title.length > limit ? title.slice(0, limit - 1) + '…' : title;
    svg.append(label);
  }
  return svg;
}
function changeLayout(layout) {
  if (layout === 'compare') {
    edit(layout, state.cameras.map(({ id }) => id));
    return;
  }
  const current = layouts[draft.layout];
  const next = layouts[layout];
  let sources = draft.sources;
  if (next.mapFirst && !current.mapFirst) {
    const knownMap = state.cameras.find(({ label, sourceName }) => /マップ|map/i.test(label + ' ' + sourceName));
    const lastMap = draft.layout === 'map' ? sources[1] : undefined;
    const mapId = lastMap || knownMap?.id;
    sources = ['', ...sources.filter((id) => id && id !== mapId)];
    if (mapId) sources[0] = mapId;
  } else if (!next.mapFirst && current.mapFirst) {
    sources = layout === 'map' ? [sources[1], sources[0]] : sources.slice(1);
  }
  edit(layout, sources);
}
el('map-view').addEventListener('change', (event) => {
  draft.mapFit = event.target.value;
  edit(draft.layout, draft.sources);
});
const layoutButtons = new Map();
for (const [id, layout] of Object.entries(layouts)) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'layout';
  button.append(layoutDiagram(id), layout.name);
  button.addEventListener('click', () => changeLayout(id));
  el('layout-list').append(button);
  layoutButtons.set(id, button);
}
function renderEditor() {
  for (const [id, button] of layoutButtons) button.setAttribute('aria-pressed', String(id === draft.layout));
  const slots = layouts[draft.layout].slots.map((slot, index) => {
    const label = document.createElement('label');
    const select = document.createElement('select');
    const placeholder = new Option('映像を選択', '');
    placeholder.disabled = true;
    select.append(placeholder);
    for (const camera of state.cameras) select.append(new Option(camera.label, camera.id));
    select.value = draft.sources[index] ?? '';
    select.addEventListener('change', () => {
      const sources = [...draft.sources];
      const previousSlot = sources.indexOf(select.value);
      if (previousSlot !== -1 && previousSlot !== index) sources[previousSlot] = sources[index];
      sources[index] = select.value;
      edit(draft.layout, sources);
      el('slots').querySelectorAll('select')[index].focus();
    });
    label.append(slot, select);
    return label;
  });
  el('slots').replaceChildren(...slots);
  el('map-fit').hidden = !layouts[draft.layout].mapFirst;
  el('map-view').value = draft.mapFit;
  el('preview-plan').replaceChildren(layoutDiagram(draft.layout, true));
  renderMonitors();
  renderButtons();
}
function renderCameras() {
  const buttons = state.cameras.map((camera, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'camera';
    const code = document.createElement('span');
    code.className = 'camera-code';
    code.textContent = String(index + 1).padStart(2, '0');
    const text = document.createElement('span');
    text.className = 'camera-text';
    const label = document.createElement('span');
    label.textContent = camera.label;
    const source = document.createElement('small');
    source.textContent = camera.sourceName;
    text.append(label, source);
    button.append(code, text);
    button.addEventListener('click', () => {
      cameraToRemove = camera.id;
      el('camera-label').textContent = camera.label + ' / ' + camera.sourceName;
      el('camera-error').textContent = '';
      el('camera-dialog').showModal();
    });
    return button;
  });
  if (!buttons.length) {
    const empty = document.createElement('p');
    empty.textContent = state.connected ? '登録されている映像はありません' : 'OBSに接続して映像を登録';
    buttons.push(empty);
  }
  el('input-count').textContent = state.cameras.length + ' / 6';
  el('camera-list').replaceChildren(...buttons);
}
function clearImage(img) {
  img.hidden = true;
  img.removeAttribute('src');
  delete img.dataset.key;
}
function renderMonitors() {
  const live = el('live-image');
  const preview = el('preview-image');
  const d = desk();
  const key = actualPreviewKey();
  if (!state.program || live.dataset.key !== state.program) clearImage(live);
  if (!key || preview.dataset.key !== key) clearImage(preview);
  el('program-label').textContent = layouts[state.programShot?.layout]?.name || state.program || '送出画面';
  const preparedLabel = layouts[state.prepared?.layout]?.name;
  el('preview-label').textContent = d.previewScene
    ? (preparedLabel ? preparedLabel + ' / ' : '') + d.previewScene
    : 'OBSプレビュー未設定';
  el('preview-image').hidden = !key || !preview.hasAttribute('src');
  el('preview-plan').hidden = page !== 'match' || !!d.previewScene;
  el('preview-empty').hidden = !preview.hidden || !el('preview-plan').hidden;
  el('preview-empty').textContent = d.previewScene ? 'プレビュー画像を取得中' : 'プレビューに反映すると表示';
  el('live-empty').hidden = !live.hidden;
  el('live-empty').textContent = state.connected ? '送出画面を取得中' : 'OBSに接続すると表示';
}
function storeState(next) {
  const changed = state.collection !== next.collection;
  const reconnected = state.connected !== next.connected;
  const cameraChange = JSON.stringify(state.cameras) !== JSON.stringify(next.cameras) || state.connected !== next.connected;
  state = next;
  if (!connectionModeInitialized && Number.isInteger(state.defaultObsPort)) {
    const port = el('connect-form').elements.port;
    port.value = state.defaultObsPort;
    port.readOnly = state.remoteObs;
    if (state.remoteObs) {
      el('connect-help').textContent = 'EC2接続用ポートです。配信PCでConnect-EC2.cmdを起動し、OBSのパスワードを入力してください。';
    }
    connectionModeInitialized = true;
  }
  const badge = el('connection-state');
  badge.lastChild.textContent = state.switchingCollection ? 'OBS 切り替え中' : state.connected ? 'OBS 接続済み' : state.reconnecting ? 'OBS 再接続中' : 'OBS 未接続';
  badge.classList.toggle('connected', state.connected && !state.switchingCollection);
  if (changed) { draft = savedDraft(); mainSelection = ''; transitionDirty = false; backgroundDirty = false; }
  if (changed || reconnected) {
    audioState = null;
    clearAudio();
    selectOptions(el('audio-source'), [], '音源を選択');
    if (next.connected && page === 'main') refreshAudioList();
  }
  renderDesk();
  if (changed || cameraChange) {
    fillSlots();
    renderCameras();
    renderEditor();
  } else {
    renderMonitors();
    renderButtons();
  }
}

async function run(action, data, { errorTarget, success, dialog } = {}) {
  if (busy) return;
  busy = true;
  revision += 1;
  renderButtons();
  if (errorTarget) errorTarget.textContent = '';
  else note();
  const submit = dialog?.querySelector('button[type=submit]');
  if (submit) submit.disabled = true;
  try {
    storeState(await api(action, data));
    if (dialog) dialog.close();
    if (success) note(success);
    return true;
  } catch (error) {
    if (errorTarget) errorTarget.textContent = error.message;
    else note(error.message, true);
    return false;
  } finally {
    busy = false;
    if (submit) submit.disabled = false;
    renderButtons();
  }
}
for (const button of document.querySelectorAll('button[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}
el('open-connect').addEventListener('click', () => {
  el('connect-error').textContent = '';
  el('connect-dialog').showModal();
});
el('connect-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const fields = event.currentTarget.elements;
  await run('connect', { obsPort: fields.port.value, password: fields.password.value },
    { errorTarget: el('connect-error'), dialog: el('connect-dialog'), success: 'OBSに接続しました' });
  if (state.connected) fields.password.value = '';
});
el('disconnect').addEventListener('click', () => run('disconnect', {},
  { errorTarget: el('connect-error'), dialog: el('connect-dialog'), success: 'OBSとの接続を解除しました' }));

const inputForm = el('input-form');
function syncInputMode() {
  const creating = inputForm.elements.mode.value === 'srt';
  el('existing-fields').hidden = creating;
  el('srt-fields').hidden = !creating;
  inputForm.elements.existing.disabled = creating;
  inputForm.elements.source.required = creating;
  inputForm.elements.url.required = creating;
}
inputForm.elements.mode.addEventListener('change', syncInputMode);
el('open-input').addEventListener('click', async () => {
  const before = revision;
  const fields = inputForm.elements;
  try {
    const { inputs } = await api('inputs');
    if (before !== revision || !state.connected || el('input-dialog').open) return;
    inputForm.reset();
    fields.existing.replaceChildren(new Option('OBSソースを選択', ''));
    for (const { inputName } of inputs) {
      if (inputName !== state.backgroundSource && !state.cameras.some(({ sourceName }) => sourceName === inputName)) {
        fields.existing.append(new Option(inputName, inputName));
      }
    }
    if (fields.existing.options.length < 2) fields.mode.value = 'srt';
    el('input-error').textContent = '';
    syncInputMode();
    el('input-dialog').showModal();
  } catch (error) {
    note(error.message, true);
  }
});
inputForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const fields = inputForm.elements;
  const creating = fields.mode.value === 'srt';
  const sourceName = creating ? fields.source.value : fields.existing.value;
  run('camera', {
    mode: fields.mode.value, label: fields.label.value.trim() || sourceName, sourceName,
    url: creating ? fields.url.value : undefined, keep: fields.keep.checked, hardware: fields.hardware.checked,
  }, { errorTarget: el('input-error'), dialog: el('input-dialog'), success: '映像を登録しました' });
});
el('camera-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run('unregister', { id: cameraToRemove },
    { errorTarget: el('camera-error'), dialog: el('camera-dialog'), success: '登録を外しました' });
});
const syncDialog = el('sync-dialog');
const syncForm = el('sync-form');
const syncApply = syncForm.querySelector('button[type=submit]');
let syncRows = [];
function syncInput(label, min, max) {
  const input = document.createElement('input');
  input.type = 'number';
  input.step = '1';
  input.min = min;
  if (max !== undefined) input.max = max;
  input.setAttribute('aria-label', label);
  return input;
}
function renderSync(entries, fps) {
  const rows = [];
  syncRows = [];
  for (const entry of entries) {
    const row = document.createElement('tr');
    const title = document.createElement('th');
    title.scope = 'row';
    title.textContent = entry.label;
    row.append(title);
    if (entry.supported) {
      const frame = syncInput(entry.label + ' のフレーム番号', 0);
      const delay = syncInput(entry.label + ' の追加遅延', 0, maxDelayMs);
      delay.required = true;
      delay.value = entry.delayMs;
      row.insertCell().append(frame);
      row.insertCell().append(delay);
      syncRows.push({ ...entry, frame, delay });
    } else {
      const cell = row.insertCell();
      cell.colSpan = 2;
      cell.textContent = 'OBSのメディアソースに対応';
    }
    rows.push(row);
  }
  el('sync-fps').value = Number(fps.toFixed(3));
  el('sync-table').replaceChildren(...rows);
  syncApply.disabled = !syncRows.length;
  el('sync-calculate').disabled = syncRows.length < 2;
}

el('open-sync').addEventListener('click', async () => {
  const before = revision;
  try {
    const result = await api('sync');
    if (before !== revision || !state.connected || syncDialog.open) return;
    el('sync-error').textContent = '';
    renderSync(result.entries, result.fps);
    syncDialog.showModal();
  } catch (error) {
    note(error.message, true);
  }
});
el('sync-calculate').addEventListener('click', () => {
  el('sync-error').textContent = '';
  try {
    if (syncRows.some(({ frame }) => frame.validity.badInput)) throw new Error('フレーム番号を確認してください');
    const measured = syncRows.filter(({ frame }) => frame.value !== '');
    const delays = delaysForFrames(measured.map(({ frame, delayMs }) => ({ frame: frame.valueAsNumber, currentMs: delayMs })), el('sync-fps').valueAsNumber);
    for (const [index, { delay }] of measured.entries()) delay.value = delays[index];
  } catch (error) {
    el('sync-error').textContent = error.message;
  }
});
syncForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  revision += 1;
  renderButtons();
  syncApply.disabled = true;
  el('sync-calculate').disabled = true;
  el('sync-error').textContent = '';
  try {
    await api('sync', {
      changes: syncRows.map(({ id, delayMs, delay }) => ({ id, previousMs: delayMs, delayMs: delay.valueAsNumber })),
    });
    syncDialog.close();
    note('同期の補正をOBSに適用しました');
  } catch (error) {
    el('sync-error').textContent = error.message;
  } finally {
    busy = false;
    renderButtons();
    syncApply.disabled = !syncRows.length;
    el('sync-calculate').disabled = syncRows.length < 2;
  }
});
el('prepare').addEventListener('click', () => run('preview', { ...draft }, { success: 'OBSのプレビューに反映しました' }));
el('main-prepare').addEventListener('click', () => run('main-preview', { sceneName: mainSelection }, { success: 'OBSのプレビューに反映しました' }));
el('take').addEventListener('click', () => {
  const target = desk().previewScene;
  if (target && target !== state.program) run('take', {
    sceneName: target, id: state.prepared?.sceneName === target ? state.prepared.id : undefined,
  }, { success: 'OBSの送出画面を切り替えました' });
});
el('background-source').addEventListener('change', () => { backgroundDirty = true; renderButtons(); });
el('apply-background').addEventListener('click', async () => {
  const value = el('background-source').value;
  if (await run('background', { sourceName: value }, { success: '共通背景を保存しました。次のプレビューから適用されます' })) {
    backgroundDirty = false;
    renderDesk(); renderButtons();
  }
});
el('background-restart').addEventListener('click', () => {
  if (confirm('保存済みの背景動画を最初から再生しますか？ 同じOBSソースを使用している他のシーンにも反映されます。')) {
    run('background-restart', {}, { success: '背景動画のループ再生を開始しました' });
  }
});
for (const id of ['transition-select', 'transition-duration']) el(id).addEventListener('input', () => {
  transitionDirty = true; renderButtons();
});
el('apply-transition').addEventListener('click', async () => {
  const value = el('transition-select').value;
  const duration = el('transition-duration').valueAsNumber;
  const fixed = value === desk().transitionName && desk().transitionFixed;
  if (await run('obs-control', { command: 'transition', value, duration: fixed ? undefined : duration }, { success: 'トランジションを更新しました' })) {
    transitionDirty = false; renderDesk(); renderButtons();
  }
});
el('studio-toggle').addEventListener('click', () => run('obs-control', { command: 'studio', value: !desk().studioModeEnabled }, { success: 'スタジオモードを更新しました' }));
el('stream-toggle').addEventListener('click', () => {
  const active = desk().streaming;
  if (confirm(active ? 'OBSの配信を停止しますか？' : 'OBSの配信を開始しますか？')) run('obs-control', { command: active ? 'stopStream' : 'startStream' }, { success: '配信状態を更新しました' });
});
el('record-toggle').addEventListener('click', () => {
  const active = desk().recording;
  if (confirm(active ? '録画を停止しますか？' : '録画を開始しますか？')) run('obs-control', { command: active ? 'stopRecord' : 'startRecord' }, { success: '録画状態を更新しました' });
});
el('record-pause').addEventListener('click', () => run('obs-control', { command: desk().recordPaused ? 'resumeRecord' : 'pauseRecord' }, { success: '録画状態を更新しました' }));
function clearAudio() {
  audioState = null;
  el('audio-db').textContent = '—';
  el('audio-mute').textContent = 'ミュート';
  el('audio-error').textContent = '';
}
async function refreshAudioList() {
  if (!state.connected || audioLoading || page !== 'main') return;
  audioLoading = true;
  renderButtons();
  const collection = state.collection;
  try {
    const { inputs } = await api('inputs');
    if (!state.connected || state.collection !== collection) return;
    selectOptions(el('audio-source'), inputs.map(({ inputName }) => inputName), '音源を選択');
    if (el('audio-source').value) await updateAudio({}, true);
  } catch (error) {
    el('audio-error').textContent = error.message;
  } finally {
    audioLoading = false;
    renderButtons();
  }
}
async function updateAudio(change = {}, internal = false) {
  const inputName = el('audio-source').value;
  if (!state.connected || !inputName || (!internal && (audioLoading || busy))) return;
  const expected = state.collection;
  const wasLoading = audioLoading;
  audioLoading = true;
  renderButtons();
  try {
    const result = await api('audio', { inputName, ...change });
    if (!state.connected || expected !== state.collection || el('audio-source').value !== inputName) return;
    audioState = result;
    el('audio-volume').value = Math.max(-100, Math.min(0, Math.round(result.volumeDb)));
    el('audio-db').textContent = result.volumeDb.toFixed(1) + ' dB';
    el('audio-mute').textContent = result.muted ? 'ミュート解除' : 'ミュート';
    el('audio-error').textContent = '';
  } catch (error) {
    clearAudio();
    el('audio-error').textContent = '音声を取得できません: ' + error.message;
  } finally {
    audioLoading = wasLoading;
    renderButtons();
  }
}
el('audio-source').addEventListener('change', () => { clearAudio(); renderButtons(); updateAudio(); });
el('audio-refresh').addEventListener('click', refreshAudioList);
el('audio-volume').addEventListener('input', () => { el('audio-db').textContent = el('audio-volume').value + ' dB'; });
el('audio-mute').addEventListener('click', () => { if (audioState) updateAudio({ muted: !audioState.muted }); });
el('audio-apply').addEventListener('click', () => { if (audioState) updateAudio({ volumeDb: el('audio-volume').valueAsNumber }); });
document.addEventListener('keydown', (event) => {
  if (page === 'ocs' || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      document.querySelector('dialog[open]') || event.target.closest('input,select,textarea,[contenteditable]')) return;
  const enter = event.key === 'Enter' && !event.target.closest('button,a');
  const button = event.key.toLowerCase() === 'p' ? el(page === 'match' ? 'prepare' : 'main-prepare') : enter ? el('take') : null;
  if (!button || button.disabled) return;
  event.preventDefault();
  button.click();
});
function showFrame(id, frame, key) {
  if (!frame) return;
  const image = el(id);
  image.src = frame;
  image.dataset.key = key;
  image.hidden = false;
}
let polling = false;
async function poll() {
  if (busy || polling || document.hidden) return;
  polling = true;
  const before = revision;
  try {
    const next = await api('state');
    if (before !== revision) return;
    storeState(next);
    if (page === 'ocs' || !next.connected || (!next.program && !next.desk?.previewScene)) return;
    const frames = await api('monitors');
    if (before !== revision) return;
    if (frames.programScene === state.program) showFrame('live-image', frames.live, state.program);
    if (actualPreviewKey() && frames.previewId === actualPreviewKey()) showFrame('preview-image', frames.preview, actualPreviewKey());
    renderMonitors();
  } catch (error) {
    if (before === revision) {
      if (state.connected) storeState({ connected: false, program: '', collection: '', cameras: [] });
      note(error.message, true);
    }
  } finally {
    polling = false;
  }
}
fillSlots();
renderCameras();
renderEditor();
setPage('main');
poll();
setInterval(poll, 1350);

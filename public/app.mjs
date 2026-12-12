import { layouts } from './layouts.mjs';
import { delaysForFrames, maxDelayMs } from './sync-values.mjs';

const el = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';
let state = { connected: false, collection: '', cameras: [] };
let draft = { layout: 'single', sources: [], mapFit: 'fill' };
let busy = false;
let revision = 0;
let connectionModeInitialized = false;
let cameraToRemove = '';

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
function matchingPreview() {
  return state.prepared?.layout === draft.layout &&
    (!layouts[draft.layout].mapFirst || state.prepared.mapFit === draft.mapFit) &&
    draft.sources.every((id, index) => state.prepared.sources[index] === id);
}
function renderButtons() {
  const ready = state.connected && !state.switchingCollection && !busy;
  el('open-input').disabled = !ready || state.cameras.length >= 6;
  el('open-sync').disabled = !ready || !state.cameras.length;
  const selected = draft.sources.filter(Boolean);
  const layout = layouts[draft.layout];
  const complete = layout.allowEmpty ? selected.length >= 2 : selected.length === layout.slots.length;
  el('prepare').disabled = !ready || !complete || new Set(selected).size !== selected.length;
  el('take').disabled = !ready || !matchingPreview();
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
  if (!state.program || live.dataset.key !== state.program) clearImage(live);
  if (!matchingPreview() || preview.dataset.key !== state.prepared.id) clearImage(preview);
  el('program-label').textContent = state.programShot ? layouts[state.programShot.layout].name : (state.program || '送出画面');
  el('preview-label').textContent = matchingPreview() ? (preview.hidden ? 'OBSでプレビューを確認' : '送出準備完了') : '配置を編集中';
  el('preview-plan').hidden = !preview.hidden;
  el('live-empty').hidden = !live.hidden;
  el('live-empty').textContent = state.connected ? '送出画面を取得中' : 'OBSに接続すると表示';
}
function storeState(next) {
  const changed = state.collection !== next.collection;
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
  if (changed) draft = savedDraft();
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
  } catch (error) {
    if (errorTarget) errorTarget.textContent = error.message;
    else note(error.message, true);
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
      if (!state.cameras.some(({ sourceName }) => sourceName === inputName)) {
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
el('prepare').addEventListener('click', () => run('preview', { ...draft }, { success: '次の画面を準備しました' }));
el('take').addEventListener('click', () => {
  if (matchingPreview()) run('take', { id: state.prepared.id }, { success: 'OBSの送出画面を切り替えました' });
});
document.addEventListener('keydown', (event) => {
  if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      document.querySelector('dialog[open]') || event.target.closest('input,select,textarea,[contenteditable]')) return;
  const enter = event.key === 'Enter' && !event.target.closest('button,a');
  const button = event.key.toLowerCase() === 'p' ? el('prepare') : enter ? el('take') : null;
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
    if (!next.connected || (!next.program && !next.prepared)) return;
    const frames = await api('monitors');
    if (before !== revision) return;
    if (frames.programScene === state.program) showFrame('live-image', frames.live, state.program);
    if (matchingPreview() && frames.previewId === state.prepared.id) showFrame('preview-image', frames.preview, state.prepared.id);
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
poll();
setInterval(poll, 1350);

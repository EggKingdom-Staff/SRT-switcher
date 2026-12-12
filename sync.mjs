import { maxDelayMs } from './public/sync-values.mjs';

const supportedKinds = new Set(['ffmpeg_source', 'vlc_source']);
const filterKind = 'async_delay_filter';
const filterBaseName = 'EGK Input Sync';

async function readInput(obs, camera, check) {
  check();
  const [data, audio] = await Promise.all([
    obs.call('GetSourceFilterList', { sourceName: camera.sourceName }),
    obs.call('GetInputAudioSyncOffset', { inputName: camera.sourceName }),
  ]);
  check();
  const filter = data.filters.find(({ filterKind: kind, filterSettings }) =>
    kind === filterKind && filterSettings?.egk_input_sync === true);
  const delayMs = filter?.filterEnabled ? (filter.filterSettings.delay_ms || 0) : 0;
  return { camera, filters: data.filters, filter, delayMs, audioMs: audio.inputAudioSyncOffset };
}

export async function syncInfo(obs, cameras, check) {
  const [{ inputs }, video] = await Promise.all([obs.call('GetInputList'), obs.call('GetVideoSettings')]);
  check();
  const supported = new Set(inputs.filter(({ inputKind }) => supportedKinds.has(inputKind)).map(({ inputName }) => inputName));
  const entries = await Promise.all(cameras.map(async (camera) => {
    if (!supported.has(camera.sourceName)) return { id: camera.id, label: camera.label, supported: false };
    const { delayMs } = await readInput(obs, camera, check);
    return { id: camera.id, label: camera.label, supported: true, delayMs };
  }));
  return { entries, fps: video.fpsNumerator && video.fpsDenominator ? video.fpsNumerator / video.fpsDenominator : 60 };
}

function filterNameFor(reading) {
  if (reading.filter) return reading.filter.filterName;
  const names = new Set(reading.filters.map(({ filterName }) => filterName));
  let candidate = filterBaseName;
  for (let suffix = 2; names.has(candidate); suffix += 1) candidate = filterBaseName + ' ' + suffix;
  return candidate;
}

export async function applySync(obs, cameras, changes, check) {
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > cameras.length) {
    throw new Error('同期する入力を選んでください');
  }
  const ids = new Set();
  const { inputs } = await obs.call('GetInputList');
  check();
  const requests = [];
  for (const change of changes) {
    const camera = cameras.find(({ id }) => id === change?.id);
    if (!camera || ids.has(camera.id) ||
        !inputs.some(({ inputName, inputKind }) => camera.sourceName === inputName && supportedKinds.has(inputKind))) {
      throw new Error('入力が変わりました。同期調整を開き直してください');
    }
    if (!Number.isInteger(change.delayMs) || change.delayMs < 0 || change.delayMs > maxDelayMs) {
      throw new Error('追加遅延は0〜' + maxDelayMs + ' msの整数で入力してください');
    }
    ids.add(camera.id);
    requests.push({ camera, delayMs: change.delayMs, previousMs: change.previousMs });
  }
  const readings = await Promise.all(requests.map(({ camera }) => readInput(obs, camera, check)));
  const plans = readings.map((reading, index) => {
    const { delayMs, previousMs } = requests[index];
    if (reading.delayMs !== previousMs) throw new Error('OBS側の遅延が変わりました。同期調整を開き直してください');
    const oldCompensation = reading.filter?.filterSettings.egk_audio_compensation_ms || 0;
    const audioTarget = reading.audioMs - oldCompensation + delayMs;
    if (!Number.isInteger(audioTarget) || audioTarget < -950 || audioTarget > 20000) {
      throw new Error(reading.camera.label + ' の音声同期オフセットがOBSの設定範囲を超えます');
    }
    return { ...reading, target: delayMs, audioTarget };
  });

  const undo = [];
  async function change(op, data, restoreOp, snapshot) {
    check();
    await obs.call(op, data);
    undo.push([restoreOp, snapshot]);
    check();
  }
  try {
    for (const { target, filter, delayMs, audioMs, audioTarget, ...reading } of plans) {
      if (target === delayMs && audioMs === audioTarget && (!filter || filter.filterEnabled === (target > 0))) continue;
      const sourceName = reading.camera.sourceName;
      const inputName = sourceName;
      const address = { sourceName, filterName: filterNameFor({ filter, ...reading }) };
      const filterSettings = {
        delay_ms: target,
        egk_input_sync: true,
        egk_audio_compensation_ms: target,
      };
      if (filter) {
        await change('SetSourceFilterSettings', { ...address, filterSettings, overlay: true },
          'SetSourceFilterSettings', { ...address, filterSettings: filter.filterSettings, overlay: false });
      } else {
        await change('CreateSourceFilter', { ...address, filterKind, filterSettings },
          'RemoveSourceFilter', address);
      }
      const wasEnabled = filter?.filterEnabled ?? true;
      if (wasEnabled !== (target > 0)) {
        await change('SetSourceFilterEnabled', { ...address, filterEnabled: target > 0 },
          'SetSourceFilterEnabled', { ...address, filterEnabled: wasEnabled });
      }
      if (audioTarget !== audioMs) {
        await change('SetInputAudioSyncOffset', { inputName, inputAudioSyncOffset: audioTarget },
          'SetInputAudioSyncOffset', { inputName, inputAudioSyncOffset: audioMs });
      }
    }
  } catch (error) {
    let restored = true;
    for (const [op, data] of undo.reverse()) {
      try {
        check();
        await obs.call(op, data);
      } catch {
        restored = false;
      }
    }
    if (!restored) throw new Error(error.message + ' 一部の設定を戻せませんでした。OBSのフィルタと音声同期を確認してください');
    throw error;
  }
}

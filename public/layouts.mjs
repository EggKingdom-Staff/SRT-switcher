export const layouts = {
  single: { name: '1画面', slots: ['メイン'], boxes: [[0, 0, 1920, 1080]] },
  duo: { name: '2画面・横並び', slots: ['左', '右'], boxes: [[24, 279, 928, 522], [968, 279, 928, 522]] },
  triple: { name: '3画面・メイン＋2', slots: ['メイン', '右上', '右下'], boxes: [[24, 180, 1280, 720], [1320, 211, 576, 324], [1320, 545, 576, 324]] },
  grid: { name: '3画面・均等', slots: ['上段', '左下', '右下'], boxes: [[504, 20, 912, 513], [40, 547, 912, 513], [968, 547, 912, 513]] },
  mapLeft: {
    name: 'マップ＋1視点', slots: ['左のマップ', '右の視点'],
    boxes: [[12, 12, 936, 1056], [960, 272.25, 952, 535.5]], mapFirst: true,
  },
  mapDual: {
    name: 'マップ＋2視点', slots: ['左のマップ', '右上の視点', '右下の視点'],
    boxes: [[12, 80, 936, 920], [960, 0, 960, 540], [960, 540, 960, 540]], mapFirst: true,
  },
  map: { name: 'メイン＋マップ', slots: ['メイン', 'マップ'], boxes: [[24, 144, 1408, 792], [1448, 144, 448, 792]] },
  compare: {
    name: '全入力比較', allowEmpty: true,
    slots: ['左上', '中央上', '右上', '左下', '中央下', '右下'],
    boxes: [[12, 182, 624, 351], [648, 182, 624, 351], [1284, 182, 624, 351],
      [12, 547, 624, 351], [648, 547, 624, 351], [1284, 547, 624, 351]],
  },
  pip: { name: 'メイン＋小窓', slots: ['メイン', '小窓'], boxes: [[0, 0, 1920, 1080], [1408, 16, 496, 279]] },
};

export function scaledBox(box, width, height) {
  const scale = Math.min(width / 1920, height / 1080);
  const paddingX = (width - 1920 * scale) / 2;
  const paddingY = (height - 1080 * scale) / 2;
  return [box[0] * scale + paddingX, box[1] * scale + paddingY, box[2] * scale, box[3] * scale];
}

export function coverCrop(width, height, targetWidth, targetHeight) {
  const trimX = Math.max(0, Math.round((width - height * targetWidth / targetHeight) / 2));
  const trimY = Math.max(0, Math.round((height - width * targetHeight / targetWidth) / 2));
  return {
    cropLeft: trimX, cropRight: trimX, cropTop: trimY, cropBottom: trimY,
  };
}

export function obsTransform(box, width, height, sourceSize) {
  const [positionX, positionY, boundsWidth, boundsHeight] = scaledBox(box, width, height);
  return {
    positionX, positionY, boundsWidth, boundsHeight,
    alignment: 5, boundsAlignment: 0, boundsType: 'OBS_BOUNDS_SCALE_INNER',
    rotation: 0, scaleX: 1, scaleY: 1,
    ...(sourceSize?.width > 0 && sourceSize?.height > 0
      ? coverCrop(sourceSize.width, sourceSize.height, boundsWidth, boundsHeight)
      : { cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 }),
  };
}

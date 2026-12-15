import type { LiveWorkspaceOutput } from '../types/activity';
import type { MessageKey } from '../i18n';
import type { DeliverableKind } from './file-types';
import { deliverableBoardKind, deliverableKindMeta, normalizeWorkspaceRel } from './outputs-model';

export type MoodboardCategoryId = Exclude<DeliverableKind, 'code'>;

export interface MoodboardPlacedCard {
  item: LiveWorkspaceOutput;
  rel: string;
  kind: MoodboardCategoryId;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MoodboardFolderCard {
  id: MoodboardCategoryId;
  label: string;
  color: string;
  items: LiveWorkspaceOutput[];
  latestMtimeMs: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MoodboardOverviewLayout {
  recentCards: MoodboardPlacedCard[];
  folders: MoodboardFolderCard[];
  boundsWidth: number;
  boundsHeight: number;
}

export interface MoodboardFolderLayout {
  cards: MoodboardPlacedCard[];
  boundsWidth: number;
  boundsHeight: number;
}

const FOLDER_WIDTH = 212;
const FOLDER_HEIGHT = 216;
const FOLDER_GAP_Y = 26;

function sortOutputsNewestFirst(outputs: readonly LiveWorkspaceOutput[]): LiveWorkspaceOutput[] {
  return outputs
    .filter((o) => !o.isDirectory)
    .slice()
    .sort((a, b) => (b.mtimeMs || b.createdAtMs || 0) - (a.mtimeMs || a.createdAtMs || 0));
}

function cardSizeForKind(kind: MoodboardCategoryId, featuredImage: boolean): { width: number; height: number } {
  if (kind === 'image') {
    return featuredImage ? { width: 320, height: 242 } : { width: 226, height: 204 };
  }
  if (kind === 'web' || kind === 'data') {
    return { width: 224, height: 214 };
  }
  return { width: 206, height: 242 };
}

/**
 * Computes the default Moodboard overview composition:
 * - Left/Center: organic staggered cluster of the newest recent outputs (up to 6 items)
 * - Right: vertical stack of category folder cards with right-edge peeking preview notches
 * Coordinates are centered around `(0, 0)` so initial viewport centering works cleanly at any screen size.
 */
export function computeMoodboardOverviewLayout(
  outputs: readonly LiveWorkspaceOutput[],
  t: (key: MessageKey) => string,
): MoodboardOverviewLayout {
  const sorted = sortOutputsNewestFirst(outputs);
  if (sorted.length === 0) {
    return { recentCards: [], folders: [], boundsWidth: 0, boundsHeight: 0 };
  }

  // Group all outputs into non-empty category folders
  const folderMap = new Map<
    MoodboardCategoryId,
    { order: number; label: string; color: string; items: LiveWorkspaceOutput[]; latestMtimeMs: number }
  >();
  for (const item of sorted) {
    const kind = deliverableBoardKind(item.name);
    const meta = deliverableKindMeta(kind, t);
    let bucket = folderMap.get(kind);
    if (!bucket) {
      bucket = {
        order: meta.order,
        label: meta.label,
        color: meta.color,
        items: [],
        latestMtimeMs: 0,
      };
      folderMap.set(kind, bucket);
    }
    bucket.items.push(item);
    bucket.latestMtimeMs = Math.max(bucket.latestMtimeMs, item.mtimeMs || item.createdAtMs || 0);
  }
  const orderedFolders = [...folderMap.entries()]
    .sort((a, b) => a[1].order - b[1].order)
    .map(([id, data]) => ({ id, ...data }));

  // Pick up to 6 most recent outputs for the left/center moodboard cluster
  const recentRaw = sorted.slice(0, 6);
  const colGap = 28;
  const rowGap = 26;
  const colWidth = 228;
  const colY = [0, 18]; // Subtle organic stagger on column 2

  const placedRecent: MoodboardPlacedCard[] = [];
  for (let i = 0; i < recentRaw.length; i += 1) {
    const item = recentRaw[i];
    const kind = deliverableBoardKind(item.name);
    const isLastSoloImage =
      i === recentRaw.length - 1 && recentRaw.length % 2 === 1 && kind === 'image';
    const { width, height } = cardSizeForKind(kind, isLastSoloImage);

    if (isLastSoloImage) {
      const y = Math.max(colY[0], colY[1]) + 4;
      const clusterSpan = colWidth * 2 + colGap;
      const x = Math.round((clusterSpan - width) / 2);
      placedRecent.push({
        item,
        rel: normalizeWorkspaceRel(item.path),
        kind,
        x,
        y,
        width,
        height,
      });
      colY[0] = y + height + rowGap;
      colY[1] = y + height + rowGap;
    } else {
      const col = colY[0] <= colY[1] ? 0 : 1;
      const x = col * (colWidth + colGap) + Math.round((colWidth - width) / 2);
      const y = colY[col];
      placedRecent.push({
        item,
        rel: normalizeWorkspaceRel(item.path),
        kind,
        x,
        y,
        width,
        height,
      });
      colY[col] = y + height + rowGap;
    }
  }

  const recentMaxX = placedRecent.reduce((m, c) => Math.max(m, c.x + c.width), 0);
  const recentMaxY = placedRecent.reduce((m, c) => Math.max(m, c.y + c.height), 0);

  // Place category folders in a clean vertical column to the right
  const folderColumnX = recentMaxX + 92;
  const totalFoldersHeight =
    orderedFolders.length * FOLDER_HEIGHT + Math.max(0, orderedFolders.length - 1) * FOLDER_GAP_Y;
  const folderStartY = Math.max(0, Math.round((recentMaxY - totalFoldersHeight) / 2));

  const placedFolders: MoodboardFolderCard[] = orderedFolders.map((f, idx) => ({
    id: f.id,
    label: f.label,
    color: f.color,
    items: f.items,
    latestMtimeMs: f.latestMtimeMs,
    x: folderColumnX,
    y: folderStartY + idx * (FOLDER_HEIGHT + FOLDER_GAP_Y),
    width: FOLDER_WIDTH,
    height: FOLDER_HEIGHT,
  }));

  const boundsWidth = folderColumnX + FOLDER_WIDTH + 20; // Room for peeking folder cards
  const boundsHeight = Math.max(
    recentMaxY,
    folderStartY + totalFoldersHeight,
  );

  // Center entire composition around (0, 0)
  const shiftX = -Math.round(boundsWidth / 2);
  const shiftY = -Math.round(boundsHeight / 2);

  return {
    recentCards: placedRecent.map((c) => ({ ...c, x: c.x + shiftX, y: c.y + shiftY })),
    folders: placedFolders.map((f) => ({ ...f, x: f.x + shiftX, y: f.y + shiftY })),
    boundsWidth,
    boundsHeight,
  };
}

/**
 * Computes an organic masonry-style infinite canvas layout when viewing a single category folder.
 */
export function computeMoodboardFolderLayout(
  items: readonly LiveWorkspaceOutput[],
): MoodboardFolderLayout {
  const sorted = sortOutputsNewestFirst(items);
  if (sorted.length === 0) {
    return { cards: [], boundsWidth: 0, boundsHeight: 0 };
  }

  const colCount = sorted.length <= 2 ? sorted.length : sorted.length <= 6 ? 3 : 4;
  const colWidth = 236;
  const colGap = 28;
  const rowGap = 26;
  const colY: number[] = Array.from({ length: colCount }, (_, i) => (i % 2 === 1 ? 20 : 0));

  const placed: MoodboardPlacedCard[] = [];
  for (const item of sorted) {
    const kind = deliverableBoardKind(item.name);
    const { width, height } = cardSizeForKind(kind, false);
    let bestCol = 0;
    for (let c = 1; c < colCount; c += 1) {
      if (colY[c] < colY[bestCol]) bestCol = c;
    }
    const x = bestCol * (colWidth + colGap) + Math.round((colWidth - width) / 2);
    const y = colY[bestCol];
    placed.push({
      item,
      rel: normalizeWorkspaceRel(item.path),
      kind,
      x,
      y,
      width,
      height,
    });
    colY[bestCol] = y + height + rowGap;
  }

  const boundsWidth = colCount * colWidth + Math.max(0, colCount - 1) * colGap;
  const boundsHeight = Math.max(...colY) - rowGap;
  const shiftX = -Math.round(boundsWidth / 2);
  const shiftY = -Math.round(boundsHeight / 2);

  return {
    cards: placed.map((c) => ({ ...c, x: c.x + shiftX, y: c.y + shiftY })),
    boundsWidth,
    boundsHeight,
  };
}

import type { ManagedInputImage } from './types.js';

export interface NormalizedPromptImageBlock {
  type: 'image';
  mimeType: string;
  data: string;
  sourceRef?: string;
}

export function normalizePromptImageBlocks(
  images?: readonly ManagedInputImage[],
): NormalizedPromptImageBlock[] {
  if (!images || images.length === 0) {
    return [];
  }
  const blocks: NormalizedPromptImageBlock[] = [];
  for (const img of images) {
    if (!img?.data) continue;
    const cleanBase64 = img.data
      .replace(/^data:[^;,]+;base64,/i, '')
      .replace(/\s+/g, '');
    if (!cleanBase64) continue;
    blocks.push({
      type: 'image',
      mimeType: img.mimeType?.trim() || 'image/png',
      data: cleanBase64,
      ...(img.sourceRef ? { sourceRef: img.sourceRef } : {}),
    });
  }
  return blocks;
}

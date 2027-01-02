import { hubMutate } from './hub-mutation';

export async function openUpdateExternalUrl(url: string) {
  const result = await hubMutate('/api/system/open-external', {
    method: 'POST',
    json: { url },
  });
  if (result.ok) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

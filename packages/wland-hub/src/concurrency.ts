export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  let firstError: unknown = null;
  let hasError = false;
  const workerCount = Math.min(Math.max(1, limit), items.length);

  const runWorker = async () => {
    while (!hasError) {
      const idx = nextIdx;
      if (idx >= items.length) return;
      nextIdx += 1;
      try {
        await worker(items[idx]!);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (hasError) {
    throw firstError;
  }
}

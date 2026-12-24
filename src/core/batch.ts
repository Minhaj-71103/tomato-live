/**
 * Collects single lookups that arrive close together and runs them as one query.
 * While one batch is running the next one fills up, so the busier the server is, the larger
 * the batches get. A lone request is not delayed.
 */
export function batched<R>(load: (keys: string[]) => Promise<Map<string, R>>): (key: string) => Promise<R | undefined> {
  let waiting: { key: string; resolve: (r: R | undefined) => void; reject: (e: unknown) => void }[] = [];
  let running = false;

  async function run() {
    running = true;
    while (waiting.length) {
      const batch = waiting;
      waiting = [];
      try {
        const found = await load([...new Set(batch.map((w) => w.key))]);
        for (const w of batch) w.resolve(found.get(w.key));
      } catch (err) {
        for (const w of batch) w.reject(err);
      }
    }
    running = false;
  }

  return (key) =>
    new Promise((resolve, reject) => {
      waiting.push({ key, resolve, reject });
      if (!running) void run();
    });
}

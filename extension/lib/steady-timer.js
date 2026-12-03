// sleep() that keeps its pace while the panel is hidden. Chrome slows a hidden page's timers to as little
// as one per minute; a worker's timers are not slowed, so the waiting is done there.

export function makeSleep(workerUrl) {
  const waiting = new Map();
  let nextId = 1;
  let worker = null;
  const releaseAll = () => {
    worker = null;
    for (const resolve of waiting.values()) resolve();
    waiting.clear();
  };
  try {
    worker = new Worker(workerUrl);
    worker.onmessage = (e) => {
      const resolve = waiting.get(e.data);
      waiting.delete(e.data);
      if (resolve) resolve();
    };
    worker.onerror = releaseAll;
  } catch {
    worker = null;
  }
  return (ms) => new Promise((resolve) => {
    if (!worker) { setTimeout(resolve, ms); return; }
    const id = nextId++;
    waiting.set(id, resolve);
    worker.postMessage({ id, ms });
  });
}

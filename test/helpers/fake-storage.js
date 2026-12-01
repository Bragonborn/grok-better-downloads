// In-memory stand-in for chrome.storage.local.
export function fakeStorage() {
  const data = new Map();
  const list = (keys) => (Array.isArray(keys) ? keys : [keys]);
  return {
    data,
    async get(keys) {
      if (keys == null) return Object.fromEntries([...data].map(([k, v]) => [k, structuredClone(v)]));
      const out = {};
      for (const k of list(keys)) if (data.has(k)) out[k] = structuredClone(data.get(k));
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) data.set(k, structuredClone(v));
    },
    async remove(keys) {
      for (const k of list(keys)) data.delete(k);
    },
    async getKeys() {
      return [...data.keys()];
    },
  };
}

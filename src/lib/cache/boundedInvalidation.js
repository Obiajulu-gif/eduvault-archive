/**
 * Bounded cache invalidation (#1264).
 *
 * Invalidating by tag could touch an unbounded number of keys in one call and
 * stall the cache. `invalidateByTag` removes at most `maxPerCall` keys and
 * returns a `remaining` count plus `done`, so the caller loops (or schedules)
 * until done. Progress is monotonic: each call removes keys, never re-adds.
 */
export function createTaggedCache() {
  const values = new Map();
  const tagIndex = new Map();

  return {
    set(key, value, tags = []) {
      values.set(key, value);
      for (const tag of tags) {
        if (!tagIndex.has(tag)) tagIndex.set(tag, new Set());
        tagIndex.get(tag).add(key);
      }
    },
    get: (key) => values.get(key),
    has: (key) => values.has(key),
    get size() {
      return values.size;
    },
    invalidateByTag(tag, { maxPerCall = 100 } = {}) {
      const keys = tagIndex.get(tag);
      if (!keys) return { removed: 0, remaining: 0, done: true };
      let removed = 0;
      for (const key of keys) {
        if (removed >= maxPerCall) break;
        values.delete(key);
        keys.delete(key);
        removed += 1;
      }
      if (keys.size === 0) tagIndex.delete(tag);
      return { removed, remaining: keys.size, done: keys.size === 0 };
    },
  };
}

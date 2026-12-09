// The at-rest key cache follows the executable that supplies it, not the
// process lifetime: a WorkBuddy update swaps the version directory, so the key
// must be re-read from the newly selected binary. Failures stay isolated to the
// file they came from.
import { workbuddyFileStamp } from './windows-install.mjs';
export function createExecutableLookup({locate, load, now = Date.now, failureTtlMs}) {
  let current;
  function selected() {
    const executable = locate();
    const stamp = executable && workbuddyFileStamp(executable);
    return stamp ? {executable, stamp} : undefined;
  }
  return {
    async read() {
      const file = selected();
      if (!file) {
        current = undefined;
        return undefined;
      }
      if (current?.stamp !== file.stamp) current = {stamp: file.stamp};
      const entry = current;
      if (entry.inflight) return entry.inflight;
      if (entry.value !== undefined || (entry.retryAt ?? 0) > now()) return entry.value;
      entry.inflight = Promise.resolve()
        .then(() => load(file.executable))
        .then(value => {
          if (current !== entry || selected()?.stamp !== entry.stamp) return undefined;
          entry.value = value;
          if (value === undefined) entry.retryAt = now() + failureTtlMs;
          return value;
        }, error => {
          entry.retryAt = now() + failureTtlMs;
          throw error;
        })
        .finally(() => { entry.inflight = undefined; });
      return entry.inflight;
    },
    clear() { current = undefined; },
  };
}

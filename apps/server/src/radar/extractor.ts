import { createExtractor, type Extractor } from '@pacto/radar';

let loading: Promise<Extractor> | null = null;

/**
 * The radar extractor (tree-sitter WASM), loaded once per process. It is the
 * exact code the daemon runs, so signature hashes computed here for contracts
 * are comparable with the hashes the daemon reports for code.
 *
 * A failed load is not cached: the next call retries.
 */
export function loadExtractor(): Promise<Extractor> {
  if (!loading) {
    loading = createExtractor().catch((err: unknown) => {
      loading = null;
      throw err;
    });
  }
  return loading;
}

import type { RetryOptions } from '@neurodesk/webapp-components/fetch'

export interface ExampleAssetFetchOptions extends RetryOptions {
  exampleRoots?: readonly string[]
}

export function isAbsentExampleMetadata(
  url: string,
  declaredAssets: ReadonlyMap<string, { url: string; sha256: string; bytes: number }>,
  normalizedRoots: readonly string[],
): boolean

export function createExampleAssetFetch(
  assets: readonly { url: string; sha256: string; bytes: number }[],
  options?: ExampleAssetFetchOptions,
): (request: Request) => Promise<{ response: Response; wireBytes: number }>

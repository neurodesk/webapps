declare module "@neurodesk/webapp-components/worker" {
  export interface ModelIntegrity {
    sha256?: string;
    bytes?: number;
    minBytes?: number;
  }
  export interface ModelAssetSpec {
    url: string;
    cacheKey?: string;
    integrity?: ModelIntegrity;
  }
  export interface FetchModelOptions {
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
    retries?: number;
    transferRetries?: number;
  }
  export function fetchModel(asset: string | ModelAssetSpec, options?: FetchModelOptions): Promise<ArrayBuffer>;
}

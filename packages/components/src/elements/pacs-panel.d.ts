export interface PacsRoleOption {
  id: string;
  label: string;
}

export interface PacsPanelConfig {
  id?: string;
  storageKey?: string;
  roles?: PacsRoleOption[];
  guessRole?: (series: any, roleIds: string[]) => string;
  createClient?: (options: any) => any;
  fetch?: typeof fetch;
  disabled?: boolean;
  onLog?: (message: string) => void;
  onStatus?: (message: string) => void;
  onProgress?: (fraction: number) => void;
  onCancelHandler?: (handler: (() => void | Promise<void>) | null) => void;
  onRetrieved?: (payload: { sourceContext: any; node: any; client: any }) => void | Promise<void>;
  onDiscarded?: (payload: { retrievalId: string }) => void;
  onCapabilityChange?: (payload: { enabled: boolean; client: any; info: any }) => void;
  onDeliveryState?: (snapshot: any) => void;
  onBusyChange?: (busy: boolean) => void;
}

export interface PacsPanelElement extends HTMLElement {
  disabled: boolean;
  readonly connection: HTMLElement;
  readonly client: any;
  readonly info: any;
  readonly ownerId: string;
  readonly archiveEnabled: boolean;
  readonly activeRetrieval: any;
  readonly activeDelivery: any;
  readonly busy: boolean;
  readonly hasUnresolvedDelivery: boolean;
  configure(config?: PacsPanelConfig): this;
  canSendToNode(nodeId: string, family?: string): boolean;
  refreshCapabilities(): Promise<boolean>;
  clearSessionState(): void;
  openSendReview(options: {
    data: Float32Array | Float64Array | number[];
    dims: number[] | Uint32Array;
    affine: number[] | Float32Array;
    sourceContext: any;
    spatialReferenceRole?: string;
    contributingRoles?: string[];
    method?: Record<string, unknown>;
    seriesDescription?: string;
    seriesNumber?: number;
    rescaleSlope?: number;
    rescaleIntercept?: number;
    rescaleType?: string;
    windowCenter?: number;
    windowWidth?: number;
  }): Promise<any>;
  openSendSegReview(options: {
    data: Uint8Array | Int16Array | Float32Array | Float64Array | number[];
    dims: number[] | Uint32Array;
    affine: number[] | number[][] | Float32Array;
    sourceContext: any;
    spatialReferenceRole?: string;
    segments?: Array<Record<string, unknown>>;
    method?: Record<string, unknown>;
    seriesDescription?: string;
    seriesNumber?: number;
    contentLabel?: string;
    contentDescription?: string;
    contentCreatorName?: string;
    omitEmptyFrames?: boolean;
  }): Promise<any>;
  openSendSrReview(options: {
    sourceContext: any;
    spatialReferenceRole?: string;
    measurementGroups: Array<Record<string, unknown>>;
    referencedSeg?: { seriesInstanceUid: string; sopInstanceUid: string } | null;
    referencedExportId?: string | null;
    method?: Record<string, unknown>;
    sopClassUid?: string;
    seriesDescription?: string;
    seriesNumber?: number;
  }): Promise<any>;
}

export function definePacsPanel(view?: Window): CustomElementConstructor;
export function createPacsPanel(config?: PacsPanelConfig, doc?: Document): PacsPanelElement;

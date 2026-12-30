export interface StageResult {
  description?: string;
  /** Supply the name separately when the file is generated on download. */
  filename?: string;
  /** Exclude this source from archives, result handoffs and format suggestions. */
  isInput?: boolean;
  /** Same-format copy for another app only. A getter runs on Open. Set null to keep this row download-only. */
  handoffFile?: File | null;
  /** Narrow the same-site destinations that accept this result's format. */
  canOpenIn?(path: string): boolean;
  visible?: boolean;
  viewable?: boolean;
  /** Renders an Edit button that opens the result in the mask editor. */
  editable?: boolean;
  /** Labels the row `… (edited)`. */
  edited?: boolean;
  [key: string]: unknown;
}

export interface ResultListOptions<Result extends StageResult = StageResult> {
  element?: string | HTMLElement | null;
  stageLabels?: Record<string, string>;
  archive?(list: HTMLElement, results: Result[]): void;
  onView?(stage: string, result: Result | undefined): void;
  onVisibilityChange?(stage: string, visible: boolean, result: Result, input: HTMLInputElement): void;
  onDownload?(stage: string, result: Result | undefined): void;
  onEdit?(stage: string, result: Result): void;
}

export interface ResultListElement<Result extends StageResult = StageResult> extends HTMLElement {
  stageLabels: Record<string, string>;
  /** Settles after the current render has wired its optional handoff and local save controls. */
  readonly actionsReady: Promise<void>;
  render(results?: Record<string, Result>, stageOrder?: string[]): void;
  /** Whether another app on this site accepts the format, e.g. CSV. */
  canOpen(format: string): boolean;
  /** Disables every Edit button while an edit session is open. */
  setEditingEnabled(enabled: boolean): void;
  setActive(stage: string | null): void;
}

export function defineResultList(view?: Window): CustomElementConstructor;
export function createResultList<Result extends StageResult = StageResult>(options?: ResultListOptions<Result>, doc?: Document): ResultListElement<Result>;

declare global {
  interface HTMLElementTagNameMap {
    'nd-result-list': ResultListElement;
  }
}

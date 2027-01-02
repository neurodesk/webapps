import { InvalidDicomError, parseDicomBuffer } from './dicom-parser.ts';
import {
  formatTag,
  formatTagPath,
  getDicomSpec,
  isPrivateTag,
  lookupDictEntry,
  lookupUid,
  parseTagString,
  tagDisplayName,
  tagNameFromId,
} from './spec-loader.ts';
import { isVmValid, validateVrValue } from './vr-validator.ts';
import type {
  AttributeSpec,
  ConditionOperatorCode,
  ConditionSpec,
  ConditionTypeCode,
  DicomDataset,
  DicomDictionary,
  DicomElement,
  DicomStandardSpec,
  ErrorScope,
  FileMetadataSummary,
  FileValidationResult,
  IodModuleRef,
  ModuleDefinition,
  ModuleValidationSummary,
  ParsedDicomFile,
  SeriesValidationSummary,
  TagError,
  ValidationFinding,
  ValidationOptions,
  ValidationReport,
  ValidationStatus,
} from './types.ts';

const TAG_SOP_CLASS_UID = 0x00080016;
const TAG_MODALITY = 0x00080060;
const TAG_SERIES_DESC = 0x0008103e;
const TAG_STUDY_UID = 0x0020000d;
const TAG_SERIES_UID = 0x0020000e;
const TAG_SERIES_NUM = 0x00200011;
const TAG_INSTANCE_NUM = 0x00200013;
const TAG_SAMPLES_PER_PIXEL = 0x00280002;
const TAG_PHOTOMETRIC = 0x00280004;
const TAG_NUM_FRAMES = 0x00280008;
const TAG_ROWS = 0x00280010;
const TAG_COLUMNS = 0x00280011;
const TAG_BITS_ALLOCATED = 0x00280100;
const TAG_SHARED_FUNC_GROUP = 0x52009229;
const TAG_PER_FRAME_FUNC_GROUP = 0x52009230;
const TAG_PIXEL_DATA = 0x7fe00010;

interface DicomTagId {
  tag: number;
  parents: number[] | null;
  key: string;
}

interface LazyItemsWrapper {
  __lazyItems: true;
  items: ModuleDefinition;
  groupMacros: Record<string, IodModuleRef> | null;
}

type ExpandedModuleMap = Record<string, unknown>;

interface DatasetStackItem {
  dataset: DicomDataset;
  tag: number | string | null;
  stack: number[] | null;
  inFuncGroup: boolean;
  unexpectedTags: Map<string, DicomTagId>;
}

function makeTagId(tag: number, parents: number[] | null): DicomTagId {
  const cleanParents = parents && parents.length > 0 ? parents.slice() : null;
  return {
    tag,
    parents: cleanParents,
    key: formatTagPath(tag, cleanParents),
  };
}

function compareTagIds(a: DicomTagId, b: DicomTagId): number {
  if (a.parents && b.parents) {
    const len = Math.min(a.parents.length, b.parents.length);
    for (let i = 0; i < len; i++) {
      if (a.parents[i] !== b.parents[i]) return a.parents[i] - b.parents[i];
    }
    if (a.parents.length !== b.parents.length) return a.parents.length - b.parents.length;
    return a.tag - b.tag;
  }
  if (a.parents) {
    return a.parents[0] - b.tag || 1;
  }
  if (b.parents) {
    return a.tag - b.parents[0] || -1;
  }
  return a.tag - b.tag;
}

function tagErrorsEqual(a: TagError | undefined, b: TagError | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.type === b.type &&
    a.code === b.code &&
    a.scope === b.scope &&
    JSON.stringify(a.context ?? null) === JSON.stringify(b.context ?? null)
  );
}

function isUserDefinedConditionType(ctype: ConditionTypeCode | undefined): boolean {
  return ctype === 'U' || ctype === 'UF' || ctype === 'US';
}

export function conditionToString(cond: ConditionSpec, dictionary: DicomDictionary): string {
  if (cond.and && cond.and.length > 0) {
    return cond.and.map((c) => conditionToString(c, dictionary)).join(' and ');
  }
  if (cond.or && cond.or.length > 0) {
    return cond.or.map((c) => conditionToString(c, dictionary)).join(' or ');
  }
  let result = '';
  if (cond.tag) {
    const entry = dictionary[cond.tag];
    result = entry?.name ?? cond.tag;
    if (cond.index && cond.index > 0) {
      result += `[${cond.index}]`;
    }
  }
  if (!cond.op) return result;
  if (cond.op === '+') return `${result} exists`;
  if (cond.op === '++') return `${result} exists and has a value`;
  if (cond.op === '-') return `${result} is not present`;
  if (cond.op === '=>') {
    const target = cond.values?.[0];
    if (typeof target === 'number') {
      return `${result} points to ${tagNameFromId(target, dictionary)}`;
    }
    return `${result} points to ${String(target ?? '')}`;
  }
  if (cond.op === '!0') return `${result} is non-zero`;
  if (!cond.values || cond.values.length === 0) return result;
  if (cond.op === '=') {
    const vals = cond.values.map((v) => `"${String(v)}"`);
    const joined = vals.length > 1 ? `${vals.slice(0, -1).join(', ')} or ${vals[vals.length - 1]}` : vals[0];
    return `${result} is equal to ${joined}`;
  }
  if (cond.op === '!=') {
    const vals = cond.values.map((v) => `"${String(v)}"`);
    const joined = vals.length > 1 ? `${vals.slice(0, -1).join(', ')} and ${vals[vals.length - 1]}` : vals[0];
    return `${result} is not equal to ${joined}`;
  }
  if (cond.op === '<') return `${result} is less than ${String(cond.values[0])}`;
  if (cond.op === '>') return `${result} is greater than ${String(cond.values[0])}`;
  return result;
}

export function formatTagErrorMessage(
  error: TagError,
  dictionary: DicomDictionary,
): { message: string; expected: string; actual: string } {
  let postfix = '';
  if (error.scope === 'SharedFuncGroup') {
    postfix = ' in Shared Functional Groups Sequence';
  } else if (error.scope === 'PerFrameFuncGroup') {
    postfix = ' in Per-frame Functional Groups Sequence';
  } else if (error.scope === 'BothFuncGroups') {
    postfix = ' in both Shared and Per-frame Functional Groups Sequences';
  }

  switch (error.code) {
    case 'TagMissing': {
      let msg = `Type ${error.type} tag is missing${postfix}`;
      let expected = `Present (Type ${error.type})`;
      if (error.context?.cond) {
        const c = error.context.cond;
        if (!isUserDefinedConditionType(c.type)) {
          const condText = conditionToString(c, dictionary);
          msg += ` (required when ${condText})`;
          expected = `Required when ${condText}`;
        }
      }
      return { message: msg, expected, actual: 'Missing' };
    }
    case 'TagEmpty':
      return {
        message: `Type ${error.type} tag is empty`,
        expected: `Non-empty value (Type ${error.type})`,
        actual: 'Empty',
      };
    case 'TagUnexpected':
      return {
        message: `Unexpected tag not allowed in this IOD/module${postfix}`,
        expected: 'Not present in IOD/module',
        actual: 'Present',
      };
    case 'TagNotAllowed': {
      let msg = `Tag is not allowed${postfix}`;
      let expected = 'Absent';
      if (error.context?.cond && !isUserDefinedConditionType(error.context.cond.type)) {
        const condText = conditionToString(error.context.cond, dictionary);
        msg += ` by condition: ${condText}`;
        expected = `Not allowed when ${condText}`;
      }
      return { message: msg, expected, actual: 'Present' };
    }
    case 'EnumValueNotAllowed': {
      const allowed = (error.context?.allowed ?? []).map(String).join(', ');
      const actual = String(error.context?.value ?? '');
      return {
        message: `Value '${actual}' is not an allowed enumerated value`,
        expected: allowed || 'Allowed enumerated value',
        actual,
      };
    }
    case 'InvalidValue': {
      const vr = error.context?.VR ?? '';
      const actual = String(error.context?.value ?? '');
      return {
        message: `Invalid value '${actual}' for VR ${vr}`,
        expected: `Valid ${vr} representation`,
        actual,
      };
    }
    case 'InvalidSequence':
      return {
        message: 'Element is not a valid DICOM sequence (SQ)',
        expected: 'VR SQ sequence',
        actual: 'Non-SQ element',
      };
    default:
      return { message: '', expected: '', actual: '' };
  }
}

class FunctionalGroupState {
  sharedResults = new Map<string, Map<string, { tagId: DicomTagId; error: TagError }>>();
  checkedModules = new Set<string>();

  clear(): void {
    this.sharedResults.clear();
    this.checkedModules.clear();
  }

  combined(
    moduleName: string,
    seqTag: DicomTagId,
    perFrame: Map<string, { tagId: DicomTagId; error: TagError }>,
  ): Map<string, { tagId: DicomTagId; error: TagError }> {
    const result = new Map<string, { tagId: DicomTagId; error: TagError }>();
    const shared = this.sharedResults.get(moduleName) ?? new Map<string, { tagId: DicomTagId; error: TagError }>();

    if (shared.size === 0 && perFrame.size === 0) {
      result.set(seqTag.key, {
        tagId: seqTag,
        error: {
          type: 'Undefined',
          code: 'TagNotAllowed',
          scope: 'BothFuncGroups',
        },
      });
      return result;
    }

    for (const [key, entry] of shared.entries()) {
      const { tagId, error } = entry;
      const pfParents = [TAG_PER_FRAME_FUNC_GROUP, ...(tagId.parents ? tagId.parents.slice(1) : [])];
      const pfTag = makeTagId(tagId.tag, pfParents);
      const pfEntry = perFrame.get(pfTag.key);

      if (pfEntry && tagErrorsEqual(pfEntry.error, error)) {
        result.set(key, entry);
        perFrame.delete(pfTag.key);
      } else if (error.code === 'TagMissing') {
        const handled: string[] = [];
        for (const [pfKey, pfVal] of perFrame.entries()) {
          const tailParents = pfVal.tagId.parents?.slice(1) ?? [];
          if (tailParents.includes(tagId.tag)) {
            result.set(pfKey, pfVal);
            handled.push(pfKey);
          }
        }
        for (const hk of handled) perFrame.delete(hk);
      } else {
        result.set(key, entry);
      }
    }

    for (const [pfKey, pfEntry] of perFrame.entries()) {
      const { tagId, error } = pfEntry;
      if (error.code === 'TagMissing') {
        const handled: string[] = [];
        for (const [sKey, sVal] of shared.entries()) {
          const tailParents = sVal.tagId.parents?.slice(1) ?? [];
          if (tailParents.includes(tagId.tag)) {
            result.set(sKey, sVal);
            handled.push(sKey);
          }
        }
        for (const hk of handled) shared.delete(hk);
      } else {
        result.set(pfKey, pfEntry);
      }
    }

    return result;
  }
}

function createStackItem(
  dataset: DicomDataset,
  tag: number | null = null,
  parentStack: number[] | null = null,
  inFuncGroup = false,
): DatasetStackItem {
  let effectiveInFuncGroup = inFuncGroup;
  if (!effectiveInFuncGroup && tag !== null) {
    effectiveInFuncGroup = tag === TAG_SHARED_FUNC_GROUP || tag === TAG_PER_FRAME_FUNC_GROUP;
  }
  let stack: number[] | null = parentStack;
  if (tag !== null) {
    stack = parentStack ? [...parentStack, tag] : [tag];
  }
  const unexpectedTags = new Map<string, DicomTagId>();
  for (const elemTag of dataset.keys()) {
    if (!isPrivateTag(elemTag)) {
      const tid = makeTagId(elemTag, stack);
      unexpectedTags.set(tid.key, tid);
    }
  }
  return {
    dataset,
    tag,
    stack,
    inFuncGroup: effectiveInFuncGroup,
    unexpectedTags,
  };
}

class IodValidatorEngine {
  private readonly dataset: DicomDataset;
  private readonly spec: DicomStandardSpec;
  private readonly suppressVrWarnings: boolean;
  private readonly stack: DatasetStackItem[];
  private readonly funcGroupInfo = new FunctionalGroupState();

  status: ValidationStatus = 'Passed';
  sopClassUid = '';
  iodTitle = '';
  errorCount = 0;
  moduleErrors = new Map<string, Map<string, { tagId: DicomTagId; error: TagError }>>();
  moduleSummaries: ModuleValidationSummary[] = [];
  moduleSectionRefs = new Map<string, string>();

  constructor(dataset: DicomDataset, spec: DicomStandardSpec, suppressVrWarnings: boolean) {
    this.dataset = dataset;
    this.spec = spec;
    this.suppressVrWarnings = suppressVrWarnings;
    this.stack = [createStackItem(dataset)];
  }

  validate(): void {
    const sopElem = this.dataset.get(TAG_SOP_CLASS_UID);
    const sopVal = sopElem && typeof sopElem.value === 'string' ? sopElem.value.trim() : '';
    this.sopClassUid = sopVal;

    if (!sopVal) {
      this.status = 'MissingSOPClassUID';
      this.errorCount = 1;
      return;
    }

    const iodInfo = this.spec.iods[sopVal];
    if (!iodInfo) {
      this.status = 'UnknownSOPClassUID';
      this.errorCount = 1;
      return;
    }

    this.iodTitle = iodInfo.title;
    const maybeExisting = this.getMaybeExistingModules(iodInfo.modules);

    for (const [moduleName, modRef] of Object.entries(iodInfo.modules)) {
      this.moduleSectionRefs.set(moduleName, modRef.ref);
      this.stack[this.stack.length - 1].tag = moduleName;
      const { errors, presence } = this.validateModule(
        modRef,
        moduleName,
        maybeExisting,
        iodInfo.group_macros ?? {},
      );
      const usageChar = (modRef.use?.[0] ?? 'U') as 'M' | 'C' | 'U';
      const errSize = errors.size;
      if (errSize > 0) {
        this.addModuleErrors(moduleName, errors);
        this.status = 'Failed';
      }
      this.moduleSummaries.push({
        name: moduleName,
        sectionRef: modRef.ref,
        usage: modRef.use,
        usageCode: usageChar === 'M' || usageChar === 'C' ? usageChar : 'U',
        status: errSize > 0 ? 'error' : presence,
        errorCount: errSize,
        isFunctionalGroup: false,
      });
    }

    const topUnexpected = this.stack[this.stack.length - 1].unexpectedTags;
    if (topUnexpected.size > 0) {
      const unexpectedErrors = new Map<string, { tagId: DicomTagId; error: TagError }>();
      for (const [key, tagId] of topUnexpected.entries()) {
        unexpectedErrors.set(key, {
          tagId,
          error: { type: 'Undefined', code: 'TagUnexpected', scope: 'General' },
        });
      }
      this.addModuleErrors('General', unexpectedErrors);
    }

    // Add functional group macro summaries for macros that had errors
    if (iodInfo.group_macros) {
      for (const [macroName, macroRef] of Object.entries(iodInfo.group_macros)) {
        this.moduleSectionRefs.set(macroName, macroRef.ref);
        const macroErrs = this.moduleErrors.get(macroName);
        if (macroErrs && macroErrs.size > 0) {
          const usageChar = (macroRef.use?.[0] ?? 'C') as 'M' | 'C' | 'U';
          this.moduleSummaries.push({
            name: macroName,
            sectionRef: macroRef.ref,
            usage: macroRef.use,
            usageCode: usageChar === 'M' || usageChar === 'C' ? usageChar : 'U',
            status: 'error',
            errorCount: macroErrs.size,
            isFunctionalGroup: true,
          });
        }
      }
    }
  }

  private addModuleErrors(
    moduleName: string,
    errors: Map<string, { tagId: DicomTagId; error: TagError }>,
  ): void {
    let existing = this.moduleErrors.get(moduleName);
    if (!existing) {
      existing = new Map();
      this.moduleErrors.set(moduleName, existing);
    }
    const before = existing.size;
    for (const [k, v] of errors.entries()) {
      existing.set(k, v);
    }
    this.errorCount += existing.size - before;
  }

  private get inSharedGroup(): boolean {
    return this.stack[this.stack.length - 1].tag === TAG_SHARED_FUNC_GROUP;
  }

  private get inPerFrameGroup(): boolean {
    return this.stack[this.stack.length - 1].tag === TAG_PER_FRAME_FUNC_GROUP;
  }

  private validateModule(
    module: IodModuleRef,
    moduleName: string,
    maybeExistingModules: Map<string, Set<string>>,
    groupMacros: Record<string, IodModuleRef> | null = null,
  ): {
    errors: Map<string, { tagId: DicomTagId; error: TagError }>;
    presence: ModuleValidationSummary['status'];
  } {
    const usage = module.use;
    const moduleInfo = this.getModuleInfo(module.ref, groupMacros);
    const condition = module.cond;
    let isShared = false;
    let isPerFrame = false;

    if (groupMacros === null) {
      if (this.funcGroupInfo.checkedModules.has(moduleName)) {
        return { errors: new Map(), presence: 'present' };
      }
      isShared = this.inSharedGroup;
      if (!isShared) {
        isPerFrame = this.inPerFrameGroup;
      }
    }

    let required = false;
    let allowed = true;
    let scope: ErrorScope = 'General';

    if (condition?.type && condition.type.includes('F') && isShared) {
      required = false;
      allowed = false;
      scope = 'SharedFuncGroup';
    } else if (condition?.type && condition.type.includes('S') && isPerFrame) {
      required = false;
      allowed = false;
      scope = 'PerFrameFuncGroup';
    } else if (usage[0] === 'M') {
      required = true;
    } else if (usage[0] === 'U') {
      required = false;
    } else if (condition) {
      [required, allowed] = this.objectIsRequiredOrAllowed(condition);
    } else {
      required = false;
    }

    if (required) {
      const result = this.validateAttributes(moduleInfo, false);
      if (groupMacros !== null) {
        return { errors: result, presence: result.size > 0 ? 'error' : 'present' };
      }
      if (isShared) {
        this.funcGroupInfo.sharedResults.set(moduleName, result);
        return { errors: new Map(), presence: 'present' };
      }
      if (isPerFrame) {
        if (this.funcGroupInfo.sharedResults.has(moduleName)) {
          const firstTagStr = Object.keys(moduleInfo).find((k) => k.startsWith('('));
          const seqTag = firstTagStr ? this.tagIdFromString(firstTagStr) : makeTagId(0, this.currentParents());
          const combined = this.funcGroupInfo.combined(moduleName, seqTag, result);
          return { errors: combined, presence: combined.size > 0 ? 'error' : 'present' };
        }
        return { errors: result, presence: result.size > 0 ? 'error' : 'present' };
      }
    }

    if (!maybeExistingModules.has(module.ref)) {
      return { errors: new Map(), presence: allowed ? 'optional-absent' : 'not-allowed' };
    }

    if (maybeExistingModules.size > 0 && !this.doesModuleStronglyExist(module.ref, maybeExistingModules)) {
      return { errors: new Map(), presence: 'optional-absent' };
    }

    if (!allowed) {
      const errors = new Map<string, { tagId: DicomTagId; error: TagError }>();
      const top = this.stack[this.stack.length - 1];
      for (const key of Object.keys(moduleInfo)) {
        if (!key.startsWith('(')) continue;
        const tagId = this.tagIdFromString(key);
        if (top.dataset.has(tagId.tag)) {
          errors.set(tagId.key, {
            tagId,
            error: { type: 'Undefined', code: 'TagNotAllowed', scope },
          });
          top.unexpectedTags.delete(tagId.key);
        }
      }
      return { errors, presence: errors.size > 0 ? 'error' : 'not-allowed' };
    }

    const errors = this.validateAttributes(moduleInfo, false);
    return { errors, presence: errors.size > 0 ? 'error' : 'present' };
  }

  private validateAttributes(
    attributes: ExpandedModuleMap,
    reportUnexpectedTags: boolean,
  ): Map<string, { tagId: DicomTagId; error: TagError }> {
    const errors = new Map<string, { tagId: DicomTagId; error: TagError }>();
    const top = this.stack[this.stack.length - 1];

    for (const [key, rawAttr] of Object.entries(attributes)) {
      if (key === 'modules') {
        this.validateFuncGroupModules(rawAttr as Record<string, IodModuleRef>);
        continue;
      }
      if (!key.startsWith('(')) continue;

      const attribute = rawAttr as AttributeSpec & { items?: LazyItemsWrapper | ModuleDefinition };
      const tagId = this.tagIdFromString(key);
      const tagError = this.validateAttribute(tagId, attribute);
      if (tagError) {
        errors.set(tagId.key, { tagId, error: tagError });
      }
      top.unexpectedTags.delete(tagId.key);

      if (attribute.items) {
        const dataElem = top.dataset.get(tagId.tag);
        if (!dataElem) continue;
        if (dataElem.vr !== 'SQ' || !Array.isArray(dataElem.value)) {
          errors.set(tagId.key, {
            tagId,
            error: { type: 'Undefined', code: 'InvalidSequence', scope: 'General' },
          });
          continue;
        }
        const sqItems = dataElem.value as DicomDataset[];
        for (const sqItemDataset of sqItems) {
          this.stack.push(
            createStackItem(sqItemDataset, tagId.tag, top.stack, top.inFuncGroup),
          );
          const itemAttr = attribute.items;
          let groupMacros: Record<string, IodModuleRef> | null = null;
          let itemsDef: ModuleDefinition;
          if ('__lazyItems' in itemAttr && itemAttr.__lazyItems === true) {
            const lazy = itemAttr as LazyItemsWrapper;
            groupMacros = lazy.groupMacros;
            itemsDef = lazy.items;
          } else {
            itemsDef = itemAttr as ModuleDefinition;
          }
          const expandedItems = this.expandedModuleInfo(itemsDef, groupMacros, true);
          const nestedErrors = this.validateAttributes(expandedItems, true);
          for (const [nk, nv] of nestedErrors.entries()) {
            errors.set(nk, nv);
          }
          this.stack.pop();
        }
      }
    }

    if (reportUnexpectedTags) {
      for (const [uk, utid] of top.unexpectedTags.entries()) {
        errors.set(uk, {
          tagId: utid,
          error: { type: 'Undefined', code: 'TagUnexpected', scope: 'General' },
        });
      }
    }

    return errors;
  }

  private validateFuncGroupModules(modules: Record<string, IodModuleRef>): void {
    if (this.inSharedGroup) {
      this.funcGroupInfo.clear();
    }
    const maybeExisting = this.getMaybeExistingModules(modules);
    for (const [moduleName, modRef] of Object.entries(modules)) {
      this.moduleSectionRefs.set(moduleName, modRef.ref);
      const { errors } = this.validateModule(modRef, moduleName, maybeExisting, null);
      if (errors.size > 0) {
        this.addModuleErrors(moduleName, errors);
        this.status = 'Failed';
      }
    }
  }

  private validateAttribute(tagId: DicomTagId, attribute: AttributeSpec): TagError | null {
    const attributeType = attribute.type;
    // Ignore pixel data and tags >= 0x7FE00010, matching dicom-validator.
    if (tagId.tag >= TAG_PIXEL_DATA) {
      return null;
    }

    const top = this.stack[this.stack.length - 1];
    const dataElem = top.dataset.get(tagId.tag);
    const hasTag = dataElem !== undefined;

    const error: TagError = {
      type: attributeType,
      code: 'NoError',
      scope: 'General',
      context: {},
    };

    const valueRequired = attributeType === '1' || attributeType === '1C';
    let tagRequired = false;
    let tagAllowed = true;

    if (attributeType === '1' || attributeType === '2') {
      tagRequired = true;
      tagAllowed = true;
    } else if (attribute.cond) {
      error.context = { cond: attribute.cond };
      [tagRequired, tagAllowed] = this.objectIsRequiredOrAllowed(attribute.cond);
    }

    if (!hasTag && tagRequired) {
      error.code = 'TagMissing';
    } else if (hasTag && !tagAllowed) {
      error.code = 'TagNotAllowed';
    } else if (hasTag && dataElem) {
      const val = dataElem.value;
      const vr = dataElem.vr;
      // Match pydicom/dicom-validator 0.9.1 empty-value semantics (H1):
      // - PN is decoded as PersonName (neither None nor str), so pydicom does not flag TagEmpty.
      // - Zero-length binary (OB/OW/OF/OD/OL/OV/UN), empty string, null, and empty SQ trigger TagEmpty.
      const isEmptyValue =
        vr === 'PN'
          ? false
          : val === null ||
            val === '' ||
            (val instanceof Uint8Array && val.byteLength === 0) ||
            (vr === 'SQ' && Array.isArray(val) && val.length === 0);

      if (valueRequired && isEmptyValue) {
        error.code = 'TagEmpty';
      }

      if (val !== null && (typeof val !== 'string' || val.length > 0)) {
        const valuesList = Array.isArray(val) ? val : [val];
        const rawStrings = dataElem.rawStrings;

        for (let i = 0; i < valuesList.length; i++) {
          const v = valuesList[i];
          const rawStr = rawStrings && rawStrings[i] !== undefined ? rawStrings[i] : undefined;
          if (attribute.enums) {
            for (const enumRule of attribute.enums) {
              if (enumRule.index !== undefined && Number(enumRule.index) !== i + 1) {
                continue;
              }
              if (enumRule.cond && !this.objectIsRequiredOrAllowed(enumRule.cond)[0]) {
                continue;
              }
              if (!this.valueInEnumList(v, enumRule.val, rawStr)) {
                error.code = 'EnumValueNotAllowed';
                error.context = {
                  ...(error.context ?? {}),
                  value: rawStr ?? v,
                  allowed: enumRule.val,
                };
              }
            }
          }

          if (!this.suppressVrWarnings && error.code === 'NoError') {
            let checkVal: unknown = v;
            if (vr === 'DS' || vr === 'IS') {
              checkVal = rawStr !== undefined ? rawStr : String(v);
            }
            const vrRes = validateVrValue(vr, checkVal);
            if (!vrRes.valid) {
              error.code = 'InvalidValue';
              error.context = {
                ...(error.context ?? {}),
                value: checkVal,
                VR: vr,
                reason: vrRes.reason,
              };
            }
          }
        }
      }
    }

    return error.code !== 'NoError' ? error : null;
  }

  private valueInEnumList(val: unknown, allowed: Array<string | number>, rawStr?: string): boolean {
    for (const candidate of allowed) {
      if (typeof candidate === 'string') {
        // Match pydicom DSfloat/IS equality against string enums: compare exact original text
        // so e.g. RescaleSlope '1.0', '1E0', '+1' do not falsely match enum '1'.
        if (rawStr !== undefined) {
          if (rawStr === candidate) return true;
        } else if (typeof val === 'string' && val === candidate) {
          return true;
        }
      } else if (typeof candidate === 'number') {
        if (typeof val === 'number' && val === candidate) return true;
      }
    }
    return false;
  }

  private objectIsRequiredOrAllowed(condition: ConditionSpec): [boolean, boolean] {
    const ctype = condition.type;
    if (isUserDefinedConditionType(ctype)) {
      return [false, true];
    }
    const matches = this.compositeObjectMatchesCondition(condition);
    if (matches) {
      if (ctype === 'NU') return [false, false];
      return [true, true];
    }
    const allowed =
      ctype === 'MU' ||
      ctype === 'NU' ||
      (ctype === 'MC' &&
        condition.other_cond !== undefined &&
        this.compositeObjectMatchesCondition(condition.other_cond));
    return [false, allowed];
  }

  private compositeObjectMatchesCondition(condition: ConditionSpec): boolean {
    if (condition.and && condition.and.length > 0) {
      return condition.and.every((c) => this.compositeObjectMatchesCondition(c));
    }
    if (condition.or && condition.or.length > 0) {
      return condition.or.some((c) => this.compositeObjectMatchesCondition(c));
    }
    return this.matchesCondition(condition);
  }

  private matchesCondition(condition: ConditionSpec): boolean {
    if (!condition.tag || !condition.op) return false;
    const tagId = this.tagIdFromString(condition.tag);
    const op = condition.op;

    if (op === '+') {
      return this.lookupTag(tagId) !== null;
    }
    if (op === '-') {
      return this.lookupTag(tagId) === null;
    }

    const elem = this.lookupTag(tagId);
    if (!elem) return false;

    const index = condition.index ?? 0;
    let tagValue: unknown = null;

    if (elem.vm > 1 && Array.isArray(elem.value)) {
      if (index === 0) {
        tagValue = elem.value[0];
      } else if (index <= elem.vm) {
        tagValue = elem.value[index - 1];
      }
    } else if (index <= elem.vm) {
      tagValue = Array.isArray(elem.value) ? elem.value[0] : elem.value;
    }

    if (tagValue === null || tagValue === undefined) {
      return false;
    }

    if (op === '++') {
      return true;
    }

    if (op === '!0') {
      if (typeof tagValue === 'string' && tagValue.trim() === '') return false;
      const n = Number(tagValue);
      return Number.isFinite(n) && n !== 0;
    }

    return this.tagMatches(tagValue, op, condition.values ?? []);
  }

  private tagMatches(
    tagValue: unknown,
    operator: ConditionOperatorCode,
    rawValues: Array<string | number>,
  ): boolean {
    if (rawValues.length === 0) return false;

    // Coerce values to tagValue's type, mirroring Python's `[type(tag_value)(v) for v in values]`.
    const coerced: Array<string | number | bigint> = [];
    if (typeof tagValue === 'number') {
      for (const v of rawValues) {
        if (typeof v === 'string' && v.trim() === '') return false;
        const n = Number(v);
        if (Number.isNaN(n)) return false;
        coerced.push(n);
      }
    } else if (typeof tagValue === 'bigint') {
      for (const v of rawValues) {
        if (typeof v === 'string' && v.trim() === '') return false;
        try {
          coerced.push(BigInt(v));
        } catch {
          return false;
        }
      }
    } else {
      const strTag = String(tagValue);
      for (const v of rawValues) {
        coerced.push(String(v));
      }
      if (operator === '=' || operator === '=>') return coerced.includes(strTag);
      if (operator === '!=') return !coerced.includes(strTag);
      if (operator === '>') return strTag > String(coerced[0]);
      if (operator === '<') return strTag < String(coerced[0]);
      return false;
    }

    if (operator === '=' || operator === '=>') {
      return coerced.includes(tagValue as number | bigint);
    }
    if (operator === '!=') {
      return !coerced.includes(tagValue as number | bigint);
    }
    if (operator === '>') {
      return (tagValue as number | bigint) > (coerced[0] as number | bigint);
    }
    if (operator === '<') {
      return (tagValue as number | bigint) < (coerced[0] as number | bigint);
    }
    return false;
  }

  private getMaybeExistingModules(modules: Record<string, IodModuleRef>): Map<string, Set<string>> {
    const maybeExisting = new Map<string, Set<string>>();
    for (const mod of Object.values(modules)) {
      const moduleInfo = this.getModuleInfo(mod.ref);
      const existingTags = this.getExistingTagsOfModule(moduleInfo);
      if (existingTags.size > 0) {
        maybeExisting.set(mod.ref, existingTags);
      }
    }
    return maybeExisting;
  }

  private doesModuleStronglyExist(
    aModuleRef: string,
    maybeExistingModules: Map<string, Set<string>>,
  ): boolean {
    const aTags = maybeExistingModules.get(aModuleRef);
    if (!aTags || aTags.size === 0) return false;
    const onlyInA = new Set(aTags);
    for (const [bRef, bTags] of maybeExistingModules.entries()) {
      if (bRef === aModuleRef) continue;
      for (const t of bTags) onlyInA.delete(t);
      if (onlyInA.size === 0) return false;
    }
    return true;
  }

  private getExistingTagsOfModule(moduleInfo: ExpandedModuleMap): Set<string> {
    const existing = new Set<string>();
    const top = this.stack[this.stack.length - 1];
    for (const key of Object.keys(moduleInfo)) {
      if (!key.startsWith('(')) continue;
      const tid = this.tagIdFromString(key);
      if (top.dataset.has(tid.tag)) {
        existing.add(tid.key);
      }
    }
    return existing;
  }

  private lookupTagInFuncGroup(tag: DicomTagId, seqTag: number): DicomElement | null {
    const rootDataset = this.stack[0].dataset;
    const fgElem = rootDataset.get(seqTag);
    if (!fgElem || fgElem.vr !== 'SQ' || !Array.isArray(fgElem.value) || fgElem.value.length === 0) {
      return null;
    }
    const seqItem = fgElem.value[0] as DicomDataset;
    if (seqItem.has(tag.tag)) {
      return seqItem.get(tag.tag) ?? null;
    }
    for (const subElem of seqItem.values()) {
      if (subElem.vr !== 'SQ' || !Array.isArray(subElem.value) || subElem.value.length === 0) {
        continue;
      }
      const item = subElem.value[0] as DicomDataset;
      if (item.has(tag.tag)) {
        return item.get(tag.tag) ?? null;
      }
    }
    return null;
  }

  private lookupTagInFuncGroups(tag: DicomTagId): DicomElement | null {
    if (!tag.parents || tag.parents.length === 0) return null;
    const primary = this.lookupTagInFuncGroup(tag, tag.parents[0]);
    if (primary) return primary;
    const otherGroup = tag.parents[0] === TAG_SHARED_FUNC_GROUP ? TAG_PER_FRAME_FUNC_GROUP : TAG_SHARED_FUNC_GROUP;
    return this.lookupTagInFuncGroup(tag, otherGroup);
  }

  private lookupTag(tag: DicomTagId): DicomElement | null {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const found = this.stack[i].dataset.get(tag.tag);
      if (found) return found;
    }
    if (this.stack[this.stack.length - 1].inFuncGroup) {
      return this.lookupTagInFuncGroups(tag);
    }
    return null;
  }

  private currentParents(): number[] | null {
    if (this.stack.length <= 1) return null;
    return this.stack.slice(1).map((item) => (typeof item.tag === 'number' ? item.tag : 0));
  }

  private tagIdFromString(tagStr: string): DicomTagId {
    return makeTagId(parseTagString(tagStr), this.currentParents());
  }

  private getModuleInfo(
    moduleRef: string,
    groupMacros: Record<string, IodModuleRef> | null = null,
  ): ExpandedModuleMap {
    const def = this.spec.modules[moduleRef];
    if (!def) return {};
    return this.expandedModuleInfo(def, groupMacros, false);
  }

  private expandedModuleInfo(
    moduleInfo: ModuleDefinition,
    groupMacros: Record<string, IodModuleRef> | null,
    expandItems = false,
  ): ExpandedModuleMap {
    const expanded: ExpandedModuleMap = {};
    for (const [k, v] of Object.entries(moduleInfo)) {
      if (k === 'include' && Array.isArray(v)) {
        for (const info of v) {
          if (info.ref === 'FuncGroup') {
            if (groupMacros === null) continue;
            expanded.modules = groupMacros;
          } else {
            if (info.cond && !this.objectIsRequiredOrAllowed(info.cond)[0]) {
              continue;
            }
            Object.assign(expanded, this.getModuleInfo(info.ref, groupMacros));
          }
        }
      } else if (!expandItems && k === 'items' && v && typeof v === 'object') {
        expanded[k] = {
          __lazyItems: true,
          items: v as ModuleDefinition,
          groupMacros,
        } satisfies LazyItemsWrapper;
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        expanded[k] = this.expandedModuleInfo(v as ModuleDefinition, groupMacros, false);
      } else {
        expanded[k] = v;
      }
    }
    return expanded;
  }
}

function collectDatasetCounts(dataset: DicomDataset): { total: number; privateCount: number } {
  let total = 0;
  let privateCount = 0;
  for (const [tag, elem] of dataset.entries()) {
    total += 1;
    if (isPrivateTag(tag)) privateCount += 1;
    if (elem.vr === 'SQ' && Array.isArray(elem.value)) {
      for (const item of elem.value as DicomDataset[]) {
        const sub = collectDatasetCounts(item);
        total += sub.total;
        privateCount += sub.privateCount;
      }
    }
  }
  return { total, privateCount };
}

function collectAdvisories(
  dataset: DicomDataset,
  spec: DicomStandardSpec,
  fileId: string,
  fileName: string,
  filePath: string,
  seriesUid: string,
  iodTitle: string,
  sopClassUid: string,
  parents: number[] | null = null,
  out: ValidationFinding[] = [],
  seen = new Set<string>(),
): ValidationFinding[] {
  for (const [tag, elem] of dataset.entries()) {
    if (isPrivateTag(tag) || tag >= TAG_PIXEL_DATA) continue;
    const entry = lookupDictEntry(tag, spec.dictionary);
    const tagPath = formatTagPath(tag, parents);
    const tagId = formatTag(tag);
    const tagName = tagDisplayName(tag, spec.dictionary);

    if (entry) {
      if (entry.vm && elem.vr !== 'SQ' && elem.vm > 0 && !isVmValid(entry.vm, elem.vm)) {
        const key = `vm:${tagPath}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            id: `${fileId}::${key}`,
            fileId,
            fileName,
            filePath,
            seriesUid,
            iodTitle,
            sopClassUid,
            severity: 'warning',
            moduleName: 'PS3.6 Dictionary',
            sectionRef: 'PS3.6 Table 6-1',
            tagPath,
            tagId,
            tagName,
            tagType: 'Undefined',
            code: 'VmMismatch',
            scope: 'General',
            message: `Value multiplicity ${elem.vm} does not match PS3.6 VM ${entry.vm}`,
            expected: `VM ${entry.vm}`,
            actual: `${elem.vm} value${elem.vm === 1 ? '' : 's'}`,
          });
        }
      }

      if (entry.prop && entry.prop.includes('RET') && (tag & 0xffff) !== 0) {
        const key = `ret:${tagPath}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            id: `${fileId}::${key}`,
            fileId,
            fileName,
            filePath,
            seriesUid,
            iodTitle,
            sopClassUid,
            severity: 'warning',
            moduleName: 'PS3.6 Dictionary',
            sectionRef: 'PS3.6 Table 6-1',
            tagPath,
            tagId,
            tagName,
            tagType: 'Undefined',
            code: 'RetiredTag',
            scope: 'General',
            message: `Retired DICOM data element (${entry.prop})`,
            expected: 'Non-retired standard attribute',
            actual: `${tagId} (${entry.prop})`,
          });
        }
      }
    }

    if (elem.vr === 'SQ' && Array.isArray(elem.value)) {
      const nextParents = parents ? [...parents, tag] : [tag];
      // Cap advisory scan across large per-frame sequences to the first 2 frames for responsiveness.
      const items = elem.value as DicomDataset[];
      const limit = tag === TAG_PER_FRAME_FUNC_GROUP ? Math.min(items.length, 2) : items.length;
      for (let i = 0; i < limit; i++) {
        collectAdvisories(
          items[i],
          spec,
          fileId,
          fileName,
          filePath,
          seriesUid,
          iodTitle,
          sopClassUid,
          nextParents,
          out,
          seen,
        );
      }
    }
  }
  return out;
}

function getStringField(ds: DicomDataset, tag: number): string {
  const elem = ds.get(tag);
  if (!elem || elem.value === null) return '';
  return String(Array.isArray(elem.value) ? elem.value[0] : elem.value).trim();
}

function getNumberField(ds: DicomDataset, tag: number): number | null {
  const elem = ds.get(tag);
  if (!elem || elem.value === null) return null;
  const raw = Array.isArray(elem.value) ? elem.value[0] : elem.value;
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  return Number.isFinite(n) ? n : null;
}

function extractMetadata(parsed: ParsedDicomFile, sopClassUid: string, iodTitle: string): FileMetadataSummary {
  const ds = parsed.dataset;
  const counts = collectDatasetCounts(ds);
  const sopLookup = lookupUid(sopClassUid);
  const tsLookup = lookupUid(parsed.transferSyntaxUid);
  return {
    sopClassUid,
    sopClassName: sopLookup?.name ?? '',
    iodTitle: iodTitle || sopLookup?.name || 'Unknown IOD',
    modality: getStringField(ds, TAG_MODALITY),
    studyInstanceUid: getStringField(ds, TAG_STUDY_UID),
    seriesInstanceUid: getStringField(ds, TAG_SERIES_UID),
    seriesNumber: getStringField(ds, TAG_SERIES_NUM),
    seriesDescription: getStringField(ds, TAG_SERIES_DESC),
    instanceNumber: getStringField(ds, TAG_INSTANCE_NUM),
    transferSyntaxUid: parsed.transferSyntaxUid,
    transferSyntaxName: tsLookup?.name ?? '',
    rows: getNumberField(ds, TAG_ROWS),
    columns: getNumberField(ds, TAG_COLUMNS),
    numberOfFrames: Math.max(1, getNumberField(ds, TAG_NUM_FRAMES) ?? 1),
    bitsAllocated: getNumberField(ds, TAG_BITS_ALLOCATED),
    samplesPerPixel: getNumberField(ds, TAG_SAMPLES_PER_PIXEL),
    photometricInterpretation: getStringField(ds, TAG_PHOTOMETRIC),
    totalTagCount: counts.total,
    privateTagCount: counts.privateCount,
    hasPixelData: parsed.pixelData !== null,
    truncated: parsed.truncated,
  };
}

function emptyMetadata(fileId: string): FileMetadataSummary {
  return {
    sopClassUid: '',
    sopClassName: '',
    iodTitle: 'Invalid DICOM',
    modality: '',
    studyInstanceUid: '',
    seriesInstanceUid: `invalid:${fileId}`,
    seriesNumber: '',
    seriesDescription: '',
    instanceNumber: '',
    transferSyntaxUid: '',
    transferSyntaxName: '',
    rows: null,
    columns: null,
    numberOfFrames: 0,
    bitsAllocated: null,
    samplesPerPixel: null,
    photometricInterpretation: '',
    totalTagCount: 0,
    privateTagCount: 0,
    hasPixelData: false,
    truncated: false,
  };
}

export async function validateDicomBuffer(
  buffer: ArrayBuffer | Uint8Array,
  fileName: string,
  options: ValidationOptions = {},
  filePath = fileName,
  spec: DicomStandardSpec = getDicomSpec(),
  fileId = filePath,
): Promise<{ result: FileValidationResult; parsed: ParsedDicomFile | null }> {
  const forceRead = Boolean(options.forceRead);
  const suppressVrWarnings = Boolean(options.suppressVrWarnings);
  const checkAdvisories = options.checkAdvisories ?? true;
  const byteLength = buffer.byteLength;

  let parsed: ParsedDicomFile;
  try {
    parsed = await parseDicomBuffer(buffer, spec.dictionary, { forceRead });
  } catch (err) {
    const message = err instanceof InvalidDicomError ? err.message : `Not a valid DICOM file: ${String(err)}`;
    const metadata = emptyMetadata(fileId);
    const finding: ValidationFinding = {
      id: `${fileId}::invalid-file`,
      fileId,
      fileName,
      filePath,
      seriesUid: metadata.seriesInstanceUid,
      iodTitle: 'Invalid DICOM',
      sopClassUid: '',
      severity: 'error',
      moduleName: 'File Format',
      sectionRef: 'PS3.10',
      tagPath: '(0002,0000)',
      tagId: '(0002,0000)',
      tagName: 'DICOM File Meta Information',
      tagType: 'Undefined',
      code: 'InvalidFile',
      scope: 'General',
      message,
      expected: 'Valid DICOM Part 10 dataset',
      actual: 'Unreadable / missing DICM header',
    };
    return {
      parsed: null,
      result: {
        fileId,
        fileName,
        filePath,
        byteLength,
        sopClassUid: '',
        iodTitle: 'Invalid DICOM',
        status: 'InvalidFile',
        errors: 0, // Matches dicom-validator DicomFileValidator.validate_file (InvalidFile has errors=0)
        warnings: 0,
        moduleErrors: {},
        findings: [finding],
        modules: [],
        metadata,
      },
    };
  }

  const engine = new IodValidatorEngine(parsed.dataset, spec, suppressVrWarnings);
  engine.validate();

  const metadata = extractMetadata(parsed, engine.sopClassUid, engine.iodTitle);
  const seriesUid = metadata.seriesInstanceUid || `file:${fileId}`;
  const findings: ValidationFinding[] = [];
  const moduleErrorsOut: Record<string, Record<string, TagError>> = {};

  if (engine.status === 'MissingSOPClassUID') {
    findings.push({
      id: `${fileId}::missing-sop`,
      fileId,
      fileName,
      filePath,
      seriesUid,
      iodTitle: 'Missing SOP Class UID',
      sopClassUid: '',
      severity: 'error',
      moduleName: 'SOP Common',
      sectionRef: 'C.12.1',
      tagPath: '(0008,0016)',
      tagId: '(0008,0016)',
      tagName: 'SOP Class UID',
      tagType: '1',
      code: 'MissingSOPClassUID',
      scope: 'General',
      message: 'Missing SOP Class UID (0008,0016) — cannot determine IOD',
      expected: 'Valid SOP Class UID from PS3.4',
      actual: 'Missing',
    });
  } else if (engine.status === 'UnknownSOPClassUID') {
    findings.push({
      id: `${fileId}::unknown-sop`,
      fileId,
      fileName,
      filePath,
      seriesUid,
      iodTitle: metadata.sopClassName || 'Unknown SOP Class',
      sopClassUid: engine.sopClassUid,
      severity: 'error',
      moduleName: 'SOP Common',
      sectionRef: 'C.12.1',
      tagPath: '(0008,0016)',
      tagId: '(0008,0016)',
      tagName: 'SOP Class UID',
      tagType: '1',
      code: 'UnknownSOPClassUID',
      scope: 'General',
      message: `Unknown or retired SOP Class UID: ${engine.sopClassUid}`,
      expected: `Standard Storage SOP Class UID in DICOM ${spec.meta.edition}`,
      actual: engine.sopClassUid,
    });
  } else {
    for (const [moduleName, tagMap] of engine.moduleErrors.entries()) {
      const sorted = [...tagMap.values()].sort((a, b) => compareTagIds(a.tagId, b.tagId));
      const sectionRef = engine.moduleSectionRefs.get(moduleName) ?? (moduleName === 'General' ? 'PS3.3' : '');
      const rec: Record<string, TagError> = {};
      for (const { tagId, error } of sorted) {
        rec[tagId.key] = error;
        const formatted = formatTagErrorMessage(error, spec.dictionary);
        findings.push({
          id: `${fileId}::${moduleName}::${tagId.key}`,
          fileId,
          fileName,
          filePath,
          seriesUid,
          iodTitle: engine.iodTitle,
          sopClassUid: engine.sopClassUid,
          severity: 'error',
          moduleName,
          sectionRef,
          tagPath: tagId.key,
          tagId: formatTag(tagId.tag),
          tagName: tagDisplayName(tagId.tag, spec.dictionary),
          tagType: error.type,
          code: error.code,
          scope: error.scope,
          message: formatted.message,
          expected: formatted.expected,
          actual: formatted.actual,
        });
      }
      moduleErrorsOut[moduleName] = rec;
    }
  }

  let warningCount = 0;
  if (checkAdvisories) {
    if (parsed.truncated) {
      findings.push({
        id: `${fileId}::truncated`,
        fileId,
        fileName,
        filePath,
        seriesUid,
        iodTitle: metadata.iodTitle,
        sopClassUid: engine.sopClassUid,
        severity: 'warning',
        moduleName: 'File Format',
        sectionRef: 'PS3.10',
        tagPath: '(FFFE,E0DD)',
        tagId: '(FFFE,E0DD)',
        tagName: 'Data Stream',
        tagType: 'Undefined',
        code: 'TruncatedFile',
        scope: 'General',
        message: 'DICOM data stream ended unexpectedly before declared element or sequence length',
        expected: 'Complete DICOM byte stream',
        actual: `Truncated at ${byteLength} bytes`,
      });
      warningCount += 1;
    }
    if (engine.status !== 'MissingSOPClassUID') {
      const advisories = collectAdvisories(
        parsed.dataset,
        spec,
        fileId,
        fileName,
        filePath,
        seriesUid,
        metadata.iodTitle,
        engine.sopClassUid,
      );
      warningCount += advisories.length;
      findings.push(...advisories);
    }
  }

  return {
    parsed,
    result: {
      fileId,
      fileName,
      filePath,
      byteLength,
      sopClassUid: engine.sopClassUid,
      iodTitle: metadata.iodTitle,
      status: engine.status,
      errors: engine.errorCount,
      warnings: warningCount,
      moduleErrors: moduleErrorsOut,
      findings,
      modules: engine.moduleSummaries,
      metadata,
    },
  };
}

export function buildValidationReport(
  fileResults: FileValidationResult[],
  options: ValidationOptions = {},
  spec: DicomStandardSpec = getDicomSpec(),
): ValidationReport {
  const seriesMap = new Map<string, SeriesValidationSummary>();
  const uniqueIods = new Set<string>();

  let passedFiles = 0;
  let failedFiles = 0;
  let invalidFiles = 0;
  let totalErrors = 0;
  let totalWarnings = 0;

  for (const res of fileResults) {
    totalErrors += res.errors;
    totalWarnings += res.warnings;
    if (res.iodTitle && res.status !== 'InvalidFile') {
      uniqueIods.add(res.iodTitle);
    }

    if (res.status === 'InvalidFile') {
      invalidFiles += 1;
    } else if (res.status === 'Passed' && res.errors === 0) {
      passedFiles += 1;
    } else {
      failedFiles += 1;
    }

    const sUid = res.metadata.seriesInstanceUid || `file:${res.fileId}`;
    let group = seriesMap.get(sUid);
    if (!group) {
      group = {
        seriesUid: sUid,
        seriesNumber: res.metadata.seriesNumber,
        seriesDescription: res.metadata.seriesDescription || res.filePath,
        modality: res.metadata.modality || '—',
        iodTitle: res.iodTitle,
        fileCount: 0,
        passedCount: 0,
        failedCount: 0,
        totalErrors: 0,
        totalWarnings: 0,
        fileIds: [],
      };
      seriesMap.set(sUid, group);
    }
    group.fileCount += 1;
    group.totalErrors += res.errors;
    group.totalWarnings += res.warnings;
    if (res.status === 'Passed' && res.errors === 0) {
      group.passedCount += 1;
    } else {
      group.failedCount += 1;
    }
    group.fileIds.push(res.fileId);
  }

  const series = [...seriesMap.values()].sort((a, b) => {
    const na = Number.parseInt(a.seriesNumber, 10);
    const nb = Number.parseInt(b.seriesNumber, 10);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return a.seriesDescription.localeCompare(b.seriesDescription);
  });

  return {
    edition: spec.meta.edition,
    generator: spec.meta.generator,
    validatedAt: new Date().toISOString(),
    options: {
      forceRead: Boolean(options.forceRead),
      suppressVrWarnings: Boolean(options.suppressVrWarnings),
      checkAdvisories: options.checkAdvisories ?? true,
    },
    summary: {
      totalFiles: fileResults.length,
      passedFiles,
      failedFiles,
      invalidFiles,
      totalErrors,
      totalWarnings,
      uniqueIods: [...uniqueIods].sort(),
      seriesCount: series.length,
    },
    series,
    files: fileResults,
  };
}

function escapeCsvCell(value: unknown, safeFormula: boolean): string {
  let str = String(value ?? '');
  if (safeFormula && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatFindingsCsv(report: ValidationReport, { safeFormula = true } = {}): string {
  const headers = [
    'File',
    'SeriesUID',
    'Modality',
    'SOPClassUID',
    'IOD',
    'Severity',
    'Module',
    'SectionRef',
    'TagPath',
    'TagName',
    'TagType',
    'Code',
    'Message',
    'Expected',
    'Actual',
  ];
  const lines = [headers.join(',')];
  for (const file of report.files) {
    if (file.findings.length === 0) {
      lines.push(
        [
          file.filePath,
          file.metadata.seriesInstanceUid,
          file.metadata.modality,
          file.sopClassUid,
          file.iodTitle,
          'pass',
          '',
          '',
          '',
          '',
          '',
          'Passed',
          'No IOD conformance errors found',
          '',
          '',
        ]
          .map((v) => escapeCsvCell(v, safeFormula))
          .join(','),
      );
      continue;
    }
    for (const f of file.findings) {
      lines.push(
        [
          f.filePath,
          f.seriesUid,
          file.metadata.modality,
          f.sopClassUid,
          f.iodTitle,
          f.severity,
          f.moduleName,
          f.sectionRef,
          f.tagPath,
          f.tagName,
          f.tagType,
          f.code,
          f.message,
          f.expected,
          f.actual,
        ]
          .map((v) => escapeCsvCell(v, safeFormula))
          .join(','),
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

export function formatReportJson(report: ValidationReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

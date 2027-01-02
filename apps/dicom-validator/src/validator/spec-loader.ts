import dictInfoRaw from '../spec/dict_info.json' with { type: 'json' };
import iodInfoRaw from '../spec/iod_info.json' with { type: 'json' };
import moduleInfoRaw from '../spec/module_info.json' with { type: 'json' };
import uidInfoRaw from '../spec/uid_info.json' with { type: 'json' };
import metaRaw from '../spec/meta.json' with { type: 'json' };
import type {
  DicomDictionary,
  DicomStandardSpec,
  DictEntry,
  IodSpec,
  ModuleDefinition,
  SpecMeta,
  UidCatalog,
} from './types.ts';

let cachedSpec: DicomStandardSpec | null = null;
let cachedUidIndex: Map<string, { name: string; category: string }> | null = null;
let cachedRepeatingEntries: Array<{ mask: number; value: number; entry: DictEntry }> | null = null;

export function getDicomSpec(): DicomStandardSpec {
  if (!cachedSpec) {
    cachedSpec = {
      meta: metaRaw as SpecMeta,
      dictionary: dictInfoRaw as DicomDictionary,
      iods: iodInfoRaw as unknown as Record<string, IodSpec>,
      modules: moduleInfoRaw as unknown as Record<string, ModuleDefinition>,
      uids: uidInfoRaw as UidCatalog,
    };
  }
  return cachedSpec;
}

export function formatTag(tag: number): string {
  const group = ((tag >>> 16) & 0xffff).toString(16).toUpperCase().padStart(4, '0');
  const elem = (tag & 0xffff).toString(16).toUpperCase().padStart(4, '0');
  return `(${group},${elem})`;
}

export function parseTagString(tagString: string): number {
  const inner = tagString.slice(1, -1);
  const comma = inner.indexOf(',');
  let group = inner.slice(0, comma);
  const elem = inner.slice(comma + 1);
  // Repeating groups such as 50xx or 60xx map to 5000 / 6000, matching dicom-validator.
  if (group.toLowerCase().endsWith('xx')) {
    group = `${group.slice(0, 2)}00`;
  }
  return ((Number.parseInt(group, 16) << 16) | Number.parseInt(elem, 16)) >>> 0;
}

export function isPrivateTag(tag: number): boolean {
  return ((tag >>> 16) & 1) === 1;
}

export function isGroupLengthTag(tag: number): boolean {
  return (tag & 0xffff) === 0;
}

function getRepeatingEntries(dictionary: DicomDictionary): Array<{ mask: number; value: number; entry: DictEntry }> {
  if (cachedRepeatingEntries) return cachedRepeatingEntries;
  const list: Array<{ mask: number; value: number; entry: DictEntry }> = [];
  for (const [key, entry] of Object.entries(dictionary)) {
    if (!key.includes('x') && !key.includes('X')) continue;
    const match = /^\(([0-9A-Fa-fxX]{4}),([0-9A-Fa-fxX]{4})\)$/.exec(key);
    if (!match) continue;
    const hex = (match[1] + match[2]).toLowerCase();
    let mask = 0;
    let value = 0;
    for (let i = 0; i < 8; i++) {
      const ch = hex[i];
      mask = (mask << 4) | (ch === 'x' ? 0x0 : 0xf);
      value = (value << 4) | (ch === 'x' ? 0x0 : Number.parseInt(ch, 16));
    }
    list.push({ mask: mask >>> 0, value: value >>> 0, entry });
  }
  cachedRepeatingEntries = list;
  return list;
}

export function lookupDictEntry(tag: number, dictionary: DicomDictionary): DictEntry | undefined {
  const formatted = formatTag(tag);
  const direct = dictionary[formatted];
  if (direct) return direct;
  if ((tag & 0xffff) === 0) {
    return { name: 'Group Length', vr: 'UL', vm: '1', prop: 'RET' };
  }
  const group = (tag >>> 16) & 0xffff;
  if ((group >= 0x5000 && group <= 0x50ff) || (group >= 0x6000 && group <= 0x60ff) || group === 0x0020 || group === 0x0028) {
    for (const item of getRepeatingEntries(dictionary)) {
      if ((tag & item.mask) === item.value) {
        return item.entry;
      }
    }
  }
  return undefined;
}

export function resolvePrimaryVr(vrField: string | undefined): string | undefined {
  if (!vrField) return undefined;
  const trimmed = vrField.trim();
  if (/^[A-Z]{2}$/.test(trimmed)) return trimmed;
  // Ambiguous VRs in PS3.6: "US or SS", "OB or OW", "US or SS or OW", "US or OW".
  const first = trimmed.split(/\s+or\s+/i)[0]?.trim();
  if (first && /^[A-Z]{2}$/.test(first)) return first;
  return undefined;
}

export function tagNameFromId(tag: number, dictionary: DicomDictionary): string {
  const formatted = formatTag(tag);
  const entry = lookupDictEntry(tag, dictionary);
  if (entry?.name) {
    return `${formatted} (${entry.name})`;
  }
  if (isPrivateTag(tag)) {
    const elem = tag & 0xffff;
    if (elem >= 0x0010 && elem <= 0x00ff) return `${formatted} (Private Creator)`;
    return `${formatted} (Private Tag)`;
  }
  return formatted;
}

export function tagDisplayName(tag: number, dictionary: DicomDictionary): string {
  const entry = lookupDictEntry(tag, dictionary);
  if (entry?.name) return entry.name;
  if (isPrivateTag(tag)) {
    const elem = tag & 0xffff;
    return elem >= 0x0010 && elem <= 0x00ff ? 'Private Creator' : 'Private Tag';
  }
  return 'Unknown Tag';
}

export function lookupUid(uid: string): { name: string; category: string } | null {
  if (!uid) return null;
  if (!cachedUidIndex) {
    cachedUidIndex = new Map();
    const spec = getDicomSpec();
    for (const [category, map] of Object.entries(spec.uids)) {
      for (const [id, name] of Object.entries(map)) {
        cachedUidIndex.set(id, { name, category });
      }
    }
  }
  return cachedUidIndex.get(uid) ?? null;
}

export function formatTagPath(tag: number, parents?: number[] | null): string {
  if (!parents || parents.length === 0) return formatTag(tag);
  return `${parents.map(formatTag).join(' / ')} / ${formatTag(tag)}`;
}

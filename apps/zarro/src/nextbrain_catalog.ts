import rawCatalog from '../nextbrain.json' with { type: 'json' }

export interface NextbrainLayerSpec {
  id: 'HE' | 'LFB' | 'PD' | 'T2w' | 'BF' | 'aparc' | 'probRGB'
  name: string
  path: string
  colorModel: 'rgb' | 'gray' | 'label'
}

export interface NextbrainGroupSpec {
  id: string
  label: string
}

export interface NextbrainSubjectSpec {
  id: string
  label: string
  group?: string
  featured?: boolean
  category?: string
  layers: NextbrainLayerSpec[]
}

export interface NextbrainCatalog {
  repo: string
  revision: string
  groups?: NextbrainGroupSpec[]
  subjects: NextbrainSubjectSpec[]
}

export interface NextbrainResolvedLayer {
  id: NextbrainLayerSpec['id']
  name: string
  colorModel: NextbrainLayerSpec['colorModel']
  storeUrl: string
}

const REVISION_PATTERN = /^[0-9a-f]{40}$/

export const NEXTBRAIN_CATALOG: NextbrainCatalog = rawCatalog as NextbrainCatalog

export function nextbrainStoreUrl(
  repo: string,
  revision: string,
  storePath: string,
): string {
  if (!REVISION_PATTERN.test(revision)) {
    throw new Error(`NextBrain revision must be a 40-hex commit SHA, got '${revision}'`)
  }
  const cleanPath = storePath.replace(/^\/+|\/+$/g, '')
  return `https://huggingface.co/datasets/${repo}/resolve/${revision}/${cleanPath}/`
}

export function nextbrainGroups(
  catalog: NextbrainCatalog = NEXTBRAIN_CATALOG,
): readonly NextbrainGroupSpec[] {
  return (
    catalog.groups ?? [{ id: 'featured', label: 'Atlas & featured specimens' }]
  )
}

export function nextbrainSubjectsInGroup(
  groupId: string,
  catalog: NextbrainCatalog = NEXTBRAIN_CATALOG,
): readonly NextbrainSubjectSpec[] {
  if (groupId === 'featured') {
    const featured = catalog.subjects.filter((subject) => subject.featured)
    return featured.length > 0 ? featured : catalog.subjects
  }
  return catalog.subjects.filter((subject) => subject.group === groupId)
}

export function nextbrainGroupForSubject(
  subjectId: string,
  catalog: NextbrainCatalog = NEXTBRAIN_CATALOG,
  preferredGroup?: string,
): string {
  const subject = findNextbrainSubject(subjectId, catalog)
  if (!subject) return nextbrainGroups(catalog)[0]?.id ?? 'featured'
  if (
    preferredGroup &&
    nextbrainSubjectsInGroup(preferredGroup, catalog).some(
      (candidate) => candidate.id === subjectId,
    )
  ) {
    return preferredGroup
  }
  if (subject.featured) return 'featured'
  return subject.group ?? nextbrainGroups(catalog)[0]?.id ?? 'featured'
}

export function nextbrainSubjects(
  catalog: NextbrainCatalog = NEXTBRAIN_CATALOG,
): readonly NextbrainSubjectSpec[] {
  return catalog.subjects
}

export function findNextbrainSubject(
  subjectId: string,
  catalog: NextbrainCatalog = NEXTBRAIN_CATALOG,
): NextbrainSubjectSpec | null {
  return catalog.subjects.find((subject) => subject.id === subjectId) ?? null
}

/**
 * Resolve the viewable layers for a NextBrain specimen in load order:
 * labels & MRI first, then stains/RGB last (last = active).
 */
export function nextbrainViewerLayers(
  subjectId: string,
  catalog: NextbrainCatalog = NEXTBRAIN_CATALOG,
): NextbrainResolvedLayer[] {
  const subject = findNextbrainSubject(subjectId, catalog)
  if (!subject) {
    throw new Error(`Unknown NextBrain hemisphere '${subjectId}'`)
  }
  const order: Array<NextbrainLayerSpec['id']> = [
    'aparc',
    'PD',
    'T2w',
    'LFB',
    'BF',
    'probRGB',
    'HE',
  ]
  const byId = new Map(subject.layers.map((layer) => [layer.id, layer]))
  const resolved: NextbrainResolvedLayer[] = []
  const seen = new Set<string>()
  for (const id of order) {
    const layer = byId.get(id)
    if (!layer) continue
    seen.add(id)
    resolved.push({
      id: layer.id,
      name: layer.name,
      colorModel: layer.colorModel,
      storeUrl: nextbrainStoreUrl(catalog.repo, catalog.revision, layer.path),
    })
  }
  for (const layer of subject.layers) {
    if (seen.has(layer.id)) continue
    resolved.push({
      id: layer.id,
      name: layer.name,
      colorModel: layer.colorModel,
      storeUrl: nextbrainStoreUrl(catalog.repo, catalog.revision, layer.path),
    })
  }
  return resolved
}

export function nextbrainSubjectForStoreUrl(
  storeUrl: string,
  catalog: NextbrainCatalog = NEXTBRAIN_CATALOG,
): string | null {
  const normalized = storeUrl.replace(/\/+$/, '')
  for (const subject of catalog.subjects) {
    for (const layer of subject.layers) {
      const candidate = nextbrainStoreUrl(
        catalog.repo,
        catalog.revision,
        layer.path,
      ).replace(/\/+$/, '')
      if (candidate === normalized) return subject.id
    }
  }
  return null
}

export function allNextbrainStoreUrls(
  catalog: NextbrainCatalog = NEXTBRAIN_CATALOG,
): string[] {
  const urls: string[] = []
  for (const subject of catalog.subjects) {
    for (const layer of subject.layers) {
      urls.push(nextbrainStoreUrl(catalog.repo, catalog.revision, layer.path))
    }
  }
  return urls
}

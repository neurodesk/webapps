import opening from '../opening.json' with { type: 'json' }
import { dandiMetadataUrl, dandiZarrStoreUrl } from './dandi_archive.ts'

export interface PlaneRevision {
  key: string
  prepared: boolean
}

const preparedRoots = opening.stores.map(({ id }) => dandiZarrStoreUrl(id))

export function hasOpening(roots: readonly string[]): boolean {
  return roots.length === preparedRoots.length &&
    roots.every((root, i) => root === preparedRoots[i])
}

export function canValidate(roots: readonly string[]): boolean {
  return roots.length > 0 && roots.length <= 12 && roots.every(root => dandiMetadataUrl(root))
}

// Draft voxels can change without changing .zmetadata or the URL. Check each
// live store's ingestion status and digest, in parallel with the metadata reads.
// The asset listing alone can still describe a previous completed ingestion.
export async function dandiRevision(
  roots: readonly string[],
  lifetime: AbortSignal,
): Promise<PlaneRevision | null> {
  if (!canValidate(roots)) return null
  try {
    const ids = roots.map(root => dandiMetadataUrl(root)!.split('/').at(-2)!)
    if (new Set(ids).size !== ids.length) return null
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(4000)])
    const checksums = await Promise.all(ids.map(async id => {
      const response = await fetch(`https://api.dandiarchive.org/api/zarr/${id}/`, {
        signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
      })
      if (!response.ok) return null
      const store = await response.json()
      if (store.zarr_id !== id || store.status !== 'Complete' ||
          typeof store.checksum !== 'string' || !/^[a-f0-9]{32}-\d+--\d+$/.test(store.checksum)) {
        return null
      }
      return store.checksum as string
    }))
    if (checksums.includes(null)) return null
    return {
      key: JSON.stringify([ids, checksums]),
      prepared: hasOpening(roots) && checksums.every((value, i) => value === opening.stores[i].checksum),
    }
  } catch {
    return null
  }
}

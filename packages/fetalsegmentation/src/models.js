/**
 * Pinned SVRTK BOUNTI model registry and execution plan resolver.
 */
import manifest from '../../../models/fetalsegmentation.manifest.json' with { type: 'json' };

export const MODEL_MANIFEST = manifest;

const ASSET_BY_ID = new Map(manifest.assets.map((asset) => [asset.id, asset]));

export const PROTOCOLS = Object.freeze([
  {
    id: 'bounti',
    label: 'BOUNTI 19-label (21–38w GA)',
    description: '19-region fetal brain tissue parcellation for standard gestational ages (21–38 weeks).',
    numLabels: 19,
    supportsFlipTta: true,
  },
  {
    id: 'bounti-early',
    label: 'BOUNTI Early 19-label (16–21w GA)',
    description: '19-region fetal brain tissue parcellation trained for early gestational ages (16–21 weeks).',
    numLabels: 19,
    supportsFlipTta: true,
  },
  {
    id: 'bet',
    label: 'Brain Extraction only (BET)',
    description: 'Binary 3D fetal brain extraction mask without tissue parcellation.',
    numLabels: 1,
    supportsFlipTta: false,
  },
]);

export const QUALITY_MODES = Object.freeze([
  {
    id: 'standard',
    label: 'Standard (single pass)',
    description: 'Single BOUNTI AttentionUNet pass (~15.1 MB) over overlapping 256-scale patches.',
    lrFlipTta: false,
  },
  {
    id: 'flip-tta',
    label: 'High accuracy (L/R flip TTA)',
    description: 'Two-pass BOUNTI AttentionUNet averaging original and left–right flipped predictions with paired label unswapping.',
    lrFlipTta: true,
  },
]);

export function protocolById(id) {
  const found = PROTOCOLS.find((p) => p.id === id);
  if (!found) throw new Error(`Unknown protocol: ${id}. Expected one of: ${PROTOCOLS.map((p) => p.id).join(', ')}.`);
  return found;
}

export function assetById(id) {
  const asset = ASSET_BY_ID.get(id);
  if (!asset) throw new Error(`Missing model asset in manifest: ${id}`);
  return asset;
}

/**
 * Resolve the list of models and configuration for a segmentation run.
 */
export function resolveSegmentationPlan({
  protocol = 'bounti',
  mode = 'standard',
  skipBet = false,
  lrFlipTta,
  patchSize = [160, 160, 160],
} = {}) {
  const proto = protocolById(protocol);
  if (!['standard', 'flip-tta'].includes(mode)) {
    throw new Error(`Unknown mode: ${mode}. Expected 'standard' or 'flip-tta'.`);
  }
  const useBet = proto.id === 'bet' ? true : !skipBet;
  const betModel = useBet ? assetById('bet-attunet-1lab') : null;

  let bountiModels = [];
  if (proto.id === 'bounti') {
    bountiModels = [assetById('bounti-attunet-19lab')];
  } else if (proto.id === 'bounti-early') {
    bountiModels = [assetById('early-bounti-attunet-19lab')];
  }

  const allModels = [
    ...(betModel ? [betModel] : []),
    ...bountiModels,
  ];
  const totalBytes = allModels.reduce((sum, m) => sum + m.bytes, 0);
  const resolvedFlip = proto.supportsFlipTta
    ? (typeof lrFlipTta === 'boolean' ? lrFlipTta : mode === 'flip-tta')
    : false;

  return {
    protocol: proto.id,
    protocolInfo: proto,
    mode: proto.supportsFlipTta ? (resolvedFlip ? 'flip-tta' : 'standard') : 'standard',
    useBet,
    lrFlipTta: resolvedFlip,
    patchSize: Array.isArray(patchSize) && patchSize.length === 3 ? patchSize : [160, 160, 160],
    betModel,
    bountiModels,
    allModels,
    totalBytes,
  };
}

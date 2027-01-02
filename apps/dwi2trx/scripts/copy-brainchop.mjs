#!/usr/bin/env node
import { stageAppAssets } from '../../../scripts/stage-app-assets.mjs';

await stageAppAssets(new URL('..', import.meta.url));

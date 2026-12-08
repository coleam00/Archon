/** Re-exports for the variants layer. */
export { partitionNode } from './base-fields';
export { detectOpaqueKind, detectVariantOrNull } from './detect';
export {
  VARIANTS,
  VARIANT_REGISTRY,
  isVariantId,
  nodeCapabilities,
  nodeLabel,
  variantDataFromDag,
  nodeDataToDag,
} from './registry';
export { defaultPromptData } from './prompt';

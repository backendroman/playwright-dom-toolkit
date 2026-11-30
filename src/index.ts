export { DomToolkitError, type DomToolkitErrorCode } from './errors.js';
export {
  NOOP_LOGGER,
  type ActionOpts,
  type Logger,
  type NormalizeKind,
  type Normalizer,
  type SelectMatchMode,
} from './types.js';
export { cleanText, ensureInteractiveAndClick, typeIntoLocator, type InteractOpts } from './utils.js';
export {
  assessElementVisibility,
  diagnoseHitTest,
  findBestVisibleLocator,
  isControlVisuallyReady,
  isHumanVisible,
  pickBestVisibleLocator,
  verifyHitTest,
  type CandidateAssessment,
  type HitTestResult,
  type VisualReadinessOptions,
} from './visibility.js';
export * from './material.js';

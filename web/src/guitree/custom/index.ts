import type { CustomWidgetRegistry } from '../widgets';
import { GraphCFiltersWidget } from './GraphCFilters';

export {
  EqCurveCanvas,
  computeBiquadCoeffs,
  evaluateEqResponseDb,
  type BiquadCoeffs,
  type EqBandSpec,
  type EqBandType,
  type EqCurveCanvasProps,
  type FilterSpec,
} from './EqCurveCanvas';

export {
  DynCurveCanvas,
  evaluateDynTransferDb,
  type DynCompSpec,
  type DynCurveCanvasProps,
  type DynDeEsserSpec,
  type DynGateSpec,
  type DynLevelerSpec,
  type DynLimiterSpec,
  type DynMetersSpec,
  type DynSpec,
} from './DynCurveCanvas';

export { GraphCFiltersWidget } from './GraphCFilters';

/**
 * Global per-component custom widget registry keyed by Waves GUIXML `<Class Type="...">`.
 * Each adapted component lives in its own folder under `guitree/custom/<ComponentName>/index.tsx`.
 */
export const BUILTIN_CUSTOM_WIDGETS: CustomWidgetRegistry = {
  GraphCFilters: GraphCFiltersWidget,
};

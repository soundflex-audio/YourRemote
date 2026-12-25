import type { CustomWidgetRegistry } from '../widgets';
import { GraphCFiltersWidget } from './GraphCFilters';

export {
  computeBiquadCoeffs,
  evalBiquadMagDb,
  evaluateEqResponseDb,
  evaluateDynTransferDb,
  type BiquadCoeffs,
  type EqBandSpec,
  type EqBandType,
  type FilterSpec,
  type DynCompSpec,
  type DynDeEsserSpec,
  type DynGateSpec,
  type DynLevelerSpec,
  type DynLimiterSpec,
  type DynMetersSpec,
  type DynSpec,
} from './dspMath';

export { GraphCFiltersWidget } from './GraphCFilters';

/**
 * Built-in per-component custom widgets matched by XML `<Class Type="...">` inside
 * `AutoGuiTreePanel`. Only plugin-verified 1:1 components belong here.
 */
export const BUILTIN_CUSTOM_WIDGETS: CustomWidgetRegistry = {
  GraphCFilters: GraphCFiltersWidget,
};

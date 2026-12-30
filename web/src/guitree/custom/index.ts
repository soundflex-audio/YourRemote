import type { CustomWidgetRegistry } from '../widgets';
import {
  EmoD5AttnGraphWidget,
  EmoD5CompMarkerWidget,
  EmoD5DeEsserMarkerWidget,
  EmoD5EqGraphWidget,
  EmoD5GateGraphWidget,
  EmoD5GateMarkerWidget,
  EmoD5LimMarkerWidget,
  EmoD5TransferGraphWidget,
} from './EmoD5Graph';
import { EmoQ4GraphWidget } from './EmoQ4Graph';
import {
  C6Band1MarkerWidget,
  C6Band2MarkerWidget,
  C6Band3MarkerWidget,
  C6Band4MarkerWidget,
  C6Band5MarkerWidget,
  C6Band6MarkerWidget,
  C6GraphWidget,
} from './C6Graph';
import { F6GraphWidget } from './F6Graph';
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
export { EmoQ4GraphWidget } from './EmoQ4Graph';
export {
  EmoD5TransferGraphWidget,
  EmoD5EqGraphWidget,
  EmoD5AttnGraphWidget,
  EmoD5GateGraphWidget,
  EmoD5CompMarkerWidget,
  EmoD5GateMarkerWidget,
  EmoD5LimMarkerWidget,
  EmoD5DeEsserMarkerWidget,
} from './EmoD5Graph';
export {
  C6GraphWidget,
  C6Band1MarkerWidget,
  C6Band2MarkerWidget,
  C6Band3MarkerWidget,
  C6Band4MarkerWidget,
  C6Band5MarkerWidget,
  C6Band6MarkerWidget,
} from './C6Graph';
export { F6GraphWidget } from './F6Graph';

/**
 * Built-in per-plugin custom canvas registry matched by `Renderer.tsx` in priority order:
 *   1. `${bundle}::${ctrl.name}`
 *   2. `${bundle}::${ctrl.classType}`
 *   3. `${ctrl.name}`
 *   4. `${ctrl.classType}`
 *
 * Only plugin-verified 1:1 native components belong here. Never register a generic catch-all `Graph`.
 */
export const BUILTIN_CUSTOM_WIDGETS: CustomWidgetRegistry = {
  // EMO-F2 (built-in LV1 Filter)
  GraphCFilters: GraphCFiltersWidget,
  'EMO-F2::GraphCFilters': GraphCFiltersWidget,

  // EMO-Q4 (built-in LV1 4-band EQ)
  'EMO-Q4::CAnalyzerGraph': EmoQ4GraphWidget,
  'EMO-Q4::GraphCEQ': EmoQ4GraphWidget,

  // EMO-D5 (built-in LV1 Dynamics: Gate/Exp, Comp, Leveler, Limiter, DeEsser)
  'EMO-D5::Graph': EmoD5TransferGraphWidget,
  'EMO-D5::Eq Graph': EmoD5EqGraphWidget,
  'EMO-D5::GraphAttn': EmoD5AttnGraphWidget,
  'EMO-D5::GraphGate': EmoD5GateGraphWidget,
  'EMO-D5::CompThreshMarker': EmoD5CompMarkerWidget,
  'EMO-D5::GateThreshMarker': EmoD5GateMarkerWidget,
  'EMO-D5::LimiterThreshMarker': EmoD5LimMarkerWidget,
  'EMO-D5::DeEsserMarker': EmoD5DeEsserMarkerWidget,

  // F6 / F6-RTA (6-band Floating-Band Dynamic EQ + HPF/LPF)
  'F6::CAnalyzerGraph': F6GraphWidget,

  // C6 (4-band multiband compressor + 2 floating bands)
  'C6::Graph': C6GraphWidget,
  'C6::Band 1 Marker': C6Band1MarkerWidget,
  'C6::Band 2 Marker': C6Band2MarkerWidget,
  'C6::Band 3 Marker': C6Band3MarkerWidget,
  'C6::Band 4 Marker': C6Band4MarkerWidget,
  'C6::Band 5 Marker': C6Band5MarkerWidget,
  'C6::Band 6 Marker': C6Band6MarkerWidget,
};

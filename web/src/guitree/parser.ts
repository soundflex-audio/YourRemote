/**
 * Pure-TypeScript Waves GUITree XML, ParamXML, and PageTable parser.
 * Zero external dependencies; executes identically in browser and Node.js.
 */

export interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

export interface GuiRect {
  l: number;
  t: number;
  w: number;
  h: number;
}

export interface GuiColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface GuiFont {
  name?: string;
  /** Resolved size (prefers OS="Win" if present, else unscoped, else Mac) */
  size?: number;
  winSize?: number;
  macSize?: number;
  bold?: boolean;
  antialias?: boolean;
  color?: GuiColor;
  alignH?: 'left' | 'center' | 'right';
  alignV?: 'top' | 'center' | 'bottom';
}

export interface GuiAnimation {
  intervalMs: number;
  frames: string[];
}

export interface GuiImageEntry {
  resId: string;
  type?: string;
  subComp?: string[];
  os?: string;
  rect?: GuiRect;
  sequenceSteps?: number;
  color?: string;
}

export type GuiBitmapFrame =
  | { kind: 'image'; resId: string }
  | { kind: 'animation'; animation: GuiAnimation };

export interface GuiTextWin {
  type: string;
  /** Owning `<Param Name="...">` inside multi-param controllers (e.g. CAnalyzerGraph cursor readouts) */
  paramName?: string;
  freeText?: string;
  rect?: GuiRect;
  font?: GuiFont;
  eraseBitmap?: string;
  showOnHover?: boolean;
  hidden?: boolean;
  numOfLines?: number;
  truncRule?: string;
}

export interface GuiParamRegister {
  type: string;
  modifiers?: string;
  state?: number;
}

export interface GuiParamRef {
  name: string;
  updateGraphics: boolean;
  leadParam: boolean;
  paramArray: boolean;
  role?: string;
  registerTypes: GuiParamRegister[];
  textWins: GuiTextWin[];
  directTextWins: GuiTextWin[];
  stateTextWins: GuiTextWin[];
  bitmapFrames: GuiBitmapFrame[];
  /** Optional `<BitmapWin><PositionRect ... /></BitmapWin>` in view coordinates */
  bitmapRect?: GuiRect;
}

export interface GuiRadioDivision {
  id: string;
  resId?: string;
  rect: GuiRect;
}

export interface GuiSliderSlit {
  backgroundResIds: string[];
  foregroundResIds: string[];
  disabledResIds: string[];
}

export interface GuiPolygonVuConfig {
  meterColors: GuiColor[];
  backgroundColor?: GuiColor;
  clipColor?: GuiColor;
  colorSwitchValues: number[];
}

export interface GuiArcConfig {
  thickness?: number;
  startDeg?: number;
  endDeg?: number;
  markLength?: number;
  markThickness?: number;
  colors: GuiColor[];
  swappedColors: GuiColor[];
  highlightColors: GuiColor[];
  swappedHighlightColors: GuiColor[];
  markColor?: GuiColor;
  markHighlightColor?: GuiColor;
}

export interface GuiDigitEntry {
  resId: string;
  char: string;
  color?: string;
}

export interface GuiDigitDisplayConfig {
  drawArea?: GuiRect;
  alignment?: 'left' | 'center' | 'right';
  maxDigits?: number;
  alwaysMaxDigits?: boolean;
  alwaysShowSign?: boolean;
  useFirstDigitAsStatus?: boolean;
  spaceBetweenDigits?: number;
  digitsOverlap?: number;
}

export type GuiPrimitiveKind =
  | 'Toggle'
  | 'RotationKnob'
  | 'TextKnob'
  | 'Slider'
  | 'RadioButton'
  | 'DynamicPopup'
  | 'Popup'
  | 'PolygonVU'
  | 'VU'
  | 'IncDec'
  | 'Arc'
  | 'ArcMarker'
  | 'Marker'
  | 'TextEntry'
  | 'Tab'
  | 'DigitDisplay'
  | 'Scrollbar'
  | 'StaticPicture'
  | 'NoGUI'
  | 'Custom';

export interface GuiOvvAlgMeta {
  algs: string;
  emptyAlg?: string;
  mapX?: string;
  mapY?: string;
  stripNum?: string;
  stripType?: string;
  ovvSec?: string;
  shiftX?: string;
  shiftY?: string;
}

export interface GuiController {
  /** Stable 0-based z-order index matching XML declaration/expansion order */
  zIndex: number;
  name: string;
  /** Raw `<Class Type="...">` string */
  classType: string;
  /** True when `<Class Custom="True" ...>` */
  isCustomClass: boolean;
  /** Normalized primitive kind for standard rendering & fallback */
  primitive: GuiPrimitiveKind;
  subComp?: string[];
  rect: GuiRect;
  drawArea?: GuiRect;
  backgroundPictRect?: GuiRect;
  thumbMovementArea?: GuiRect;
  /** Optional `<TextWindowRelativeToThumb>` box relative to Slider thumb top-left */
  textWindowRelativeToThumb?: GuiRect;
  /** Optional `<ToggleRect>` hit box relative to SliderToggle thumb top-left */
  toggleRect?: GuiRect;
  direction?: string;
  maxSelection: number;
  group?: string;
  tabGroup?: string;
  /** Group names controlled by a `<Class Type="Tab"><Group Name="..." /></Class>` controller */
  controlledGroups?: string[];
  /** Individual controller names controlled by a `<Class Type="Tab"><Control Name="..." /></Class>` controller */
  controlledControls?: string[];
  /** Optional dynamic view dimensions declared inside `<Class Type="Tab"><ViewRect w="..." h="..." /></Class>` */
  tabViewRect?: GuiRect;
  /** Optional `<MasterAlpha>` transparency (0..1); 0 means invisible helper control */
  masterAlpha?: number;
  /** Waves `<DisableMode>`: `whenRequested` (default, any param disabled) vs `whenAllDisabled` */
  disableMode?: 'whenRequested' | 'whenAllDisabled';
  flags: Record<string, boolean | string>;
  selectionImages: Record<string, string>;
  backgroundImages: string[];
  foregroundImages: string[];
  glossImages: string[];
  imageRects?: Record<string, GuiRect>;
  classImages: GuiImageEntry[];
  sequenceResId?: string;
  sequenceSteps?: number;
  subSequenceSteps?: number;
  divisions?: GuiRadioDivision[];
  radioGrid?: { cols: number; rows: number };
  menuItems?: string[];
  menuItemStates?: Array<number | undefined>;
  menuItemImages?: Array<string | undefined>;
  /** Static MenuItem labels inherited from a sibling Popup sharing the same primaryParam (display fallback only) */
  fallbackMenuItems?: string[];
  fallbackMenuItemStates?: Array<number | undefined>;
  incDecConstant?: number;
  hasExplicitIncDecConstant?: boolean;
  slit?: GuiSliderSlit;
  polygonVu?: GuiPolygonVuConfig;
  arc?: GuiArcConfig;
  digits?: GuiDigitEntry[];
  digitConfig?: GuiDigitDisplayConfig;
  controlColor?: GuiColor;
  controlColorRect?: GuiRect;
  params: GuiParamRef[];
  primaryParam?: string;
  textWin?: GuiTextWin;
  textWins: GuiTextWin[];
  /** Direct `<TextWin>` children of `<Param>` (static labels, units, value boxes rendered simultaneously) */
  directTextWins: GuiTextWin[];
  /** State-indexed `<TextWin>` entries inside `<TextWinList>` (one active entry selected by state) */
  stateTextWins: GuiTextWin[];
  bitmapFrames: GuiBitmapFrame[];
  animations: GuiAnimation[];
  dependents?: string[];
  ovvAlg?: GuiOvvAlgMeta;
  /** Set when expanded from EMO-Track SubViewRect batch */
  subViewName?: string;
  batchIndex?: number;
}

export interface GuiSubViewRect {
  name: string;
  subComp?: string[];
  rect: GuiRect;
  horizontalAlign?: string;
  verticalAlign?: string;
  batchName?: string;
  batchCount: number;
}

export interface ParsedGuiTree {
  version: string;
  defaultFont?: string;
  /** Primary active canvas dimensions */
  viewRect: GuiRect;
  /** Named rects from `<ViewRect_List>` and `<SubViewRect_List>` */
  viewRects: Record<string, GuiRect>;
  subViewRects: Record<string, GuiSubViewRect>;
  /** Primary `<Pict_List>` images (OS="Win" preferred, SubComp filtered) */
  picts: GuiImageEntry[];
  /** Secondary `<AdditionalImageList>` images inside `<Pict_List>` (flattened for compatibility) */
  additionalPicts: GuiImageEntry[];
  /** Secondary `<AdditionalImageList>` groups in exact XML order (indexed by `SetCurrentBasePictVec`) */
  additionalPictLists?: GuiImageEntry[][];
  /** Expanded `<cCONTROLLER>` list in exact z-order */
  controllers: GuiController[];
  controllersByName: Map<string, GuiController>;
  /** All distinct SubComp identifiers encountered in the XML */
  discoveredSubComps: string[];
  defines: Record<string, string>;
}

export interface ParamLinkGroupControl {
  groupNumbers: number[];
  enabledValue: number;
  linkFunction: 'relative' | 'absolute';
}

export interface ParsedDrawClass {
  type: string;
  lineColor?: GuiColor;
  fgLineColor?: GuiColor;
  lineThickness?: number;
  borderColorTop?: GuiColor;
  borderColorBottom?: GuiColor;
  fillColorTop?: GuiColor;
  fillColorBottom?: GuiColor;
  borderThickness?: number;
  imageResId?: string;
}

export interface ParsedParam {
  name: string;
  label?: string;
  scaleType: string;
  min: number;
  max: number;
  resolution: number;
  defaultValue: number;
  defaultValueType?: string;
  resetValue?: number;
  displayFunction?: string;
  units?: string;
  discreteLabels: Record<string, string>;
  linearRanges?: { state: number[]; realWorld: number[] };
  displayOnly: boolean;
  meterType?: string;
  extensionClass?: string;
  meterOrientation?: string;
  drawClass?: ParsedDrawClass;
  linkGroups?: number[];
  linkControls?: ParamLinkGroupControl[];
}

export interface ParsedParamTable {
  params: ParsedParam[];
  byName: Map<string, ParsedParam>;
}

export interface PageTableCell {
  row: number;
  col: number;
  knobId?: string;
  inOutButtonId?: string;
  selectButtonId?: string;
}

export interface PageTablePage {
  id: string;
  title: string;
  channel?: string;
  controls: string[];
  cells?: PageTableCell[];
}

export interface PageTableLayout {
  name: string;
  section?: string;
  subComp?: string[];
  tableType?: string;
  pages: PageTablePage[];
}

export interface ParsedPageTable {
  format: 'eucon' | 'lv1' | 'empty';
  layouts: PageTableLayout[];
  pages: PageTablePage[];
  orderedControls: string[];
}

export interface ParseGuiTreeOptions {
  /** Active SubComp code (e.g. "MQ4S", "CFLS", "CDYS", "MCAU", "MCMO", "OVLA"). Omit for unfiltered. */
  subComp?: string;
  /** Preferred OS attribute when Win/Mac duplicates exist. Defaults to "Win". */
  preferredOs?: 'Win' | 'Mac';
}

// ---------------------------------------------------------------------------
// 1. Pure-TS Tolerant XML Parser (identical in browser and Node.js)
// ---------------------------------------------------------------------------

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(
    /&(amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g,
    (match, body: string, dec?: string, hex?: string) => {
      if (body === 'amp') return '&';
      if (body === 'lt') return '<';
      if (body === 'gt') return '>';
      if (body === 'quot') return '"';
      if (body === 'apos') return "'";
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      return match;
    },
  );
}

/**
 * Lightweight, zero-dependency, tolerant XML parser that trims all attributes and
 * text nodes, supports single/double quotes, comments, CDATA, and PIs, and handles
 * dirty real-world Waves XML (including unescaped `&` inside comments/text).
 */
export function parseXml(source: string): XmlNode | null {
  let s = source;
  if (s.charCodeAt(0) === 0xfeff) {
    s = s.slice(1);
  }
  const len = s.length;
  let pos = 0;

  const root: XmlNode = { tag: '__root__', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];

  while (pos < len) {
    const lt = s.indexOf('<', pos);
    if (lt === -1) {
      const tail = s.slice(pos).trim();
      if (tail) {
        const top = stack[stack.length - 1];
        top.text = top.text ? `${top.text} ${decodeXmlEntities(tail)}` : decodeXmlEntities(tail);
      }
      break;
    }

    if (lt > pos) {
      const chunk = s.slice(pos, lt).trim();
      if (chunk) {
        const top = stack[stack.length - 1];
        const decoded = decodeXmlEntities(chunk);
        top.text = top.text ? `${top.text} ${decoded}` : decoded;
      }
    }

    pos = lt;

    // Comment <!-- ... -->
    if (s.startsWith('<!--', pos)) {
      const end = s.indexOf('-->', pos + 4);
      pos = end === -1 ? len : end + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (s.startsWith('<![CDATA[', pos)) {
      const end = s.indexOf(']]>', pos + 9);
      const body = end === -1 ? s.slice(pos + 9) : s.slice(pos + 9, end);
      const trimmed = body.trim();
      if (trimmed) {
        const top = stack[stack.length - 1];
        top.text = top.text ? `${top.text} ${trimmed}` : trimmed;
      }
      pos = end === -1 ? len : end + 3;
      continue;
    }

    // Processing instruction <? ... ?>
    if (s.startsWith('<?', pos)) {
      const end = s.indexOf('?>', pos + 2);
      pos = end === -1 ? len : end + 2;
      continue;
    }

    // DOCTYPE / declaration <! ... >
    if (s.startsWith('<!', pos)) {
      const end = s.indexOf('>', pos + 2);
      pos = end === -1 ? len : end + 1;
      continue;
    }

    // Closing tag </Tag>
    if (s.startsWith('</', pos)) {
      const gt = s.indexOf('>', pos + 2);
      if (gt === -1) break;
      const closeName = s.slice(pos + 2, gt).trim();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === closeName) {
          stack.length = i;
          break;
        }
      }
      pos = gt + 1;
      continue;
    }

    // Opening tag <Tag attr="val" ... [/]>
    pos += 1; // skip '<'
    while (pos < len && s.charCodeAt(pos) <= 32) pos++;
    const tagStart = pos;
    while (pos < len) {
      const ch = s.charCodeAt(pos);
      if (ch <= 32 || ch === 47 /* / */ || ch === 62 /* > */) break;
      pos++;
    }
    const tag = s.slice(tagStart, pos).trim();
    if (!tag) {
      const gt = s.indexOf('>', pos);
      pos = gt === -1 ? len : gt + 1;
      continue;
    }

    const attrs: Record<string, string> = {};
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && s.charCodeAt(pos) <= 32) pos++;
      if (pos >= len) break;
      const ch = s.charCodeAt(pos);
      if (ch === 62 /* > */) {
        pos += 1;
        break;
      }
      if (ch === 47 /* / */) {
        selfClosing = true;
        pos += 1;
        while (pos < len && s.charCodeAt(pos) !== 62) pos++;
        if (pos < len) pos += 1;
        break;
      }

      // Attribute name
      const nameStart = pos;
      while (pos < len) {
        const c = s.charCodeAt(pos);
        if (c <= 32 || c === 61 /* = */ || c === 47 || c === 62) break;
        pos++;
      }
      const attrName = s.slice(nameStart, pos).trim();
      while (pos < len && s.charCodeAt(pos) <= 32) pos++;

      let attrVal = '';
      if (pos < len && s.charCodeAt(pos) === 61 /* = */) {
        pos += 1;
        while (pos < len && s.charCodeAt(pos) <= 32) pos++;
        if (pos < len) {
          const quote = s.charCodeAt(pos);
          if (quote === 34 /* " */ || quote === 39 /* ' */) {
            pos += 1;
            const valStart = pos;
            const endQuote = s.indexOf(quote === 34 ? '"' : "'", pos);
            if (endQuote === -1) {
              attrVal = s.slice(valStart);
              pos = len;
            } else {
              attrVal = s.slice(valStart, endQuote);
              pos = endQuote + 1;
            }
          } else {
            const valStart = pos;
            while (pos < len) {
              const c = s.charCodeAt(pos);
              if (c <= 32 || c === 47 || c === 62) break;
              pos++;
            }
            attrVal = s.slice(valStart, pos);
          }
        }
      }

      if (attrName) {
        const decoded = decodeXmlEntities(attrVal);
        attrs[attrName] = decoded.trim().length === 0 ? decoded : decoded.trim();
      }
    }

    const node: XmlNode = { tag, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
  }

  return root.children[0] ?? null;
}

// ---------------------------------------------------------------------------
// 2. Safe Arithmetic & Variable Expansion Helpers
// ---------------------------------------------------------------------------

/**
 * Safe recursive-descent arithmetic evaluator supporting +, -, *, /, unary +/-,
 * and parentheses without `eval()` or `Function()`.
 */
function evalSimpleArithmetic(expr: string): number | null {
  const s = expr.trim();
  if (!s) return null;
  // Fast path: plain number
  if (/^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  if (!/^[0-9+\-*/().\s]+$/.test(s)) return null;

  let i = 0;
  const skipWs = () => {
    while (i < s.length && s.charCodeAt(i) <= 32) i++;
  };

  const parseExpr = (): number => {
    let val = parseTerm();
    for (;;) {
      skipWs();
      if (s[i] === '+') {
        i++;
        val += parseTerm();
      } else if (s[i] === '-') {
        i++;
        val -= parseTerm();
      } else {
        break;
      }
    }
    return val;
  };

  const parseTerm = (): number => {
    let val = parseFactor();
    for (;;) {
      skipWs();
      if (s[i] === '*') {
        i++;
        val *= parseFactor();
      } else if (s[i] === '/') {
        i++;
        const rhs = parseFactor();
        val = rhs === 0 ? 0 : val / rhs;
      } else {
        break;
      }
    }
    return val;
  };

  const parseFactor = (): number => {
    skipWs();
    if (s[i] === '+') {
      i++;
      return parseFactor();
    }
    if (s[i] === '-') {
      i++;
      return -parseFactor();
    }
    if (s[i] === '(') {
      i++;
      const inner = parseExpr();
      skipWs();
      if (s[i] === ')') i++;
      return inner;
    }
    const start = i;
    while (i < s.length && ((s[i] >= '0' && s[i] <= '9') || s[i] === '.')) i++;
    if (i === start) return Number.NaN;
    return Number(s.slice(start, i));
  };

  const res = parseExpr();
  skipWs();
  if (i !== s.length || !Number.isFinite(res)) return null;
  return res;
}

function parseNumber(val: string | undefined, fallback = 0): number {
  if (val === undefined) return fallback;
  const trimmed = val.trim();
  if (!trimmed) return fallback;
  const direct = Number(trimmed);
  if (Number.isFinite(direct)) return direct;
  const evaluated = evalSimpleArithmetic(trimmed);
  return evaluated !== null ? evaluated : fallback;
}

function expandVariables(raw: string, scope: Record<string, string>): string {
  if (!raw.includes('$(')) return raw.trim().length === 0 ? raw : raw.trim();
  const expanded = raw.replace(/\$\(([^)]+)\)/g, (_match, exprRaw: string) => {
    const expr = exprRaw.trim();
    const eqIdx = expr.indexOf('=');
    if (eqIdx !== -1) {
      const key = expr.slice(0, eqIdx).trim();
      const defVal = expr.slice(eqIdx + 1).trim();
      return scope[key] !== undefined ? scope[key] : defVal;
    }
    if (scope[expr] !== undefined) {
      return scope[expr];
    }
    // Check if expression contains arithmetic over known variables (e.g. "$(Top + 10)")
    if (/[+\-*/]/.test(expr)) {
      let anyVarReplaced = false;
      let missingVar = false;
      const substituted = expr.replace(/[A-Za-z_][A-Za-z0-9_-]*/g, (ident) => {
        if (scope[ident] !== undefined) {
          anyVarReplaced = true;
          return scope[ident];
        }
        missingVar = true;
        return ident;
      });
      if (anyVarReplaced && !missingVar) {
        const arith = evalSimpleArithmetic(substituted);
        if (arith !== null) return String(arith);
      }
    }
    return '';
  });
  return expanded.trim().length === 0 ? expanded : expanded.trim();
}

function cloneAndExpandNode(node: XmlNode, scope: Record<string, string>): XmlNode {
  const attrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(node.attrs)) {
    attrs[k] = expandVariables(v, scope);
  }
  const text = expandVariables(node.text, scope);
  const children = node.children.map((ch) => cloneAndExpandNode(ch, scope));
  return { tag: node.tag, attrs, children, text };
}

// ---------------------------------------------------------------------------
// 3. SubComp & OS Filtering Helpers
// ---------------------------------------------------------------------------

export function parseSubCompList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

export function matchesSubComp(
  attr: string | undefined,
  activeSubComp: string | undefined,
): boolean {
  if (!activeSubComp) return true;
  const list = parseSubCompList(attr);
  if (!list) return true; // Nodes without SubComp apply to all
  const target = activeSubComp.trim().toLowerCase();
  return list.some((code) => code.toLowerCase() === target);
}

export function matchesOs(
  attr: string | undefined,
  preferredOs: 'Win' | 'Mac',
): boolean {
  if (!attr) return true;
  const target = preferredOs.toLowerCase();
  return attr
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .includes(target);
}

function filterByPreferredOs(nodes: XmlNode[], preferredOs: 'Win' | 'Mac'): XmlNode[] {
  const hasPreferred = nodes.some((n) => Boolean(n.attrs.OS) && matchesOs(n.attrs.OS, preferredOs));
  if (!hasPreferred) return nodes;
  return nodes.filter((n) => !n.attrs.OS || matchesOs(n.attrs.OS, preferredOs));
}

function getChildrenByTag(
  parent: XmlNode,
  tag: string,
  activeSubComp?: string,
  preferredOs: 'Win' | 'Mac' = 'Win',
): XmlNode[] {
  const matched = parent.children.filter(
    (c) => c.tag === tag && matchesSubComp(c.attrs.SubComp, activeSubComp),
  );
  return filterByPreferredOs(matched, preferredOs);
}

function getFirstChildByTag(
  parent: XmlNode,
  tag: string,
  activeSubComp?: string,
  preferredOs: 'Win' | 'Mac' = 'Win',
): XmlNode | undefined {
  const list = getChildrenByTag(parent, tag, activeSubComp, preferredOs);
  if (list.length === 0) return undefined;
  if (activeSubComp) {
    // Prefer an explicit SubComp match over a generic fallback when both exist
    const specific = list.find((c) => Boolean(c.attrs.SubComp));
    if (specific) return specific;
  }
  return list[0];
}

function parseRectFromNode(node: XmlNode | undefined, fallback?: GuiRect): GuiRect {
  if (!node) return fallback ? { ...fallback } : { l: 0, t: 0, w: 0, h: 0 };
  const a = node.attrs;
  const l = parseNumber(a.l ?? a.left ?? a.x, fallback?.l ?? 0);
  const t = parseNumber(a.t ?? a.top ?? a.y, fallback?.t ?? 0);
  const hasExplicitW = a.w !== undefined || a.width !== undefined;
  const hasExplicitH = a.h !== undefined || a.height !== undefined;
  const w = hasExplicitW
    ? parseNumber(a.w ?? a.width, fallback?.w ?? 0)
    : a.right !== undefined || a.r !== undefined
      ? Math.max(0, parseNumber(a.right ?? a.r, l) - l)
      : (fallback?.w ?? 0);
  const h = hasExplicitH
    ? parseNumber(a.h ?? a.height, fallback?.h ?? 0)
    : a.bottom !== undefined || a.b !== undefined
      ? Math.max(0, parseNumber(a.bottom ?? a.b, t) - t)
      : (fallback?.h ?? 0);
  return { l, t, w, h };
}

function parseColorFromNode(node: XmlNode | undefined): GuiColor | undefined {
  if (!node) return undefined;
  const a = node.attrs;
  const r = a.r ?? a.red;
  const g = a.g ?? a.green;
  const b = a.b ?? a.blue;
  if (r === undefined && g === undefined && b === undefined) return undefined;
  return {
    r: parseNumber(r, 0),
    g: parseNumber(g, 0),
    b: parseNumber(b, 0),
    a: parseNumber(a.a ?? a.alpha, 255),
  };
}

function parseFontNode(
  node: XmlNode | undefined,
  activeSubComp: string | undefined,
  preferredOs: 'Win' | 'Mac',
  defaultFont?: string,
): GuiFont | undefined {
  if (!node) return undefined;
  const nameNode = getFirstChildByTag(node, 'Name', activeSubComp, preferredOs);
  const allSizeNodes = node.children.filter(
    (c) => c.tag === 'Size' && matchesSubComp(c.attrs.SubComp, activeSubComp),
  );
  let winSize: number | undefined;
  let macSize: number | undefined;
  let genericSize: number | undefined;
  for (const sn of allSizeNodes) {
    const val = parseNumber(sn.text, Number.NaN);
    if (!Number.isFinite(val)) continue;
    const os = sn.attrs.OS;
    if (!os) {
      genericSize = val;
    } else {
      if (matchesOs(os, 'Win')) winSize = val;
      if (matchesOs(os, 'Mac')) macSize = val;
    }
  }
  const preferredSize =
    preferredOs === 'Win'
      ? (winSize ?? genericSize ?? macSize)
      : (macSize ?? genericSize ?? winSize);

  const colorNode = getFirstChildByTag(node, 'Color', activeSubComp, preferredOs);
  const alignNode = getFirstChildByTag(node, 'Alignment', activeSubComp, preferredOs);
  const boldNode = getFirstChildByTag(node, 'Bold', activeSubComp, preferredOs);
  const aaNode = getFirstChildByTag(node, 'Antialias', activeSubComp, preferredOs);

  const rawH = alignNode?.attrs.Horizontal?.toLowerCase();
  const rawV = alignNode?.attrs.Vertical?.toLowerCase();
  const alignH =
    rawH === 'left' || rawH === 'center' || rawH === 'right' ? rawH : undefined;
  const alignV =
    rawV === 'top' || rawV === 'center' || rawV === 'bottom' ? rawV : undefined;

  return {
    name: nameNode?.text || defaultFont,
    size: preferredSize,
    winSize,
    macSize,
    bold: Boolean(boldNode),
    antialias: Boolean(aaNode),
    color: parseColorFromNode(colorNode),
    alignH,
    alignV,
  };
}

function parseAnimationNode(
  node: XmlNode,
  activeSubComp: string | undefined,
  preferredOs: 'Win' | 'Mac',
): GuiAnimation {
  const timeNode = getFirstChildByTag(node, 'Time', activeSubComp, preferredOs);
  const intervalMs = Math.max(50, parseNumber(timeNode?.text, 500));
  const frames: string[] = [];
  const imgLists = getChildrenByTag(node, 'ImageList', activeSubComp, preferredOs);
  for (const list of imgLists) {
    const imgs = getChildrenByTag(list, 'Image', activeSubComp, preferredOs);
    for (const img of imgs) {
      if (img.attrs.ResID) frames.push(img.attrs.ResID.trim());
    }
  }
  if (frames.length === 0) {
    for (const img of getChildrenByTag(node, 'Image', activeSubComp, preferredOs)) {
      if (img.attrs.ResID) frames.push(img.attrs.ResID.trim());
    }
  }
  return { intervalMs, frames };
}

function parseTextWinNode(
  node: XmlNode,
  activeSubComp: string | undefined,
  preferredOs: 'Win' | 'Mac',
  defaultFont?: string,
  inherited?: { type?: string; freeText?: string },
): GuiTextWin {
  const posNode = getFirstChildByTag(node, 'PositionRect', activeSubComp, preferredOs);
  const fontNode = getFirstChildByTag(node, 'Font', activeSubComp, preferredOs);
  const truncNode = getFirstChildByTag(node, 'TextTruncRule', activeSubComp, preferredOs);
  const linesNode = getFirstChildByTag(node, 'NumOfLines', activeSubComp, preferredOs);
  const showHoverNode = getFirstChildByTag(node, 'ShowOnHover', activeSubComp, preferredOs);
  const hiddenNode = getChildrenByTag(node, 'Hidden', activeSubComp, preferredOs).find(
    (h) => !h.attrs.Affiliation,
  );
  const imgNodes = getChildrenByTag(node, 'Image', activeSubComp, preferredOs);
  const eraseImg = imgNodes.find((i) => i.attrs.Type === 'EraseBitmap');

  return {
    type: node.attrs.Type || inherited?.type || 'Value',
    freeText: node.attrs.FreeText !== undefined ? node.attrs.FreeText : inherited?.freeText,
    rect: posNode ? parseRectFromNode(posNode) : undefined,
    font: parseFontNode(fontNode, activeSubComp, preferredOs, defaultFont),
    eraseBitmap: eraseImg?.attrs.ResID?.trim(),
    showOnHover: Boolean(showHoverNode) && showHoverNode?.attrs.Value?.toLowerCase() !== 'false',
    hidden: Boolean(hiddenNode) && hiddenNode?.attrs.Value?.toLowerCase() !== 'false',
    numOfLines: linesNode ? parseNumber(linesNode.text, 1) : undefined,
    truncRule: truncNode?.text || undefined,
  };
}

function parseBitmapFrames(
  imageListNode: XmlNode | undefined,
  activeSubComp: string | undefined,
  preferredOs: 'Win' | 'Mac',
  animationsOut: GuiAnimation[],
): GuiBitmapFrame[] {
  if (!imageListNode) return [];
  const frames: GuiBitmapFrame[] = [];
  for (const child of imageListNode.children) {
    if (!matchesSubComp(child.attrs.SubComp, activeSubComp)) continue;
    if (child.tag === 'Image') {
      const os = child.attrs.OS;
      if (os && !matchesOs(os, preferredOs)) continue;
      if (child.attrs.ResID) {
        frames.push({ kind: 'image', resId: child.attrs.ResID.trim() });
      }
    } else if (child.tag === 'Animation') {
      const anim = parseAnimationNode(child, activeSubComp, preferredOs);
      animationsOut.push(anim);
      frames.push({ kind: 'animation', animation: anim });
    }
  }
  return frames;
}

// ---------------------------------------------------------------------------
// 4. Primitive Normalization
// ---------------------------------------------------------------------------

const STANDARD_PRIMITIVES = new Set<GuiPrimitiveKind>([
  'Toggle',
  'RotationKnob',
  'TextKnob',
  'Slider',
  'RadioButton',
  'DynamicPopup',
  'Popup',
  'PolygonVU',
  'VU',
  'IncDec',
  'Arc',
  'ArcMarker',
  'Marker',
  'TextEntry',
  'Tab',
  'DigitDisplay',
  'Scrollbar',
  'StaticPicture',
  'NoGUI',
]);

export function resolvePrimitiveKind(classType: string, isCustom: boolean): GuiPrimitiveKind {
  const clean = classType.trim();
  if (!isCustom && STANDARD_PRIMITIVES.has(clean as GuiPrimitiveKind)) {
    return clean as GuiPrimitiveKind;
  }
  if (STANDARD_PRIMITIVES.has(clean as GuiPrimitiveKind)) {
    return clean as GuiPrimitiveKind;
  }
  // Intelligent built-in fallback for Waves standard subclasses
  if (clean === 'ControlForAutomation') return 'NoGUI';
  if (
    clean === 'RotationKnobMeter' ||
    clean === 'RotationKnobModRings' ||
    clean === 'RotationKnobDuoMeter' ||
    clean === 'WaterfallMeter' ||
    clean === 'PoolOutputMeter' ||
    clean === 'ClimbingGlowOutputMeter' ||
    clean.includes('RotationKnob') ||
    clean.includes('RotaionKnob')
  ) {
    return 'RotationKnob';
  }
  if (clean.includes('TextKnob')) return 'TextKnob';
  if (clean.includes('RadioButton')) return 'RadioButton';
  if (clean === 'IncrementToggle' || clean === 'DecrementToggle') return 'IncDec';
  if (clean.includes('Slider')) return 'Slider';
  if (
    clean.includes('Toggle') ||
    clean === 'AutoTrim' ||
    clean === 'BucketUndo' ||
    clean === 'BucketRedo' ||
    clean === 'CSideChainButtonRegToParam' ||
    clean.endsWith('Button')
  ) {
    return 'Toggle';
  }
  if (clean === 'DynamicPopupModSource' || clean.includes('DynamicPopup')) {
    return 'DynamicPopup';
  }
  if (clean.includes('Popup')) return 'Popup';
  if (clean.includes('Marker')) return 'Marker';
  if (clean.includes('DigitDisplay')) return 'DigitDisplay';
  if (clean.endsWith('PolygonVU')) return 'PolygonVU';
  if (clean === 'MultipartVU' || clean === 'VuMeterHold' || clean.endsWith('VU')) return 'VU';
  return 'Custom';
}

// ---------------------------------------------------------------------------
// 5. Controller Extraction
// ---------------------------------------------------------------------------

function extractController(
  node: XmlNode,
  zIndex: number,
  activeSubComp: string | undefined,
  preferredOs: 'Win' | 'Mac',
  defaultFont?: string,
  extra?: { subViewName?: string; batchIndex?: number; offsetX?: number; offsetY?: number },
): GuiController {
  let ox = extra?.offsetX ?? 0;
  let oy = extra?.offsetY ?? 0;

  const classNode = getFirstChildByTag(node, 'Class', activeSubComp, preferredOs);
  const classType = classNode?.attrs.Type?.trim() || 'NoGUI';
  const isCustomClass = classNode?.attrs.Custom?.toLowerCase() === 'true';
  const primitive = resolvePrimitiveKind(classType, isCustomClass);

  // ControlRect + optional ControlRectOffset (applies to the control and all child PositionRects)
  const rectNode = getFirstChildByTag(node, 'ControlRect', activeSubComp, preferredOs);
  const offsetNode = getFirstChildByTag(node, 'ControlRectOffset', activeSubComp, preferredOs);
  const rect = parseRectFromNode(rectNode);
  if (offsetNode) {
    const off = parseRectFromNode(offsetNode);
    ox += off.l;
    oy += off.t;
  }
  rect.l += ox;
  rect.t += oy;

  const dirNode = getFirstChildByTag(node, 'Direction', activeSubComp, preferredOs);
  const maxSelNode = getFirstChildByTag(node, 'MaxSelection', activeSubComp, preferredOs);
  const groupNode = getFirstChildByTag(node, 'Group', activeSubComp, preferredOs);
  const masterAlphaNode = getFirstChildByTag(node, 'MasterAlpha', activeSubComp, preferredOs);
  const masterAlphaRaw = masterAlphaNode ? parseNumber(masterAlphaNode.text, Number.NaN) : Number.NaN;
  const masterAlpha = Number.isFinite(masterAlphaRaw)
    ? Math.max(0, Math.min(1, masterAlphaRaw))
    : undefined;
  const disableModeNode = getFirstChildByTag(node, 'DisableMode', activeSubComp, preferredOs);
  const disableModeRaw = disableModeNode?.text?.trim();
  const disableMode: 'whenRequested' | 'whenAllDisabled' | undefined =
    disableModeRaw === 'WhenAllDisabled'
      ? 'whenAllDisabled'
      : disableModeRaw === 'WhenRequested'
        ? 'whenRequested'
        : undefined;
  const ctrlColorNode = getFirstChildByTag(node, 'ControlColor', activeSubComp, preferredOs);
  const ctrlColorRectNode = getFirstChildByTag(node, 'ControlColorRect', activeSubComp, preferredOs);

  // Flags
  const flags: Record<string, boolean | string> = {};
  for (const flagsNode of getChildrenByTag(node, 'Flags', activeSubComp, preferredOs)) {
    for (const flag of flagsNode.children) {
      if (!matchesSubComp(flag.attrs.SubComp, activeSubComp)) continue;
      // Ignore host-specific Affiliation overrides (e.g. Affiliation="wppi" hiding DPR-402 Collapse)
      if (flag.attrs.Affiliation) continue;
      if (flag.attrs.Value !== undefined) {
        const v = flag.attrs.Value.toLowerCase();
        flags[flag.tag] = v === 'true' ? true : v === 'false' ? false : flag.attrs.Value;
      } else if (flag.text) {
        flags[flag.tag] = flag.text;
      } else {
        flags[flag.tag] = true;
      }
    }
  }

  // Controller-level ImageLists
  const selectionImages: Record<string, string> = {};
  const backgroundImages: string[] = [];
  const foregroundImages: string[] = [];
  const glossImages: string[] = [];
  const imageRects: Record<string, GuiRect> = {};
  const animations: GuiAnimation[] = [];

  for (const imgList of getChildrenByTag(node, 'ImageList', activeSubComp, preferredOs)) {
    const listType = (imgList.attrs.Type || '').toLowerCase();
    for (const ch of imgList.children) {
      if (!matchesSubComp(ch.attrs.SubComp, activeSubComp)) continue;
      if (ch.tag === 'Selection') {
        for (const simg of getChildrenByTag(ch, 'Image', activeSubComp, preferredOs)) {
          if (simg.attrs.ResID) {
            const key = simg.attrs.Type || 'Idle';
            selectionImages[key] = simg.attrs.ResID.trim();
          }
        }
      } else if (ch.tag === 'Image' && ch.attrs.ResID) {
        const id = ch.attrs.ResID.trim();
        const posRectNode = getFirstChildByTag(ch, 'PositionRect', activeSubComp, preferredOs);
        if (posRectNode) {
          imageRects[id] = parseRectFromNode(posRectNode);
        }
        const imgType = ch.attrs.Type;
        const imgTypeLow = (imgType || '').toLowerCase();
        if (listType === 'background' || imgTypeLow === 'background') backgroundImages.push(id);
        else if (listType === 'foreground' || imgTypeLow === 'foreground') foregroundImages.push(id);
        else if (listType === 'gloss' || imgTypeLow === 'gloss') glossImages.push(id);
        else if (imgType) selectionImages[imgType] = id;
        else backgroundImages.push(id);
      } else if (ch.tag === 'Animation') {
        animations.push(parseAnimationNode(ch, activeSubComp, preferredOs));
      }
    }
  }

  // Class-specific properties
  const classImages: GuiImageEntry[] = [];
  let drawArea: GuiRect | undefined;
  let backgroundPictRect: GuiRect | undefined;
  let thumbMovementArea: GuiRect | undefined;
  let textWindowRelativeToThumb: GuiRect | undefined;
  let toggleRect: GuiRect | undefined;
  let sequenceResId: string | undefined;
  let sequenceSteps: number | undefined;
  let subSequenceSteps: number | undefined;
  let divisions: GuiRadioDivision[] | undefined;
  let radioGrid: { cols: number; rows: number } | undefined;
  let menuItems: string[] | undefined;
  let menuItemStates: Array<number | undefined> | undefined;
  let menuItemImages: Array<string | undefined> | undefined;
  let incDecConstant: number | undefined;
  let hasExplicitIncDecConstant = false;
  let slit: GuiSliderSlit | undefined;
  let polygonVu: GuiPolygonVuConfig | undefined;
  let arc: GuiArcConfig | undefined;
  let digits: GuiDigitEntry[] | undefined;
  let digitConfig: GuiDigitDisplayConfig | undefined;
  let ovvAlg: GuiOvvAlgMeta | undefined;
  const tabGroup = classNode?.attrs.TabGroup || undefined;
  let controlledGroups: string[] | undefined;
  let controlledControls: string[] | undefined;
  let tabViewRect: GuiRect | undefined;
  if (classNode) {
    const tabGroupNodes = getChildrenByTag(classNode, 'Group', activeSubComp, preferredOs);
    const names = tabGroupNodes
      .map((g) => (g.attrs.Name || g.text || '').trim())
      .filter((s) => s.length > 0);
    if (names.length > 0) {
      controlledGroups = names;
    }
    const tabCtrlNodes = getChildrenByTag(classNode, 'Control', activeSubComp, preferredOs);
    const ctrlNames = tabCtrlNodes
      .map((c) => (c.attrs.Name || c.text || '').trim())
      .filter((s) => s.length > 0);
    if (ctrlNames.length > 0) {
      controlledControls = ctrlNames;
    }
    const vrNode = getFirstChildByTag(classNode, 'ViewRect', activeSubComp, preferredOs);
    if (vrNode) {
      const vr = parseRectFromNode(vrNode);
      if (vr.w > 0 && vr.h > 0) {
        tabViewRect = vr;
      }
    }
  }

  if (classNode) {
    const drawAreaNode = getFirstChildByTag(classNode, 'DrawArea', activeSubComp, preferredOs);
    if (drawAreaNode) {
      drawArea = parseRectFromNode(drawAreaNode);
      drawArea.l += ox;
      drawArea.t += oy;
    }

    const bgPictRectNode = getFirstChildByTag(
      classNode,
      'BackGroundPictRect',
      activeSubComp,
      preferredOs,
    );
    if (bgPictRectNode) {
      backgroundPictRect = parseRectFromNode(bgPictRectNode);
      backgroundPictRect.l += ox;
      backgroundPictRect.t += oy;
    }

    const thumbAreaNode = getFirstChildByTag(
      classNode,
      'ThumbMovementArea',
      activeSubComp,
      preferredOs,
    );
    if (thumbAreaNode) {
      thumbMovementArea = parseRectFromNode(thumbAreaNode);
      thumbMovementArea.l += ox;
      thumbMovementArea.t += oy;
    }

    const twRelThumbNode = getFirstChildByTag(
      classNode,
      'TextWindowRelativeToThumb',
      activeSubComp,
      preferredOs,
    );
    if (twRelThumbNode) {
      const r = parseRectFromNode(twRelThumbNode);
      if (r.w > 0 && r.h > 0) textWindowRelativeToThumb = r;
    }

    const toggleRectNode = getFirstChildByTag(
      classNode,
      'ToggleRect',
      activeSubComp,
      preferredOs,
    );
    if (toggleRectNode) {
      const r = parseRectFromNode(toggleRectNode);
      if (r.w > 0 && r.h > 0) toggleRect = r;
    }

    // Class-level Image entries (RotationKnob sequence, IncDec Released/Pushed, Marker On/Off, Tab Released/Pushed)
    for (const img of getChildrenByTag(classNode, 'Image', activeSubComp, preferredOs)) {
      if (!img.attrs.ResID) continue;
      const steps = img.attrs.SequenceSteps ? parseNumber(img.attrs.SequenceSteps, 0) : undefined;
      const subSteps = img.attrs.SubSequenceSteps
        ? parseNumber(img.attrs.SubSequenceSteps, 0)
        : undefined;
      const entry: GuiImageEntry = {
        resId: img.attrs.ResID.trim(),
        type: img.attrs.Type || undefined,
        sequenceSteps: steps,
        color: img.attrs.Color || undefined,
      };
      classImages.push(entry);
      if (steps && steps > 0 && !sequenceResId) {
        sequenceResId = entry.resId;
        sequenceSteps = steps;
        if (subSteps && subSteps > 0 && subSteps <= steps) {
          subSequenceSteps = subSteps;
        }
      }
    }

    // Class-level ImageLists (e.g. Graph Gloss)
    for (const imgList of getChildrenByTag(classNode, 'ImageList', activeSubComp, preferredOs)) {
      const listType = (imgList.attrs.Type || '').toLowerCase();
      for (const img of getChildrenByTag(imgList, 'Image', activeSubComp, preferredOs)) {
        if (!img.attrs.ResID) continue;
        const id = img.attrs.ResID.trim();
        const posRectNode = getFirstChildByTag(img, 'PositionRect', activeSubComp, preferredOs);
        if (posRectNode) {
          imageRects[id] = parseRectFromNode(posRectNode);
        }
        if (listType === 'gloss') glossImages.push(id);
        else if (listType === 'foreground') foregroundImages.push(id);
        else backgroundImages.push(id);
      }
    }

    // RadioButton DivisionList or Grid (NumHorizDivisions x NumVertDivisions)
    const divListNode = getFirstChildByTag(classNode, 'DivisionList', activeSubComp, preferredOs);
    if (divListNode) {
      divisions = [];
      for (const div of getChildrenByTag(divListNode, 'Division', activeSubComp, preferredOs)) {
        const img = getFirstChildByTag(div, 'Image', activeSubComp, preferredOs);
        const r = getFirstChildByTag(div, 'Rect', activeSubComp, preferredOs);
        divisions.push({
          id: div.attrs.ID ?? String(divisions.length),
          resId: img?.attrs.ResID?.trim(),
          rect: parseRectFromNode(r),
        });
      }
    } else {
      const hDivNode = getFirstChildByTag(classNode, 'NumHorizDivisions', activeSubComp, preferredOs);
      const vDivNode = getFirstChildByTag(classNode, 'NumVertDivisions', activeSubComp, preferredOs);
      const cols = Math.max(1, Math.round(parseNumber(hDivNode?.text, 0)));
      const rows = Math.max(1, Math.round(parseNumber(vDivNode?.text, 0)));
      if ((hDivNode || vDivNode) && cols * rows > 1) {
        radioGrid = { cols, rows };
      }
    }

    // Popup MenuItemList
    const menuListNode = getFirstChildByTag(classNode, 'MenuItemList', activeSubComp, preferredOs);
    if (menuListNode) {
      const mNodes = getChildrenByTag(menuListNode, 'MenuItem', activeSubComp, preferredOs);
      menuItems = mNodes.map((m) => m.text.trim());
      const parsedStates = mNodes.map((m) => {
        const raw = m.attrs.State !== undefined ? Number(m.attrs.State) : NaN;
        return Number.isFinite(raw) ? raw : undefined;
      });
      if (parsedStates.some((s) => s !== undefined)) {
        menuItemStates = parsedStates;
      }
      menuItemImages = mNodes.map((m) => {
        const img = getFirstChildByTag(m, 'Image', activeSubComp, preferredOs);
        return img?.attrs.ResID?.trim() || undefined;
      });
    }

    // IncDec Constant
    const constNode = getFirstChildByTag(classNode, 'Constant', activeSubComp, preferredOs);
    if (constNode) {
      incDecConstant = parseNumber(constNode.text, 0);
      hasExplicitIncDecConstant = true;
    } else if (classType === 'IncrementToggle') {
      incDecConstant = 1;
    } else if (classType === 'DecrementToggle') {
      incDecConstant = -1;
    }

    // Slider Slit
    const slitNode = getFirstChildByTag(classNode, 'Slit', activeSubComp, preferredOs);
    if (slitNode) {
      const collectResIds = (wrapperTag: string): string[] => {
        const ids: string[] = [];
        for (const w of getChildrenByTag(slitNode, wrapperTag, activeSubComp, preferredOs)) {
          for (const il of getChildrenByTag(w, 'ImageList', activeSubComp, preferredOs)) {
            for (const ch of il.children) {
              if (ch.tag === 'Image' && ch.attrs.ResID) ids.push(ch.attrs.ResID.trim());
              if (ch.tag === 'Selection') {
                for (const si of getChildrenByTag(ch, 'Image', activeSubComp, preferredOs)) {
                  if (si.attrs.ResID) ids.push(si.attrs.ResID.trim());
                }
              }
            }
          }
        }
        return ids;
      };
      slit = {
        backgroundResIds: collectResIds('BackGroundImageList'),
        foregroundResIds: collectResIds('ForeGroundImageList'),
        disabledResIds: collectResIds('SelectionImageList'),
      };
    }

    // PolygonVU
    if (primitive === 'PolygonVU' || getFirstChildByTag(classNode, 'MeterColor1', activeSubComp, preferredOs)) {
      const meterColors: GuiColor[] = [];
      for (const tag of ['MeterColor1', 'MeterColor2', 'MeterColor3']) {
        const c = parseColorFromNode(getFirstChildByTag(classNode, tag, activeSubComp, preferredOs));
        if (c) meterColors.push(c);
      }
      const bg = parseColorFromNode(
        getFirstChildByTag(classNode, 'BackgroundColor', activeSubComp, preferredOs),
      );
      const clip = parseColorFromNode(
        getFirstChildByTag(classNode, 'MeterClipColor', activeSubComp, preferredOs),
      );
      const swNode = getFirstChildByTag(classNode, 'ColorSwitchValues', activeSubComp, preferredOs);
      const colorSwitchValues = swNode?.text
        ? swNode.text
            .split(/\s+/)
            .map((v) => Number(v))
            .filter((n) => Number.isFinite(n))
        : [];
      polygonVu = { meterColors, backgroundColor: bg, clipColor: clip, colorSwitchValues };
    }

    // Arc / ArcMarker
    if (primitive === 'Arc' || primitive === 'ArcMarker') {
      const arcThicknessNode = getFirstChildByTag(classNode, 'ArcThickness', activeSubComp, preferredOs);
      const arcStartNode = getFirstChildByTag(classNode, 'ArcStartDeg', activeSubComp, preferredOs);
      const arcEndNode = getFirstChildByTag(classNode, 'ArcEndDeg', activeSubComp, preferredOs);
      const markLenNode = getFirstChildByTag(classNode, 'MarkLength', activeSubComp, preferredOs);
      const markThickNode = getFirstChildByTag(classNode, 'MarkThickness', activeSubComp, preferredOs);

      const collectColors = (tag: string): GuiColor[] =>
        getChildrenByTag(classNode, tag, activeSubComp, preferredOs)
          .map(parseColorFromNode)
          .filter((c): c is GuiColor => Boolean(c));

      arc = {
        thickness: arcThicknessNode ? parseNumber(arcThicknessNode.text, 6) : undefined,
        startDeg: arcStartNode ? parseNumber(arcStartNode.text, 0) : undefined,
        endDeg: arcEndNode ? parseNumber(arcEndNode.text, 360) : undefined,
        markLength: markLenNode ? parseNumber(markLenNode.text, 0) : undefined,
        markThickness: markThickNode ? parseNumber(markThickNode.text, 0) : undefined,
        colors: collectColors('ArcColor'),
        swappedColors: collectColors('ArcSwappedColor'),
        highlightColors: collectColors('ArcHighlightColor'),
        swappedHighlightColors: collectColors('ArcSwappedHighlightColor'),
        markColor: parseColorFromNode(
          getFirstChildByTag(classNode, 'MarkColor', activeSubComp, preferredOs),
        ),
        markHighlightColor: parseColorFromNode(
          getFirstChildByTag(classNode, 'MarkHighlightColor', activeSubComp, preferredOs),
        ),
      };
    }

    // DigitDisplay
    const digitListNode = getFirstChildByTag(classNode, 'DigitList', activeSubComp, preferredOs);
    if (digitListNode) {
      digits = getChildrenByTag(digitListNode, 'Image', activeSubComp, preferredOs)
        .filter((d) => Boolean(d.attrs.ResID))
        .map((d) => ({
          resId: d.attrs.ResID.trim(),
          char: d.attrs.Type ?? '',
          color: d.attrs.Color || undefined,
        }));
    }
    const digitDrawAreaNode = getFirstChildByTag(
      classNode,
      'DigitDrawArea',
      activeSubComp,
      preferredOs,
    );
    const digitAlignNode = getFirstChildByTag(
      classNode,
      'DigitsAlignment',
      activeSubComp,
      preferredOs,
    );
    const digitMaxNode = getFirstChildByTag(
      classNode,
      'MaximumDisplayDigits',
      activeSubComp,
      preferredOs,
    );
    const digitAlwaysMaxNode = getFirstChildByTag(
      classNode,
      'AlwaysDisplayMaximumDigits',
      activeSubComp,
      preferredOs,
    );
    const digitAlwaysSignNode = getFirstChildByTag(
      classNode,
      'AlwaysShowSign',
      activeSubComp,
      preferredOs,
    );
    const digitFirstStatusNode = getFirstChildByTag(
      classNode,
      'UseFirstDigitAsStatusIndication',
      activeSubComp,
      preferredOs,
    );
    const digitSpaceNode = getFirstChildByTag(
      classNode,
      'SpaceBetweenDigits',
      activeSubComp,
      preferredOs,
    );
    const digitOverlapNode = getFirstChildByTag(
      classNode,
      'DigitsOverlap',
      activeSubComp,
      preferredOs,
    );
    if (
      digitDrawAreaNode ||
      digitAlignNode ||
      digitMaxNode ||
      digitAlwaysMaxNode ||
      digitAlwaysSignNode ||
      digitFirstStatusNode ||
      digitSpaceNode ||
      digitOverlapNode
    ) {
      let ddArea: GuiRect | undefined;
      if (digitDrawAreaNode) {
        ddArea = parseRectFromNode(digitDrawAreaNode);
        ddArea.l += ox;
        ddArea.t += oy;
      }
      const rawAlign = digitAlignNode?.text?.trim().toLowerCase();
      const alignment: 'left' | 'center' | 'right' | undefined =
        rawAlign === 'left' || rawAlign === 'center' || rawAlign === 'right'
          ? rawAlign
          : undefined;
      const maxDigits = digitMaxNode ? Math.max(0, Math.round(parseNumber(digitMaxNode.text, 0))) : undefined;
      const alwaysMaxDigits = digitAlwaysMaxNode
        ? digitAlwaysMaxNode.text.trim().toLowerCase() !== 'false'
        : undefined;
      const alwaysShowSign = digitAlwaysSignNode
        ? digitAlwaysSignNode.text.trim().toLowerCase() !== 'false'
        : undefined;
      const useFirstDigitAsStatus = digitFirstStatusNode
        ? digitFirstStatusNode.text.trim().toLowerCase() !== 'false'
        : undefined;
      const spaceBetweenDigits = digitSpaceNode
        ? parseNumber(digitSpaceNode.text, 0)
        : undefined;
      const digitsOverlap = digitOverlapNode
        ? parseNumber(digitOverlapNode.text, 0)
        : undefined;
      digitConfig = {
        drawArea: ddArea,
        alignment,
        maxDigits: maxDigits && maxDigits > 0 ? maxDigits : undefined,
        alwaysMaxDigits,
        alwaysShowSign,
        useFirstDigitAsStatus,
        spaceBetweenDigits,
        digitsOverlap,
      };
      if ((rect.w <= 0 || rect.h <= 0) && ddArea && ddArea.w > 0 && ddArea.h > 0) {
        rect.l = ddArea.l;
        rect.t = ddArea.t;
        rect.w = ddArea.w;
        rect.h = ddArea.h;
      }
    }

    // Overview OvvPlugin AlgType
    const algNode = getFirstChildByTag(classNode, 'AlgType', activeSubComp, preferredOs);
    if (algNode) {
      ovvAlg = {
        algs: algNode.text.trim(),
        emptyAlg: algNode.attrs.EmptyAlg || undefined,
        mapX: algNode.attrs.MapX || undefined,
        mapY: algNode.attrs.MapY || undefined,
        stripNum: algNode.attrs.StripNum || undefined,
        stripType: algNode.attrs.StripType || undefined,
        ovvSec: algNode.attrs.OvvSec || undefined,
        shiftX: algNode.attrs.ShiftX || undefined,
        shiftY: algNode.attrs.ShiftY || undefined,
      };
    }
  }

  // DependentsList (e.g. Graph -> Markers that must render above the graph)
  let dependents: string[] | undefined;
  const depListNode = getFirstChildByTag(node, 'DependentsList', activeSubComp, preferredOs);
  if (depListNode) {
    const depNames = getChildrenByTag(depListNode, 'Dependent', activeSubComp, preferredOs)
      .map((d) => d.text.trim())
      .filter(Boolean);
    if (depNames.length > 0) {
      dependents = depNames;
    }
  }

  // Parameters
  const params: GuiParamRef[] = [];
  for (const paramList of getChildrenByTag(node, 'ParameterList', activeSubComp, preferredOs)) {
    for (const pNode of getChildrenByTag(paramList, 'Param', activeSubComp, preferredOs)) {
      const registerTypes: GuiParamRegister[] = [];
      for (const rt of getChildrenByTag(pNode, 'RegisterType', activeSubComp, preferredOs)) {
        const rawState = rt.attrs.State !== undefined ? parseNumber(rt.attrs.State, Number.NaN) : Number.NaN;
        registerTypes.push({
          type: rt.text.trim(),
          modifiers: rt.attrs.Modifiers || undefined,
          state: Number.isFinite(rawState) ? rawState : undefined,
        });
      }
      for (const r of getChildrenByTag(pNode, 'Register', activeSubComp, preferredOs)) {
        if (r.attrs.Type) {
          registerTypes.push({ type: r.attrs.Type.trim() });
        }
      }

      const ownerParamName = pNode.attrs.Name?.trim() || undefined;
      const directTextWins: GuiTextWin[] = [];
      for (const tw of getChildrenByTag(pNode, 'TextWin', activeSubComp, preferredOs)) {
        const parsed = parseTextWinNode(tw, activeSubComp, preferredOs, defaultFont);
        parsed.paramName = ownerParamName;
        if (parsed.rect) {
          parsed.rect = {
            ...parsed.rect,
            l: parsed.rect.l + ox,
            t: parsed.rect.t + oy,
          };
        }
        directTextWins.push(parsed);
      }
      const stateTextWins: GuiTextWin[] = [];
      for (const twl of getChildrenByTag(pNode, 'TextWinList', activeSubComp, preferredOs)) {
        const inherited = {
          type: twl.attrs.Type || undefined,
          freeText: twl.attrs.FreeText !== undefined ? twl.attrs.FreeText : undefined,
        };
        for (const tw of getChildrenByTag(twl, 'TextWin', activeSubComp, preferredOs)) {
          const parsed = parseTextWinNode(
            tw,
            activeSubComp,
            preferredOs,
            defaultFont,
            inherited,
          );
          parsed.paramName = ownerParamName;
          if (parsed.rect) {
            parsed.rect = {
              ...parsed.rect,
              l: parsed.rect.l + ox,
              t: parsed.rect.t + oy,
            };
          }
          stateTextWins.push(parsed);
        }
      }
      const textWins: GuiTextWin[] = [...directTextWins, ...stateTextWins];

      const bitmapFrames: GuiBitmapFrame[] = [];
      let bitmapRect: GuiRect | undefined;
      for (const bw of getChildrenByTag(pNode, 'BitmapWin', activeSubComp, preferredOs)) {
        const bwPos = getFirstChildByTag(bw, 'PositionRect', activeSubComp, preferredOs);
        if (bwPos && !bitmapRect) {
          const r = parseRectFromNode(bwPos);
          if (r.w > 0 && r.h > 0) {
            r.l += ox;
            r.t += oy;
            bitmapRect = r;
          }
        }
        for (const il of getChildrenByTag(bw, 'ImageList', activeSubComp, preferredOs)) {
          bitmapFrames.push(...parseBitmapFrames(il, activeSubComp, preferredOs, animations));
        }
      }

      const roleNode = getFirstChildByTag(pNode, 'Role', activeSubComp, preferredOs);

      params.push({
        name: (pNode.attrs.Name || '').trim(),
        updateGraphics: pNode.attrs.UpdateGraphics?.toLowerCase() !== 'false',
        leadParam: pNode.attrs.LeadParam?.toLowerCase() === 'true',
        paramArray: pNode.attrs.ParamArray?.toLowerCase() === 'true',
        role: roleNode?.text || undefined,
        registerTypes,
        textWins,
        directTextWins,
        stateTextWins,
        bitmapFrames,
        bitmapRect,
      });
    }
  }

  const lead = params.find((p) => p.leadParam) ?? params[0];
  const allDirectTextWins = params.flatMap((p) => p.directTextWins ?? []);
  const allStateTextWins = params.flatMap((p) => p.stateTextWins ?? []);
  const allTextWins = params.flatMap((p) => p.textWins);
  const primaryTextWin =
    allDirectTextWins.find((tw) => tw.type.toLowerCase() === 'value') ??
    allStateTextWins[0] ??
    allDirectTextWins[0] ??
    allTextWins[0];
  const primaryBitmapFrames = params.flatMap((p) => p.bitmapFrames);

  return {
    zIndex,
    name: (node.attrs.Name || '').trim(),
    classType,
    isCustomClass,
    primitive,
    subComp: parseSubCompList(node.attrs.SubComp),
    rect,
    drawArea,
    backgroundPictRect,
    thumbMovementArea,
    textWindowRelativeToThumb,
    toggleRect,
    direction: dirNode?.text?.toLowerCase() || undefined,
    maxSelection: parseNumber(maxSelNode?.text, 0),
    group: groupNode?.attrs.Name || undefined,
    tabGroup,
    controlledGroups,
    controlledControls,
    tabViewRect,
    masterAlpha,
    disableMode,
    flags,
    selectionImages,
    backgroundImages,
    foregroundImages,
    glossImages,
    imageRects: Object.keys(imageRects).length > 0 ? imageRects : undefined,
    classImages,
    sequenceResId,
    sequenceSteps,
    subSequenceSteps,
    divisions,
    radioGrid,
    menuItems,
    menuItemStates,
    menuItemImages,
    incDecConstant,
    hasExplicitIncDecConstant,
    slit,
    polygonVu,
    arc,
    digits,
    digitConfig,
    controlColor: parseColorFromNode(ctrlColorNode),
    controlColorRect: ctrlColorRectNode ? parseRectFromNode(ctrlColorRectNode) : undefined,
    params,
    primaryParam: lead?.name || undefined,
    textWin: primaryTextWin,
    textWins: allTextWins,
    directTextWins: allDirectTextWins,
    stateTextWins: allStateTextWins,
    bitmapFrames: primaryBitmapFrames,
    animations,
    dependents,
    ovvAlg,
    subViewName: extra?.subViewName,
    batchIndex: extra?.batchIndex,
  };
}

// ---------------------------------------------------------------------------
// 6. GUIXML Parser (Templates, AccumVar/ConfigVar, EMO-Track Batches)
// ---------------------------------------------------------------------------

function collectAllSubComps(node: XmlNode, out: Set<string>): void {
  const list = parseSubCompList(node.attrs.SubComp);
  if (list) {
    for (const s of list) out.add(s);
  }
  for (const ch of node.children) {
    collectAllSubComps(ch, out);
  }
}

export function parseGuiXml(xml: string, options: ParseGuiTreeOptions = {}): ParsedGuiTree {
  const activeSubComp = options.subComp?.trim() || undefined;
  const preferredOs = options.preferredOs ?? 'Win';

  const root = parseXml(xml);
  if (!root) {
    return {
      version: '0',
      viewRect: { l: 0, t: 0, w: 0, h: 0 },
      viewRects: {},
      subViewRects: {},
      picts: [],
      additionalPicts: [],
      additionalPictLists: [],
      controllers: [],
      controllersByName: new Map(),
      discoveredSubComps: [],
      defines: {},
    };
  }

  const discoveredSet = new Set<string>();
  collectAllSubComps(root, discoveredSet);

  const version = root.attrs.version || '0';
  const defaultFontNode = getFirstChildByTag(root, 'DefaultFont', activeSubComp, preferredOs);
  const defaultFont =
    getFirstChildByTag(defaultFontNode ?? root, 'Name', activeSubComp, preferredOs)?.text ||
    undefined;

  // 1. Collect <define>, <AccumVar>, <ConfigVar>, <Template>
  const defines: Record<string, string> = {};
  const accumVars = new Set<string>();
  const configVars = new Set<string>();
  const templates = new Map<string, XmlNode>();

  const collectDefinesRecursively = (node: XmlNode) => {
    for (const ch of node.children) {
      if (!matchesSubComp(ch.attrs.SubComp, activeSubComp)) continue;
      if (ch.tag.toLowerCase() === 'define') {
        for (const [k, v] of Object.entries(ch.attrs)) {
          if (k === 'SubComp' || k === 'OS') continue;
          defines[k] = v;
        }
      } else if (ch.tag === 'ToolbarInfo') {
        collectDefinesRecursively(ch);
      }
    }
  };
  collectDefinesRecursively(root);

  for (const ch of root.children) {
    if (!matchesSubComp(ch.attrs.SubComp, activeSubComp)) continue;
    if (ch.tag === 'AccumVar' && ch.text) {
      accumVars.add(ch.text.trim());
    } else if (ch.tag === 'ConfigVar' && ch.text) {
      configVars.add(ch.text.trim());
    } else if (ch.tag === 'Template' && ch.attrs.Name) {
      templates.set(ch.attrs.Name.trim(), ch);
    }
  }

  // 2. Parse <ViewRect_List>
  const viewRects: Record<string, GuiRect> = {};
  let primaryViewRect: GuiRect | undefined;
  for (const vrl of getChildrenByTag(root, 'ViewRect_List', activeSubComp, preferredOs)) {
    const rects = getChildrenByTag(vrl, 'Rect', activeSubComp, preferredOs);
    rects.forEach((rNode, idx) => {
      const r = parseRectFromNode(rNode);
      const key = rNode.attrs.Name || rNode.attrs.SubComp || (idx === 0 ? 'default' : `rect_${idx}`);
      viewRects[key] = r;
      if (!primaryViewRect) {
        primaryViewRect = r;
      } else if (activeSubComp && rNode.attrs.SubComp) {
        // Prefer exact SubComp ViewRect over generic fallback
        primaryViewRect = r;
      }
    });
  }
  const viewRect = primaryViewRect ?? { l: 0, t: 0, w: 0, h: 0 };

  // 3. Parse <Pict_List> (OS="Win" preferred, SubComp filtered, trim all ResIDs)
  const picts: GuiImageEntry[] = [];
  const additionalPicts: GuiImageEntry[] = [];
  const additionalPictLists: GuiImageEntry[][] = [];

  const parsePictImage = (imgNode: XmlNode): GuiImageEntry | null => {
    const resId = imgNode.attrs.ResID?.trim();
    if (!resId) return null;
    const posNode = getFirstChildByTag(imgNode, 'PositionRect', activeSubComp, preferredOs);
    return {
      resId,
      type: imgNode.attrs.Type || undefined,
      subComp: parseSubCompList(imgNode.attrs.SubComp),
      os: imgNode.attrs.OS || undefined,
      rect: posNode ? parseRectFromNode(posNode) : undefined,
    };
  };

  for (const pl of getChildrenByTag(root, 'Pict_List', activeSubComp, preferredOs)) {
    const imgNodes = getChildrenByTag(pl, 'Image', activeSubComp, preferredOs);
    for (const imgNode of imgNodes) {
      const entry = parsePictImage(imgNode);
      if (entry) picts.push(entry);
    }
    for (const addList of getChildrenByTag(pl, 'AdditionalImageList', activeSubComp, preferredOs)) {
      const group: GuiImageEntry[] = [];
      for (const imgNode of getChildrenByTag(addList, 'Image', activeSubComp, preferredOs)) {
        const entry = parsePictImage(imgNode);
        if (entry) {
          additionalPicts.push(entry);
          group.push(entry);
        }
      }
      additionalPictLists.push(group);
    }
  }

  // 4. Collect EMO-Track <Control_Template_List> and <Control_Template_Batch_List>
  const controlTemplates = new Map<string, XmlNode[]>();
  for (const ctlList of getChildrenByTag(root, 'Control_Template_List', activeSubComp, preferredOs)) {
    for (const ctrl of ctlList.children) {
      if (ctrl.tag !== 'cCONTROLLER') continue;
      if (!matchesSubComp(ctrl.attrs.SubComp, activeSubComp)) continue;
      const name = ctrl.attrs.Name?.trim();
      if (!name) continue;
      const arr = controlTemplates.get(name) ?? [];
      arr.push(ctrl);
      controlTemplates.set(name, arr);
    }
  }

  const controlBatches = new Map<string, XmlNode[]>();
  for (const batchList of getChildrenByTag(
    root,
    'Control_Template_Batch_List',
    activeSubComp,
    preferredOs,
  )) {
    for (const batch of batchList.children) {
      if (batch.tag !== 'Control_Template_Batch') continue;
      if (!matchesSubComp(batch.attrs.SubComp, activeSubComp)) continue;
      const name = batch.attrs.Name?.trim();
      if (!name) continue;
      const arr = controlBatches.get(name) ?? [];
      arr.push(batch);
      controlBatches.set(name, arr);
    }
  }

  // 5. Parse <SubViewRect_List>
  const subViewRects: Record<string, GuiSubViewRect> = {};
  const subViewExpandedControllers: GuiController[] = [];

  for (const svList of getChildrenByTag(root, 'SubViewRect_List', activeSubComp, preferredOs)) {
    for (const sv of getChildrenByTag(svList, 'SubViewRect', activeSubComp, preferredOs)) {
      const svName = sv.attrs.Name?.trim();
      if (!svName) continue;
      // Avoid duplicate SubViewRect expansion when activeSubComp is unset and multiple SubComp variants exist
      if (!activeSubComp && subViewRects[svName]) continue;

      const rNode = getFirstChildByTag(sv, 'Rect', activeSubComp, preferredOs);
      const svRect = parseRectFromNode(rNode);
      const alignNode = getFirstChildByTag(sv, 'Alignment', activeSubComp, preferredOs);
      const batchDataNode = getFirstChildByTag(
        sv,
        'Control_Template_Batch_Data',
        activeSubComp,
        preferredOs,
      );
      const batchName = batchDataNode?.attrs.Name?.trim();
      const batchCount = batchDataNode ? parseNumber(batchDataNode.attrs.Num, 0) : 0;

      const subViewEntry: GuiSubViewRect = {
        name: svName,
        subComp: parseSubCompList(sv.attrs.SubComp),
        rect: svRect,
        horizontalAlign: alignNode?.attrs.horizontal || undefined,
        verticalAlign: alignNode?.attrs.vertical || undefined,
        batchName,
        batchCount,
      };
      subViewRects[svName] = subViewEntry;
      viewRects[svName] = svRect;

      // Expand Control_Template_Batch instances inside this SubViewRect
      if (batchName && batchCount > 0) {
        const candidates = controlBatches.get(batchName) ?? [];
        const batchNode =
          candidates.find((b) => b.attrs.Type !== 'PlaceHolder' && Boolean(b.attrs.SubComp)) ??
          candidates.find((b) => b.attrs.Type !== 'PlaceHolder');
        if (batchNode) {
          const batchW = parseNumber(batchNode.attrs.width ?? batchNode.attrs.w, svRect.w);
          const batchH = parseNumber(batchNode.attrs.height ?? batchNode.attrs.h, 0);
          const horiz = (subViewEntry.horizontalAlign || '').toLowerCase();
          const vert = (subViewEntry.verticalAlign || '').toLowerCase();

          const dataEntries = getChildrenByTag(
            batchNode,
            'Control_Template_Data',
            activeSubComp,
            preferredOs,
          ).filter((d) => d.attrs.Type !== 'PlaceHolder');

          for (let i = 0; i < batchCount; i++) {
            let itemX = svRect.l;
            let itemY = svRect.t;

            if (horiz === 'spread' && batchCount > 1 && batchW > 0) {
              const gapX = Math.max(0, (svRect.w - batchW * batchCount) / (batchCount - 1));
              itemX = svRect.l + Math.round(i * (batchW + gapX));
              if (vert === 'center' && batchH > 0) {
                itemY = svRect.t + Math.round((svRect.h - batchH) / 2);
              }
            } else {
              if (horiz === 'center' && batchW > 0) {
                itemX = svRect.l + Math.round((svRect.w - batchW) / 2);
              }
              if (vert === 'spread' && batchCount > 1 && batchH > 0) {
                const gapY = Math.max(0, (svRect.h - batchH * batchCount) / (batchCount - 1));
                itemY = svRect.t + Math.round(i * (batchH + gapY));
              } else {
                itemY = svRect.t + i * batchH;
              }
            }

            for (const dataRef of dataEntries) {
              const tplName = dataRef.attrs.Name?.trim();
              if (!tplName) continue;
              const tplCandidates = controlTemplates.get(tplName);
              if (!tplCandidates || tplCandidates.length === 0) continue;
              const ctrlNode =
                (activeSubComp
                  ? tplCandidates.find((c) => Boolean(c.attrs.SubComp))
                  : undefined) ?? tplCandidates[0];
              const expanded = extractController(
                ctrlNode,
                0,
                activeSubComp,
                preferredOs,
                defaultFont,
                {
                  subViewName: svName,
                  batchIndex: i,
                  offsetX: itemX,
                  offsetY: itemY,
                },
              );
              subViewExpandedControllers.push(expanded);
            }
          }
        }
      }
    }
  }

  // 6. Walk document tree in exact declaration order, expanding <cCONTROLLER>, <Instance>, <InstanceArray>
  const controllers: GuiController[] = [];
  const MAX_TEMPLATE_DEPTH = 16;

  const mergeScope = (
    parentScope: Record<string, string>,
    instanceAttrs: Record<string, string>,
  ): Record<string, string> => {
    const next: Record<string, string> = { ...parentScope };
    for (const [k, rawVal] of Object.entries(instanceAttrs)) {
      if (k === 'Template' || k === 'SubComp' || k === 'ArraySize' || k === 'ArrayVar') {
        continue;
      }
      const val = expandVariables(rawVal, parentScope);
      if (accumVars.has(k)) {
        const prevNum = parseNumber(parentScope[k], 0);
        const addNum = parseNumber(val, Number.NaN);
        if (Number.isFinite(addNum)) {
          next[k] = String(prevNum + addNum);
        } else {
          next[k] = val;
        }
      } else {
        // ConfigVar or regular template parameter overrides parent scope
        next[k] = val;
      }
    }
    return next;
  };

  const expandContainer = (
    container: XmlNode,
    scope: Record<string, string>,
    depth: number,
  ): void => {
    if (depth > MAX_TEMPLATE_DEPTH) return;

    for (const child of container.children) {
      if (!matchesSubComp(child.attrs.SubComp, activeSubComp)) continue;

      if (child.tag === 'cCONTROLLER') {
        const expandedNode =
          depth > 0 || Object.keys(scope).length > 0 ? cloneAndExpandNode(child, scope) : child;
        const ctrl = extractController(
          expandedNode,
          controllers.length,
          activeSubComp,
          preferredOs,
          defaultFont,
        );
        // Skip leaked unexpanded template placeholder controllers (e.g. "$(GUI_NAME_BASE)...")
        if (!ctrl.name.includes('$(')) {
          controllers.push(ctrl);
        }
      } else if (child.tag === 'Instance') {
        const tplName = expandVariables(child.attrs.Template || '', scope);
        const tpl = templates.get(tplName);
        if (!tpl || !matchesSubComp(tpl.attrs.SubComp, activeSubComp)) continue;
        const nextScope = mergeScope(scope, child.attrs);
        expandContainer(tpl, nextScope, depth + 1);
      } else if (child.tag === 'InstanceArray') {
        const tplName = expandVariables(child.attrs.Template || '', scope);
        const tpl = templates.get(tplName);
        if (!tpl || !matchesSubComp(tpl.attrs.SubComp, activeSubComp)) continue;

        const arraySize = Math.max(0, Math.floor(parseNumber(child.attrs.ArraySize, 0)));
        const arrayVar = child.attrs.ArrayVar?.trim() || '';
        const shiftX = parseNumber(child.attrs.ShiftX, 0);
        const shiftY = parseNumber(child.attrs.ShiftY, 0);
        const baseScope = mergeScope(scope, child.attrs);
        const startVarNum = arrayVar ? parseNumber(baseScope[arrayVar], 0) : 0;
        const baseLeft = parseNumber(baseScope.Left, 0);
        const baseTop = parseNumber(baseScope.Top, 0);

        for (let i = 0; i < arraySize; i++) {
          const iterScope: Record<string, string> = { ...baseScope };
          if (arrayVar) {
            iterScope[arrayVar] = String(startVarNum + i);
          }
          if (shiftX !== 0) {
            iterScope.Left = String(baseLeft + shiftX * i);
          }
          if (shiftY !== 0) {
            iterScope.Top = String(baseTop + shiftY * i);
          }
          expandContainer(tpl, iterScope, depth + 1);
        }
      } else if (child.tag === 'Control_List') {
        // Some plugins wrap controllers inside <Control_List>
        expandContainer(child, scope, depth);
      }
    }
  };

  // Seed initial scope with <define> globals and zeroed AccumVars/ConfigVars
  const rootScope: Record<string, string> = { ...defines };
  for (const av of accumVars) {
    if (rootScope[av] === undefined) rootScope[av] = '0';
  }
  for (const cv of configVars) {
    if (rootScope[cv] === undefined) rootScope[cv] = '';
  }

  expandContainer(root, rootScope, 0);

  // Append SubViewRect batch-expanded controllers with sequential zIndex
  for (const svCtrl of subViewExpandedControllers) {
    svCtrl.zIndex = controllers.length;
    controllers.push(svCtrl);
  }

  // 7. Reorder by <ControlOrder_List> (when present) and enforce <DependentsList> layering
  const controlOrderRank = new Map<string, number>();
  const orderListRoot = getFirstChildByTag(root, 'ControlOrder_List', activeSubComp, preferredOs);
  if (orderListRoot) {
    const orderNode = getFirstChildByTag(orderListRoot, 'ControlOrder', activeSubComp, preferredOs);
    if (orderNode) {
      const orderCtrls = getChildrenByTag(orderNode, 'Control', activeSubComp, preferredOs);
      orderCtrls.forEach((cn, idx) => {
        const name = cn.attrs.Name?.trim();
        if (name && !controlOrderRank.has(name)) {
          controlOrderRank.set(name, idx);
        }
      });
    }
  }

  if (controlOrderRank.size > 0) {
    const origIdx = new Map<GuiController, number>();
    controllers.forEach((c, i) => origIdx.set(c, i));
    controllers.sort((a, b) => {
      const ra = controlOrderRank.get(a.name);
      const rb = controlOrderRank.get(b.name);
      if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
      if (ra !== undefined && rb === undefined) return -1;
      if (ra === undefined && rb !== undefined) return 1;
      return (origIdx.get(a) ?? 0) - (origIdx.get(b) ?? 0);
    });
  }

  // Ensure any dependent control (e.g. Marker listed in Graph's <DependentsList>) renders above its parent
  const byNameIdx = () => {
    const m = new Map<string, number>();
    controllers.forEach((c, i) => {
      if (c.name && !m.has(c.name)) m.set(c.name, i);
    });
    return m;
  };
  const maxDepPasses = Math.max(8, controllers.length * 2);
  for (let pass = 0; pass < maxDepPasses; pass++) {
    let moved = false;
    const idxMap = byNameIdx();
    for (let i = 0; i < controllers.length; i++) {
      const parent = controllers[i];
      if (!parent.dependents || parent.dependents.length === 0) continue;
      for (const depName of parent.dependents) {
        const depIdx = idxMap.get(depName);
        if (depIdx !== undefined && depIdx < i) {
          const [depCtrl] = controllers.splice(depIdx, 1);
          controllers.splice(i, 0, depCtrl);
          moved = true;
          break;
        }
      }
      if (moved) break;
    }
    if (!moved) break;
  }

  // Push DrawTopMost controllers to the top and assign spaced z-indices (step=2 so ExternalTextWin fits at +1)
  const normalCtrls: GuiController[] = [];
  const topMostCtrls: GuiController[] = [];
  for (const c of controllers) {
    if (c.flags.DrawTopMost === true) topMostCtrls.push(c);
    else normalCtrls.push(c);
  }
  controllers.length = 0;
  controllers.push(...normalCtrls, ...topMostCtrls);
  controllers.forEach((c, idx) => {
    c.zIndex = idx * 2 + 2;
  });

  const controllersByName = new Map<string, GuiController>();
  const menuByParam = new Map<
    string,
    { items: string[]; states?: Array<number | undefined> }
  >();
  for (const c of controllers) {
    if (c.name) {
      controllersByName.set(c.name, c);
    }
    if (c.primaryParam && c.menuItems && c.menuItems.length > 0 && !menuByParam.has(c.primaryParam)) {
      menuByParam.set(c.primaryParam, { items: c.menuItems, states: c.menuItemStates });
    }
  }
  for (const c of controllers) {
    if (c.primaryParam && (!c.menuItems || c.menuItems.length === 0)) {
      const siblingMenu = menuByParam.get(c.primaryParam);
      if (siblingMenu) {
        c.fallbackMenuItems = siblingMenu.items;
        c.fallbackMenuItemStates = siblingMenu.states;
      }
    }
  }

  return {
    version,
    defaultFont,
    viewRect,
    viewRects,
    subViewRects,
    picts,
    additionalPicts,
    additionalPictLists,
    controllers,
    controllersByName,
    discoveredSubComps: Array.from(discoveredSet).sort(),
    defines,
  };
}

// ---------------------------------------------------------------------------
// 6b. Waves Skin XML (`Resources/Skin/1001`) Parser & Patch Engine
// ---------------------------------------------------------------------------

export interface ParsedSkinControllerPatch {
  name: string;
  hasClass: boolean;
  hasRect: boolean;
  hasFlags: boolean;
  hasParams: boolean;
  hasImages: boolean;
  hasDirection: boolean;
  hasGroup: boolean;
  parsed: GuiController;
}

export interface ParsedSkinDef {
  name: string;
  fatherName?: string;
  hideControls?: boolean;
  viewRect?: GuiRect;
  picts?: GuiImageEntry[];
  additionalPictLists?: GuiImageEntry[][];
  controlPatches: ParsedSkinControllerPatch[];
}

export interface ParsedSkinTable {
  skins: ParsedSkinDef[];
  byName: Map<string, ParsedSkinDef>;
}

/**
 * Parse a Waves `Resources/Skin/1001` XML file (`<Skins><Skin Name="..." FatherName="...">`).
 * Mirrors `CStandardGUI_X::UpdateFromSkinXML` / `WCSkinsData` semantics for dynamic
 * Collapse/Expand and skin-switched views across all Waves V17 bundles.
 */
export function parseSkinXml(
  xml: string,
  options: ParseGuiTreeOptions = {},
): ParsedSkinTable {
  const activeSubComp = options.subComp?.trim() || undefined;
  const preferredOs = options.preferredOs ?? 'Win';
  const skins: ParsedSkinDef[] = [];
  const byName = new Map<string, ParsedSkinDef>();

  const root = parseXml(xml);
  if (!root) return { skins, byName };

  const skinNodes =
    root.tag === 'Skin'
      ? [root]
      : getChildrenByTag(root, 'Skin', activeSubComp, preferredOs);

  const parsePictImage = (imgNode: XmlNode): GuiImageEntry | null => {
    const resId = imgNode.attrs.ResID?.trim();
    if (!resId) return null;
    const posNode = getFirstChildByTag(imgNode, 'PositionRect', activeSubComp, preferredOs);
    return {
      resId,
      type: imgNode.attrs.Type || undefined,
      subComp: parseSubCompList(imgNode.attrs.SubComp),
      os: imgNode.attrs.OS || undefined,
      rect: posNode ? parseRectFromNode(posNode) : undefined,
    };
  };

  for (const skinNode of skinNodes) {
    const name = skinNode.attrs.Name?.trim();
    if (!name) continue;
    const fatherName = skinNode.attrs.FatherName?.trim() || undefined;
    const hideControls = skinNode.attrs.HideControls?.trim().toLowerCase() === 'true';

    // 1. Optional <ViewRect_List>
    let viewRect: GuiRect | undefined;
    for (const vrl of getChildrenByTag(skinNode, 'ViewRect_List', activeSubComp, preferredOs)) {
      const rects = getChildrenByTag(vrl, 'Rect', activeSubComp, preferredOs);
      for (const rNode of rects) {
        const r = parseRectFromNode(rNode);
        if (r.w <= 0 || r.h <= 0) continue;
        if (!viewRect || (activeSubComp && rNode.attrs.SubComp)) {
          viewRect = r;
        }
      }
    }

    // 2. Optional <Pict_List>
    let picts: GuiImageEntry[] | undefined;
    let additionalPictLists: GuiImageEntry[][] | undefined;
    const pictLists = getChildrenByTag(skinNode, 'Pict_List', activeSubComp, preferredOs);
    if (pictLists.length > 0) {
      picts = [];
      additionalPictLists = [];
      for (const pl of pictLists) {
        for (const imgNode of getChildrenByTag(pl, 'Image', activeSubComp, preferredOs)) {
          const entry = parsePictImage(imgNode);
          if (entry) picts.push(entry);
        }
        for (const addList of getChildrenByTag(
          pl,
          'AdditionalImageList',
          activeSubComp,
          preferredOs,
        )) {
          const group: GuiImageEntry[] = [];
          for (const imgNode of getChildrenByTag(addList, 'Image', activeSubComp, preferredOs)) {
            const entry = parsePictImage(imgNode);
            if (entry) group.push(entry);
          }
          additionalPictLists.push(group);
        }
      }
    }

    // 3. Optional <Control_List> incremental patches
    const controlPatches: ParsedSkinControllerPatch[] = [];
    for (const cl of getChildrenByTag(skinNode, 'Control_List', activeSubComp, preferredOs)) {
      for (const cNode of getChildrenByTag(cl, 'cCONTROLLER', activeSubComp, preferredOs)) {
        const ctrlName = cNode.attrs.Name?.trim();
        if (!ctrlName) continue;
        const hasClass = Boolean(getFirstChildByTag(cNode, 'Class', activeSubComp, preferredOs));
        const hasRect = Boolean(
          getFirstChildByTag(cNode, 'ControlRect', activeSubComp, preferredOs) ||
            getFirstChildByTag(cNode, 'ControlRectOffset', activeSubComp, preferredOs),
        );
        const hasFlags = getChildrenByTag(cNode, 'Flags', activeSubComp, preferredOs).length > 0;
        const hasParams = Boolean(
          getFirstChildByTag(cNode, 'ParameterList', activeSubComp, preferredOs),
        );
        const hasImages =
          getChildrenByTag(cNode, 'ImageList', activeSubComp, preferredOs).length > 0;
        const hasDirection = Boolean(
          getFirstChildByTag(cNode, 'Direction', activeSubComp, preferredOs),
        );
        const hasGroup = Boolean(
          getFirstChildByTag(cNode, 'Group', activeSubComp, preferredOs),
        );
        const parsed = extractController(cNode, 0, activeSubComp, preferredOs);
        controlPatches.push({
          name: ctrlName,
          hasClass,
          hasRect,
          hasFlags,
          hasParams,
          hasImages,
          hasDirection,
          hasGroup,
          parsed,
        });
      }
    }

    const def: ParsedSkinDef = {
      name,
      fatherName,
      hideControls,
      viewRect,
      picts,
      additionalPictLists,
      controlPatches,
    };
    skins.push(def);
    byName.set(name, def);
  }

  return { skins, byName };
}

/**
 * Apply a named `<Skin>` (and its `FatherName` inheritance chain) onto a base `ParsedGuiTree`,
 * returning a new immutable `ParsedGuiTree` without mutating the cached default tree.
 */
export function applySkinToTree(
  baseTree: ParsedGuiTree,
  skinTable: ParsedSkinTable | null | undefined,
  skinName: string | null | undefined,
): ParsedGuiTree {
  if (!skinTable || !skinName || skinName === 'Default') {
    return baseTree;
  }
  const leaf = skinTable.byName.get(skinName);
  if (!leaf) return baseTree;

  // Build inheritance chain from root ancestor (below "Default") down to leaf
  const chain: ParsedSkinDef[] = [];
  const visited = new Set<string>();
  let cur: ParsedSkinDef | undefined = leaf;
  while (cur && !visited.has(cur.name)) {
    visited.add(cur.name);
    chain.push(cur);
    if (!cur.fatherName || cur.fatherName === 'Default') break;
    cur = skinTable.byName.get(cur.fatherName);
  }
  chain.reverse();

  let viewRect = baseTree.viewRect;
  let picts = baseTree.picts;
  let additionalPicts = baseTree.additionalPicts;
  let additionalPictLists = baseTree.additionalPictLists;
  let controllers = baseTree.controllers.map((c) => ({ ...c, flags: { ...c.flags } }));

  for (const skin of chain) {
    if (skin.viewRect && skin.viewRect.w > 0 && skin.viewRect.h > 0) {
      viewRect = skin.viewRect;
    }
    if (skin.picts && skin.picts.length > 0) {
      picts = skin.picts;
      additionalPictLists = skin.additionalPictLists ?? [];
      additionalPicts = additionalPictLists.flat();
    }
    if (skin.controlPatches.length > 0 || skin.hideControls) {
      const patchByName = new Map<string, ParsedSkinControllerPatch>();
      for (const p of skin.controlPatches) {
        patchByName.set(p.name, p);
      }
      const matchedNames = new Set<string>();
      controllers = controllers.map((orig) => {
        const patch = patchByName.get(orig.name);
        if (!patch) {
          // Waves <Skin HideControls="true"> hides every ancestor control not explicitly listed
          if (skin.hideControls) {
            return { ...orig, flags: { ...orig.flags, Hidden: true } };
          }
          return orig;
        }
        matchedNames.add(orig.name);
        const p = patch.parsed;
        const nextFlags = patch.hasFlags ? { ...orig.flags, ...p.flags } : { ...orig.flags };
        if (skin.hideControls && !(patch.hasFlags && p.flags.Hidden === true)) {
          nextFlags.Hidden = false;
        }
        const next: GuiController = {
          ...orig,
          flags: nextFlags,
        };
        if (patch.hasGroup) {
          next.group = p.group;
        }
        if (patch.hasClass) {
          next.classType = p.classType;
          next.isCustomClass = p.isCustomClass;
          next.primitive = p.primitive;
          next.classImages = p.classImages;
          next.tabGroup = p.tabGroup ?? orig.tabGroup;
          next.controlledGroups = p.controlledGroups;
          next.controlledControls = p.controlledControls;
          next.tabViewRect = p.tabViewRect;
          if (p.sequenceResId !== undefined) next.sequenceResId = p.sequenceResId;
          if (p.sequenceSteps !== undefined) next.sequenceSteps = p.sequenceSteps;
          if (p.subSequenceSteps !== undefined) next.subSequenceSteps = p.subSequenceSteps;
          if (p.drawArea !== undefined) next.drawArea = p.drawArea;
          if (p.thumbMovementArea !== undefined) next.thumbMovementArea = p.thumbMovementArea;
          if (p.textWindowRelativeToThumb !== undefined) {
            next.textWindowRelativeToThumb = p.textWindowRelativeToThumb;
          }
          if (p.toggleRect !== undefined) next.toggleRect = p.toggleRect;
          if (p.divisions !== undefined) next.divisions = p.divisions;
          if (p.radioGrid !== undefined) next.radioGrid = p.radioGrid;
          if (p.menuItems !== undefined) next.menuItems = p.menuItems;
          if (p.digits !== undefined) next.digits = p.digits;
          if (p.digitConfig !== undefined) next.digitConfig = p.digitConfig;
        }
        if (patch.hasRect) {
          next.rect = p.rect;
        }
        if (patch.hasDirection) {
          next.direction = p.direction;
        }
        if (patch.hasImages) {
          next.selectionImages = p.selectionImages;
          next.backgroundImages = p.backgroundImages;
          next.foregroundImages = p.foregroundImages;
          next.glossImages = p.glossImages;
          next.imageRects = p.imageRects;
          if (p.animations.length > 0) next.animations = p.animations;
        }
        if (patch.hasParams) {
          next.params = p.params;
          next.primaryParam = p.primaryParam ?? orig.primaryParam;
          next.bitmapFrames = p.bitmapFrames;
          next.textWin = p.textWin;
          next.textWins = p.textWins;
          next.directTextWins = p.directTextWins;
          next.stateTextWins = p.stateTextWins;
        }
        return next;
      });
      // Append any skin-only controls not present in the base tree
      for (const patch of skin.controlPatches) {
        if (matchedNames.has(patch.name)) continue;
        if (patch.hasClass && patch.hasRect) {
          controllers.push({ ...patch.parsed, zIndex: controllers.length });
        }
      }
    }
  }

  const controllersByName = new Map<string, GuiController>();
  for (const c of controllers) {
    if (c.name) controllersByName.set(c.name, c);
  }

  return {
    ...baseTree,
    viewRect,
    picts,
    additionalPicts,
    additionalPictLists,
    controllers,
    controllersByName,
  };
}

// ---------------------------------------------------------------------------
// 7. ParamXML Parser
// ---------------------------------------------------------------------------

export function parseParamXml(xml: string, subComp?: string): ParsedParamTable {
  const activeSubComp = subComp?.trim() || undefined;
  const root = parseXml(xml);
  if (!root) {
    return { params: [], byName: new Map() };
  }

  const params: ParsedParam[] = [];
  const byName = new Map<string, ParsedParam>();

  const paramNodes = root.children.filter(
    (c) =>
      (c.tag === 'Parameter' || c.tag === 'cPARAM') &&
      matchesSubComp(c.attrs.SubComp, activeSubComp),
  );

  for (const pNode of paramNodes) {
    const name = (pNode.attrs.Name || '').trim();
    if (!name) continue;

    const parentName = (pNode.attrs.Parent || '').trim();
    const parentParam = parentName ? byName.get(parentName) : undefined;

    const scaleNode = getFirstChildByTag(pNode, 'Scale', activeSubComp);
    const minNode = scaleNode
      ? (getFirstChildByTag(scaleNode, 'Minimum', activeSubComp) ??
        getFirstChildByTag(scaleNode, 'Min', activeSubComp))
      : undefined;
    const maxNode = scaleNode
      ? (getFirstChildByTag(scaleNode, 'Maximum', activeSubComp) ??
        getFirstChildByTag(scaleNode, 'Max', activeSubComp))
      : undefined;
    const resNode = scaleNode
      ? getFirstChildByTag(scaleNode, 'Resolution', activeSubComp)
      : undefined;
    const scaleTypeNode = scaleNode
      ? getFirstChildByTag(scaleNode, 'ScaleType', activeSubComp)
      : undefined;

    const scaleType = (
      scaleTypeNode?.attrs.Type ||
      scaleTypeNode?.text ||
      parentParam?.scaleType ||
      'linear'
    ).trim();

    let linearRanges: { state: number[]; realWorld: number[] } | undefined =
      parentParam?.linearRanges;
    if (scaleTypeNode && scaleType.toLowerCase() === 'linearranges') {
      const stateNode = getFirstChildByTag(scaleTypeNode, 'State', activeSubComp);
      const rwNode = getFirstChildByTag(scaleTypeNode, 'RealWorld', activeSubComp);
      if (stateNode?.text && rwNode?.text) {
        const state = stateNode.text
          .split(/\s+/)
          .map(Number)
          .filter((n) => Number.isFinite(n));
        const realWorld = rwNode.text
          .split(/\s+/)
          .map(Number)
          .filter((n) => Number.isFinite(n));
        if (state.length > 0 && state.length === realWorld.length) {
          linearRanges = { state, realWorld };
        }
      }
    }

    const min = minNode ? parseNumber(minNode.text, 0) : (parentParam?.min ?? 0);
    const max = maxNode ? parseNumber(maxNode.text, 1) : (parentParam?.max ?? 1);
    const resolution = resNode
      ? parseNumber(resNode.text, 0.01)
      : (parentParam?.resolution ?? 0.01);

    const initNode = getFirstChildByTag(pNode, 'InitialValue', activeSubComp);
    const resetNode = getFirstChildByTag(pNode, 'ResetValue', activeSubComp);
    const labelNode = getFirstChildByTag(pNode, 'Label', activeSubComp);
    const unitsNode = getFirstChildByTag(pNode, 'Units', activeSubComp);
    const dispFnNode = getFirstChildByTag(pNode, 'DisplayFunction', activeSubComp);
    const meterTypeNode = getFirstChildByTag(pNode, 'MeterType', activeSubComp);
    const extClassNode = getFirstChildByTag(pNode, 'ExtensionClass', activeSubComp);
    const extDescNode = extClassNode
      ? getFirstChildByTag(extClassNode, 'Description', activeSubComp)
      : undefined;
    const extOrientationNode = extDescNode
      ? getFirstChildByTag(extDescNode, 'Orientation', activeSubComp)
      : undefined;
    const extMeterTypeNode = extDescNode
      ? getFirstChildByTag(extDescNode, 'MeterType', activeSubComp)
      : undefined;
    const linkGroupsNode = getFirstChildByTag(pNode, 'LinkGroups', activeSubComp);
    const parsedLinkGroups = linkGroupsNode?.text
      ? linkGroupsNode.text
          .split(/\s+/)
          .map((s) => Number.parseInt(s, 10))
          .filter((n) => Number.isInteger(n))
      : undefined;
    const linkGroups =
      parsedLinkGroups && parsedLinkGroups.length > 0
        ? parsedLinkGroups
        : parentParam?.linkGroups;

    const linkCtrlRoot = getFirstChildByTag(
      pNode,
      'LinkGroupsThisParamControls',
      activeSubComp,
    );
    let linkControls: ParamLinkGroupControl[] | undefined = parentParam?.linkControls;
    if (linkCtrlRoot) {
      const list: ParamLinkGroupControl[] = [];
      for (const gNode of getChildrenByTag(linkCtrlRoot, 'Group', activeSubComp)) {
        const numsNode = getFirstChildByTag(gNode, 'GroupNumbers', activeSubComp);
        const enNode = getFirstChildByTag(gNode, 'LinkEnabledValue', activeSubComp);
        const fnNode = getFirstChildByTag(gNode, 'LinkFunction', activeSubComp);
        const groupNumbers = (numsNode?.text || '')
          .split(/\s+/)
          .map((s) => Number.parseInt(s, 10))
          .filter((n) => Number.isInteger(n));
        if (groupNumbers.length === 0) continue;
        const enabledValue = parseNumber(enNode?.text, 1);
        const fnRaw = (fnNode?.text || 'relative').trim().toLowerCase();
        list.push({
          groupNumbers,
          enabledValue,
          linkFunction: fnRaw === 'absolute' ? 'absolute' : 'relative',
        });
      }
      if (list.length > 0) {
        linkControls = list;
      }
    }

    const discreteLabels: Record<string, string> = parentParam
      ? { ...parentParam.discreteLabels }
      : {};
    const dispStringsNode = getFirstChildByTag(pNode, 'DisplayStrings', activeSubComp);
    if (dispStringsNode) {
      for (const rw of dispStringsNode.children) {
        if (rw.tag === 'RealWorld' && rw.attrs.Value !== undefined) {
          discreteLabels[rw.attrs.Value.trim()] = (rw.attrs.String ?? rw.text ?? '').trim();
        }
      }
    }

    const flagsNode = getFirstChildByTag(pNode, 'Flags', activeSubComp);
    const hasDisplayOnlyNode = Boolean(
      getFirstChildByTag(pNode, 'DisplayOnlyParam', activeSubComp) ||
        (flagsNode && getFirstChildByTag(flagsNode, 'DisplayOnlyParam', activeSubComp)),
    );
    const displayOnly = hasDisplayOnlyNode || Boolean(parentParam?.displayOnly);

    const parsed: ParsedParam = {
      name,
      label: labelNode?.text || parentParam?.label,
      scaleType,
      min,
      max,
      resolution,
      defaultValue: initNode
        ? parseNumber(initNode.text, min)
        : (parentParam?.defaultValue ?? min),
      defaultValueType: initNode ? initNode.attrs.Type || undefined : parentParam?.defaultValueType,
      resetValue: resetNode ? parseNumber(resetNode.text, min) : parentParam?.resetValue,
      displayFunction: dispFnNode?.text || parentParam?.displayFunction,
      units: unitsNode?.text || parentParam?.units,
      discreteLabels,
      linearRanges,
      displayOnly,
      meterType: meterTypeNode?.text || extMeterTypeNode?.text || parentParam?.meterType,
      extensionClass: extClassNode?.attrs.Type || parentParam?.extensionClass,
      meterOrientation: extOrientationNode?.text || parentParam?.meterOrientation,
      drawClass: (() => {
        const dcNode = getFirstChildByTag(pNode, 'DrawClass', activeSubComp);
        if (!dcNode) return parentParam?.drawClass;
        const dcType = dcNode.attrs.Type?.trim() || parentParam?.drawClass?.type || '';
        const readColor = (tag: string): GuiColor | undefined => {
          const cNode = getFirstChildByTag(dcNode, tag, activeSubComp);
          return cNode ? parseColorFromNode(cNode) : undefined;
        };
        const readOptNum = (tag: string): number | undefined => {
          const nNode = getFirstChildByTag(dcNode, tag, activeSubComp);
          if (!nNode) return undefined;
          const v = parseNumber(nNode.text, Number.NaN);
          return Number.isFinite(v) ? v : undefined;
        };
        const imgNode = getFirstChildByTag(dcNode, 'Image', activeSubComp);
        const parentDc = parentParam?.drawClass;
        return {
          type: dcType,
          lineColor: readColor('LineColor') ?? parentDc?.lineColor,
          fgLineColor: readColor('FGLineColor') ?? parentDc?.fgLineColor,
          lineThickness: readOptNum('LineThickness') ?? parentDc?.lineThickness,
          borderColorTop: readColor('BorderLineColorTop') ?? parentDc?.borderColorTop,
          borderColorBottom: readColor('BorderLineColorBottom') ?? parentDc?.borderColorBottom,
          fillColorTop: readColor('FillColorTop') ?? parentDc?.fillColorTop,
          fillColorBottom: readColor('FillColorBottom') ?? parentDc?.fillColorBottom,
          borderThickness: readOptNum('BorderLineThickness') ?? parentDc?.borderThickness,
          imageResId: imgNode?.attrs.ResID?.trim() ?? parentDc?.imageResId,
        };
      })(),
      linkGroups,
      linkControls,
    };

    params.push(parsed);
    byName.set(name, parsed);
  }

  return { params, byName };
}

/**
 * Convert a ParamXML default value into a normalized [0..1] UI value.
 */
/**
 * Convert a normalized [0..1] UI value into a ParamXML real-world value.
 */
export function normalizedToRealWorld(
  param: ParsedParam | undefined,
  normalizedValue: number,
): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(normalizedValue) ? normalizedValue : 0));
  if (!param) return clamped;

  const st = param.scaleType.toLowerCase();
  if (st === 'linearranges' && param.linearRanges && param.linearRanges.state.length >= 2) {
    const { state, realWorld } = param.linearRanges;
    const minS = state[0];
    const maxS = state[state.length - 1];
    const targetS = minS + clamped * (maxS - minS);
    if (targetS <= state[0]) return realWorld[0];
    if (targetS >= state[state.length - 1]) return realWorld[realWorld.length - 1];
    for (let i = 0; i < state.length - 1; i++) {
      if (targetS >= state[i] && targetS <= state[i + 1]) {
        const seg = state[i + 1] - state[i];
        const frac = seg === 0 ? 0 : (targetS - state[i]) / seg;
        return realWorld[i] + frac * (realWorld[i + 1] - realWorld[i]);
      }
    }
  }
  if (st === 'logarithmic' && param.min > 0 && param.max > 0) {
    return param.min * Math.pow(param.max / param.min, clamped);
  }
  return param.min + clamped * (param.max - param.min);
}

/**
 * Convert a ParamXML real-world value back into a normalized [0..1] UI value.
 */
export function realWorldToNormalized(
  param: ParsedParam | undefined,
  realWorldValue: number,
): number {
  if (!Number.isFinite(realWorldValue)) return 0;
  if (!param) return Math.max(0, Math.min(1, realWorldValue));

  const st = param.scaleType.toLowerCase();
  if (st === 'linearranges' && param.linearRanges && param.linearRanges.state.length >= 2) {
    const { state, realWorld } = param.linearRanges;
    const minS = state[0];
    const maxS = state[state.length - 1];
    const spanS = maxS - minS;
    if (spanS === 0) return 0;
    if (realWorldValue <= realWorld[0]) return 0;
    if (realWorldValue >= realWorld[realWorld.length - 1]) return 1;
    for (let i = 0; i < realWorld.length - 1; i++) {
      const a = realWorld[i];
      const b = realWorld[i + 1];
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      if (realWorldValue >= lo && realWorldValue <= hi) {
        const frac = b === a ? 0 : (realWorldValue - a) / (b - a);
        const s = state[i] + frac * (state[i + 1] - state[i]);
        return Math.max(0, Math.min(1, (s - minS) / spanS));
      }
    }
  }
  if (st === 'logarithmic' && param.min > 0 && param.max > 0) {
    const clamped = Math.max(param.min, Math.min(param.max, realWorldValue));
    return Math.max(0, Math.min(1, Math.log(clamped / param.min) / Math.log(param.max / param.min)));
  }
  const span = param.max - param.min;
  if (span <= 0) return 0;
  return Math.max(0, Math.min(1, (realWorldValue - param.min) / span));
}

export function getNormalizedParamDefault(param: ParsedParam | undefined): number {
  if (!param) return 0.5;
  const t = (param.defaultValueType || '').toLowerCase();
  if (t === 'double') {
    return Math.max(0, Math.min(1, param.defaultValue));
  }
  const span = param.max - param.min;
  if (span <= 0) return 0;
  if (param.scaleType.toLowerCase() === 'logarithmic' && param.min > 0 && param.max > 0) {
    const val = Math.max(param.min, Math.min(param.max, param.defaultValue));
    return Math.log(val / param.min) / Math.log(param.max / param.min);
  }
  return Math.max(0, Math.min(1, (param.defaultValue - param.min) / span));
}

/**
 * Format a normalized [0..1] (or discrete) parameter value using ParamXML metadata
 * as a clean fallback when the host/binding doesn't supply a formatted display string.
 */
export function formatParamDisplay(
  param: ParsedParam | undefined,
  value: number,
  includeUnits = false,
): string {
  if (!param) return value.toFixed(2);
  const st = param.scaleType.toLowerCase();
  const clamped = Math.max(0, Math.min(1, value));

  // Discrete toggle / enum: treat [0..1] uniformly as normalized; only values > 1 as raw discrete index
  if (st === 'toggle') {
    const idx =
      value > 1
        ? Math.round(value)
        : Math.round(param.min + clamped * (param.max - param.min));
    const label = param.discreteLabels[String(idx)];
    if (label !== undefined) return label;
    if (param.max === 1 && param.min === 0) {
      if (param.displayFunction?.toLowerCase().includes('inout')) {
        return idx ? 'In' : 'Out';
      }
      return idx ? 'On' : 'Off';
    }
    return String(idx);
  }

  // Piecewise linearRanges
  let rw: number;
  if (param.linearRanges && param.linearRanges.state.length >= 2) {
    const { state, realWorld } = param.linearRanges;
    const sMin = state[0];
    const sMax = state[state.length - 1];
    const targetS = sMin + clamped * (sMax - sMin);
    rw = realWorld[realWorld.length - 1];
    for (let i = 0; i < state.length - 1; i++) {
      if (targetS <= state[i + 1] || i === state.length - 2) {
        const seg = state[i + 1] - state[i];
        const frac = seg === 0 ? 0 : (targetS - state[i]) / seg;
        rw = realWorld[i] + frac * (realWorld[i + 1] - realWorld[i]);
        break;
      }
    }
  } else if (st === 'logarithmic' && param.min > 0 && param.max > 0) {
    rw = param.min * Math.pow(param.max / param.min, clamped);
  } else {
    rw = param.min + clamped * (param.max - param.min);
  }

  const discreteHit = param.discreteLabels[String(Math.round(rw))];
  if (discreteHit !== undefined) return discreteHit;

  const fn = (param.displayFunction || '').toLowerCase();
  let numStr: string;
  if (fn.includes('float0') || param.resolution >= 1) {
    numStr = Math.round(rw).toString();
  } else if (fn.includes('float2')) {
    numStr = rw.toFixed(2);
  } else {
    numStr = rw.toFixed(1);
  }

  return includeUnits && param.units ? `${numStr} ${param.units}` : numStr;
}

// ---------------------------------------------------------------------------
// 8. PageTable Parser (supports both EuCon 3950.xml and LV1 1000.xml)
// ---------------------------------------------------------------------------

export function parsePageTableXml(xml: string, layoutOrSubComp?: string): ParsedPageTable {
  const root = parseXml(xml);
  if (!root) {
    return { format: 'empty', layouts: [], pages: [], orderedControls: [] };
  }

  const target = layoutOrSubComp?.trim().toLowerCase() || '';

  // Format A: <PageTables> -> <PageTableLayouts> -> <PTLayout name="..."> -> <PageTable> -> <Page num="1"> -> <Cell .../>
  if (root.tag === 'PageTables') {
    const layoutsRoot = root.children.find((c) => c.tag === 'PageTableLayouts');
    if (!layoutsRoot) {
      return { format: 'empty', layouts: [], pages: [], orderedControls: [] };
    }

    const layouts: PageTableLayout[] = [];
    for (const ptLayout of layoutsRoot.children) {
      if (ptLayout.tag !== 'PTLayout') continue;
      const layoutName = ptLayout.attrs.name || ptLayout.attrs.Name || 'Default';
      // Prefer the largest / primary PageTable inside a PTLayout (e.g. Av46 or first non-empty)
      const ptNodes = ptLayout.children.filter((c) => c.tag === 'PageTable');
      const bestPt =
        ptNodes.find((p) => p.children.some((ch) => ch.tag === 'Page')) ?? ptNodes[0];
      if (!bestPt) continue;

      const pages: PageTablePage[] = [];
      for (const pageNode of bestPt.children) {
        if (pageNode.tag !== 'Page') continue;
        const num = pageNode.attrs.num || String(pages.length + 1);
        const title = pageNode.attrs.name || `Page ${num}`;
        const cells: PageTableCell[] = [];
        const controls: string[] = [];
        const seen = new Set<string>();

        const pushCtrl = (id: string | undefined) => {
          const clean = id?.trim();
          if (clean && !seen.has(clean)) {
            seen.add(clean);
            controls.push(clean);
          }
        };

        for (const cellNode of pageNode.children) {
          if (cellNode.tag !== 'Cell') continue;
          const knobId = cellNode.attrs.knobID?.trim() || undefined;
          const inOutButtonId = cellNode.attrs.inOutButtonID?.trim() || undefined;
          const selectButtonId = cellNode.attrs.selectButtonID?.trim() || undefined;
          cells.push({
            row: parseNumber(cellNode.attrs.row, 0),
            col: parseNumber(cellNode.attrs.col, 0),
            knobId,
            inOutButtonId,
            selectButtonId,
          });
          pushCtrl(knobId);
          pushCtrl(inOutButtonId);
          pushCtrl(selectButtonId);
        }

        if (controls.length > 0) {
          pages.push({ id: num, title, controls, cells });
        }
      }

      layouts.push({
        name: layoutName,
        tableType: bestPt.attrs.type || undefined,
        pages,
      });
    }

    const activeLayout =
      (target
        ? layouts.find((l) => l.name.toLowerCase() === target) ??
          layouts.find((l) => l.name.toLowerCase().includes(target))
        : undefined) ??
      layouts.find((l) => l.name.toLowerCase().includes('stereo') && l.pages.length > 0) ??
      layouts.find((l) => l.pages.length > 0) ??
      layouts[0];

    const pages = activeLayout?.pages ?? [];
    const orderedControls: string[] = [];
    const globalSeen = new Set<string>();
    for (const p of pages) {
      for (const c of p.controls) {
        if (!globalSeen.has(c)) {
          globalSeen.add(c);
          orderedControls.push(c);
        }
      }
    }

    return {
      format: layouts.length > 0 ? 'eucon' : 'empty',
      layouts,
      pages,
      orderedControls,
    };
  }

  // Format B: <PageTableList> -> <PageTable SECTION="..." PLUGIN_SUBTYPE="..."> -> <Page GROUP="..."> -> <Mapping .../>
  if (root.tag === 'PageTableList') {
    const layouts: PageTableLayout[] = [];
    for (const ptNode of root.children) {
      if (ptNode.tag !== 'PageTable') continue;
      const section = ptNode.attrs.SECTION || '';
      const subComp = parseSubCompList(ptNode.attrs.PLUGIN_SUBTYPE);
      const layoutName = ptNode.attrs.PLUGIN_SUBTYPE || section || 'Default';
      const pages: PageTablePage[] = [];

      for (const pageNode of ptNode.children) {
        if (pageNode.tag !== 'Page') continue;
        const group = pageNode.attrs.GROUP || `Page ${pages.length + 1}`;
        const channel = pageNode.attrs.CHANNEL || undefined;
        const controls: string[] = [];
        const seen = new Set<string>();

        for (const mapNode of pageNode.children) {
          if (mapNode.tag !== 'Mapping') continue;
          const ctrlName = (
            mapNode.attrs.PLUGIN_CONTROL ||
            mapNode.attrs.CONTROL ||
            ''
          ).trim();
          if (ctrlName && !seen.has(ctrlName)) {
            seen.add(ctrlName);
            controls.push(ctrlName);
          }
        }

        if (controls.length > 0) {
          const title = channel ? `${group} (${channel})` : group;
          pages.push({
            id: `${group}_${channel ?? pages.length}`,
            title,
            channel,
            controls,
          });
        }
      }

      layouts.push({
        name: layoutName,
        section: section || undefined,
        subComp,
        pages,
      });
    }

    const activeLayout =
      (target
        ? layouts.find((l) => l.subComp?.some((sc) => sc.toLowerCase() === target)) ??
          layouts.find((l) => l.name.toLowerCase().includes(target))
        : undefined) ??
      layouts.find((l) => l.pages.length > 0) ??
      layouts[0];

    const pages = activeLayout?.pages ?? [];
    const orderedControls: string[] = [];
    const globalSeen = new Set<string>();
    for (const p of pages) {
      for (const c of p.controls) {
        if (!globalSeen.has(c)) {
          globalSeen.add(c);
          orderedControls.push(c);
        }
      }
    }

    return {
      format: layouts.length > 0 ? 'lv1' : 'empty',
      layouts,
      pages,
      orderedControls,
    };
  }

  return { format: 'empty', layouts: [], pages: [], orderedControls: [] };
}

export interface Options {
  workers?: number
  executable?: string
  chromium?: string
  offline?: boolean
  strict?: boolean
  changes?: boolean
  /** Group plain table cells in full text views. Structured changes keep the original rows. */
  compactTables?: boolean
  /** Group plain sibling text and runs of row IDs. Leaves structured changes untouched. */
  compactResults?: boolean
  /** Preview up to six eligible native dropdowns by default. False hides closed previews. */
  choices?: boolean | readonly string[]
  /** Return compact structured feedback when available. Default true, independent of changes. */
  feedback?: boolean
  pauseWindowMs?: number
  metrics?: boolean | 'tokens'
  stderr?: 'inherit' | 'ignore'
}

export interface Hit {
  id: number
  name: string
  role: string
}

export interface Row extends Hit {
  parent: number
  action?: boolean
  disabled?: boolean
  focus?: boolean
  masked?: boolean
  readonly?: boolean
  inputType?: 'date' | 'time' | 'month' | 'week' | 'datetime-local'
  expanded?: string
  invalid?: string
  valuenow?: string
  scroll?: number
  /** Ordinary dropdown rows show the selected label. Explicit Control reads expose the DOM value. */
  value?: string
  /** The displayed dropdown label exceeds the observation limit. */
  valueClipped?: true
  /** Chromium reports the native single-select picker is currently open. */
  menuOpen?: true
  choices?: readonly Readonly<SelectOption>[]
  nextChoice?: number
  checked?: boolean | 'mixed'
  pressed?: string
  selected?: string
  text?: string
}

export interface Change {
  step: number
  scope: 'selected' | 'main'
  document?: number
  revision?: number
  from?: number
  nodes?: Row[]
  upsert?: Row[]
  remove?: number[]
  splice?: [number, number, number[]]
  refresh?: string
  brief?: Record<string, unknown>
  outline?: boolean
  viewport?: boolean
}

/** Declared bounds and step of a native date, time, number or range input. */
export interface FieldLimits {
  min?: string
  max?: string
  step?: string
}

export interface Control extends Row {
  limits?: FieldLimits
  /** Visible preceding label in a single-field group. This is not an associated label. */
  nearbyLabel?: string
  /** Displayed dropdown label on an explicit get or find-details read. */
  selectedLabel?: string
  visible: boolean
  enabled: boolean
  focused: boolean
  editable: boolean
  box: { x: number; y: number; width: number; height: number }
}

export interface Matches<T extends Hit = Hit> {
  count: number
  hits: T[]
}

export interface SelectOption {
  label: string
  group?: string
  selected?: true
  disabled?: true
  clipped?: true
}

export interface SelectChoices {
  id: number
  options: SelectOption[]
  next: number | null
}

export interface Viewport {
  width: number
  height: number
  scale: number
  scrollX: number
  scrollY: number
  contentWidth: number
  contentHeight: number
}

export interface CoveringRow {
  id: number
  role: string
  name: string
  clipped?: true
}

export interface Blocker extends CoveringRow {
  target: number
  modal?: true
  controls: CoveringRow[]
}

export interface Feedback {
  /** An unsent action whose original result no longer matches. */
  changed?: { target: number; container: number; role: string; dispatched: false }
  menus?: Array<{
    id: number
    choices: Array<string | Pick<SelectOption, 'label' | 'group' | 'disabled' | 'clipped'>>
    picked?: number
    open?: true
    next?: number
  }>
  blocked?: {
    step: number
    command: string
    target?: number | string
    dispatched: false
    observed?: Pick<Row, 'name' | 'checked' | 'pressed' | 'selected' | 'disabled'>
    blocker?: Blocker
  }
  startupBlank?: true
  unconfirmedRef?: number
  limits?: FieldLimits & { target: number; inputType: NonNullable<Row['inputType']> | 'range' | 'number' }
}

export interface FindOptions {
  role?: string
  enabled?: boolean
  name?: string
  iname?: string
  contains?: string
  label?: string
  alt?: string
  title?: string
  text?: string
  testid?: string
  placeholder?: string
  within?: number
  nth?: number
  details?: boolean
  wait?: number
  gone?: number
}

export interface ExpectedUI {
  role: string
  name: string
  enabled?: boolean
  checked?: boolean
  pressed?: boolean
  selected?: boolean
}

export interface ClickOptions {
  allowRemounts?: boolean
  expect?: readonly ExpectedUI[]
  wait?: number
  fresh?: { role: string; name?: string; within?: number; timeoutMs?: number }
}

type ReadyTarget = { role: string; name: string; timeoutMs?: number }
export type OpenOptions = { waitUntil?: 'load'; ready?: ReadyTarget }
  | { waitUntil: 'dom'; ready: ReadyTarget }

export interface Metrics {
  elapsedUs: number
  commandBytes: number
  observationBytes: number
  lines: number
  rows: number
  removed: number
  queries: number
  snapshots: number
  images: number
  encoding?: 'o200k_base'
  commandTokens?: number
  observationTokens?: number
}

/** `text REF details` pairs the indexed name and rendered text of the same element. */
export interface TextDetails extends Hit {
  text: string
}

/** Context identity is scoped to one worker job and follows tab and frame switches. */
export interface ViewSource {
  context: number
  tab: number
  document: number
  revision: number
  frame?: true
}
/** An explicit observation from an earlier page. No live references. */
export interface Note extends ViewSource {
  key: string
  items: Array<{ role: string; name: string; text: string }>
}
export interface Saved { saved: string; count: number }
/** Insertion order and total storage consumed by the serialized notes in UTF-8. */
export interface NoteIndex { keys: string[]; bytes: number }
export interface Recalled { notes: Note[]; missing?: string[] }
export interface Forgotten { forgotten: number; missing?: string[] }
export type Query = Matches | Control | SelectChoices | Viewport | { text: string } | TextDetails
  | Saved | NoteIndex | Recalled | Forgotten

interface Packet {
  worker: number
  id: number
  reason: string
  at?: { step: number; command: string; target?: number | string }
  mismatch?: { reason: string; id?: number; expected?: Record<string, unknown> }
  metrics?: Metrics
  changes?: Change[]
  view?: ViewSource
  closedTab?: number
}

export interface Reply<T = Query> extends Packet {
  status: 'DONE' | 'PAUSE'
  remaining: number
  dispatched: boolean | null
  inputs: number
  sentInputs: number
  /** Chromium confirmed a return to this worker's internal startup history entry. */
  startupBlank?: true
  receiptCandidate?: { document: number; revision: number; id: number }
  executed: number
  images: string[]
  text: string
  queries: T[]
  query?: T
  blocker?: Blocker
  /** Already-observed facts on this reply, omitted when empty. */
  feedback?: Feedback
  /** Bounds at the rejected native edit. A later read may have different bounds. */
  limits?: FieldLimits & { target: number; inputType: NonNullable<Row['inputType']> | 'range' | 'number' }
  unconfirmedRef?: number
}

export type Failure = Packet & Partial<Omit<Reply, 'status'>> & { status: 'ERROR' }
export class QueError extends Error {
  constructor(message: string, reply?: Reply | Failure, cause?: unknown)
  readonly reply?: Reply | Failure
}

export class Que {
  constructor(options?: Options)
  run(worker: number, batch: string): Promise<Reply>
  replan(worker: number, batch: string): Promise<Reply>
  done(worker: number, batch: string): Promise<Reply & { status: 'DONE' }>
  remember(worker: number, key: string, ref: number, ...more: number[]): Promise<Reply<Saved>>
  notes(worker: number): Promise<Reply<NoteIndex>>
  recall(worker: number, ...keys: string[]): Promise<Reply<Recalled>>
  forget(worker: number, key: string, ...keys: string[]): Promise<Reply<Forgotten>>
  forgetAll(worker: number): Promise<Reply<Forgotten>>
  verifyReceipt(action: Reply, expected: string): Promise<{ verified: boolean; check?: Reply }>
  open(worker: number, url: string): Promise<Reply>
  open(worker: number, url: string, options: OpenOptions & { ready: ReadyTarget }): Promise<Reply<Matches<Control>>>
  open(worker: number, url: string, options: OpenOptions): Promise<Reply>
  click(worker: number, target: string | number, options: {
    fresh: NonNullable<ClickOptions['fresh']>
  }): Promise<Reply<Matches>>
  click(
    worker: number,
    target: string,
    options?: Omit<ClickOptions, 'allowRemounts'>,
  ): Promise<Reply>
  click(worker: number, target: number, options?: ClickOptions): Promise<Reply>
  fill(worker: number, target: number | string, value: string): Promise<Reply>
  options(worker: number, target: number | string, filter?: {
    contains?: string
    from?: number
  }): Promise<Reply<SelectChoices>>
  select(worker: number, target: number | string, label: string): Promise<Reply<SelectChoices>>
  viewport(worker: number): Promise<Reply<Viewport>>
  resize(worker: number, width: number, height: number): Promise<Reply<Viewport>>
  set(worker: number, target: number | string, value: number | string): Promise<Reply>
  key(worker: number, key: string, command?: 'press' | 'keydown' | 'keyup'): Promise<Reply>
  find(worker: number, filters: FindOptions & { details: true }): Promise<Reply<Matches<Control>>>
  find(worker: number, filters: FindOptions): Promise<Reply<Matches>>
  close(): Promise<void>
}

export function withQue<T>(options: Options, use: (browser: Que) => T | Promise<T>): Promise<T>

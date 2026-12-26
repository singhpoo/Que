import type { Reply, Failure, Row } from './que.mjs'

/** A read-only projection of the last observed complete view, bound to one worker. */
export class QueView {
  readonly ready: boolean
  readonly closedLayer: boolean
  readonly rows: readonly Readonly<Row>[]
  apply(reply: Reply | Failure): boolean
  /** Compact JSON for the just-applied reply, or '' when there is nothing to add. */
  feedback(reply: Reply | Failure): string
  recap(limit?: number): string
  alternatives(limit?: number): string
}

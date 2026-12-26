import type { Reply, Failure, Row } from './que.mjs'

/** A read-only projection of the last observed complete view, bound to one worker. */
export class QueView {
  readonly ready: boolean
  readonly closedLayer: boolean
  readonly rows: readonly Readonly<Row>[]
  apply(reply: Reply | Failure): boolean
  recap(limit?: number): string
  alternatives(limit?: number): string
}

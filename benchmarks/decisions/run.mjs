import { play } from './driver.mjs'
import { tasks } from './tasks.mjs'
import { judge } from './grade.mjs'
const [session, engine, task] = process.argv.slice(2)
if (!Object.hasOwn(tasks, task)) throw Error('Choose dispatch, fares, or alerts')
const { goal, url } = tasks[task]
await play({
  session,
  engine,
  task,
  goal,
  url,
  judge: (view, turns) => judge(tasks[task], view, turns),
})

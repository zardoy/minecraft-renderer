import { describeError, isPanic, loadWasm } from './loadWasm'
import { answerPing, type PageToWorld, type WorldToPage } from './messages'
import { WorldHost } from './worldHost'

/** World worker: drives a `WorldHost`. See messages.ts. */

const scope = globalThis as unknown as DedicatedWorkerGlobalScope

/** Between two pieces of work the worker looks at its messages, so this is how long a changed block may have to wait. */
const WORK_BUDGET_MS = 4

const toPage = (message: WorldToPage, transfer: Transferable[] = []) => scope.postMessage(message, transfer)

let host: WorldHost | undefined
let broken = false
const early: PageToWorld[] = []

const stop = (error: unknown) => {
  broken = true
  toPage({ type: 'broken', message: describeError(error) })
}

// `setTimeout(0)` waits at least 4 ms after a few calls in a row, a message to itself does not
const again = new MessageChannel()
let isScheduled = false
let timer: ReturnType<typeof setTimeout> | undefined
const schedule = () => {
  if (isScheduled) return
  isScheduled = true
  again.port2.postMessage(0)
}
again.port1.onmessage = () => {
  isScheduled = false
  if (!host || broken) return
  clearTimeout(timer)
  try {
    const wait = host.run(WORK_BUDGET_MS)
    if (wait === 0) schedule()
    else if (wait !== undefined) timer = setTimeout(schedule, wait)
  } catch (error) {
    stop(error)
  }
}

const handle = (message: PageToWorld) => {
  if (broken) return
  try {
    host!.handle(message)
  } catch (error) {
    if (isPanic(error)) {
      stop(error)
      return
    }
    toPage({ type: 'problem', message: `${message.type}: ${describeError(error)}` })
  }
  schedule()
}

scope.onmessage = ({ data }: MessageEvent<PageToWorld>) => {
  if (answerPing(scope, data)) return
  if (host) handle(data)
  else early.push(data)
}

loadWasm().then(wasm => {
  host = new WorldHost(wasm, toPage)
  host.onWorkerFree = schedule
  for (const message of early.splice(0)) handle(message)
}, stop)

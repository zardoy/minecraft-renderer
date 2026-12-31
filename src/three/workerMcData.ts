/**
 * Side effects every render worker needs before anything else runs: receives the `mcData` message (see `sendMcDataToRenderWorker`) and
 * confirms it, and in single file builds the scripts of the workers it starts itself. Imported first by the worker entry points.
 */
import { augmentWorkerMcData } from '../lib/buildWorkerMcDataIndexes'
import { receiveInlinedWorkers } from '../lib/inlinedWorkers'

globalThis.structuredClone ??= value => JSON.parse(JSON.stringify(value))

const applyWorkerMcData = (raw: Record<string, unknown>) => {
  augmentWorkerMcData(raw)
  const globalVar: any = globalThis
  globalVar.mcData = raw
  globalVar.loadedData = raw
  // eslint-disable-next-line no-restricted-globals
  self.postMessage({ type: 'mcDataApplied' })
}

// eslint-disable-next-line no-restricted-globals
self.addEventListener('message', (event: MessageEvent) => {
  const data = event.data
  if (receiveInlinedWorkers(data)) return
  if (data.type === 'mcData') {
    applyWorkerMcData(data.mcData)
    console.log('data loaded')
    return
  }

  if (Array.isArray(data)) {
    // eslint-disable-next-line unicorn/no-array-for-each
    data.forEach(msg => {
      if (msg.type === 'mcData') {
        applyWorkerMcData(msg.mcData)
      }
    })
  }
})

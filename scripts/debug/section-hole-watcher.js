// Finds chunk sections that stay empty ("holes") while you play, and prints what the renderer did with them.
// Paste into the browser console of the web client (or inject it with CDP `Runtime.evaluate`) once you are in a world. See README.md.
//
// It needs the client globals `bot` and `appViewer`. Every 3 s it looks at the 3x3 chunks around the player and notes each section that has
// terrain with an exposed surface but no mesh. A section missing for 3 checks in a row (about 9 s) is a persistent hole.
//   window.__holeReport()  persistent holes, each with the recent events of that section
//   window.__holes         raw log, one entry per check that found something
//   window.__holeStop()    stop watching and turn the trace off
;(() => {
  if (window.__holeTimer) clearInterval(window.__holeTimer)
  const methods = appViewer.backend.backendMethods
  methods.setSectionTrace(true)
  const Vec3 = bot.entity.position.constructor
  const PERSISTENT_CHECKS = 3
  window.__holes = []
  window.__holeRuns = 0
  const missingSince = new Map() // `x,y,z` -> { checks, firstSeen }
  let busy = false

  const hasExposedTerrain = (column, sectionY) => {
    for (let x = 0; x < 16; x++) {
      for (let z = 0; z < 16; z++) {
        for (let y = sectionY; y < sectionY + 16; y++) {
          // a block with air right above it has a visible face
          if (column.getBlockStateId(new Vec3(x, y, z)) && !(y < 255 && column.getBlockStateId(new Vec3(x, y + 1, z)))) return true
        }
      }
    }
    return false
  }

  const check = async () => {
    if (busy) return
    busy = true
    try {
      const state = await methods.getSectionsDebugState()
      const meshed = new Set(state.meshed)
      const finished = new Set(state.finished)
      const waiting = new Set(state.waiting.map(([key]) => key))
      const position = bot.entity.position
      const chunkX = Math.floor(position.x / 16)
      const chunkZ = Math.floor(position.z / 16)
      const seenNow = new Set()
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const cx = chunkX + dx
          const cz = chunkZ + dz
          const column = bot.world.getColumn(cx, cz)
          if (!column || !appViewer.worldView.loadedChunks[`${cx * 16},${cz * 16}`]) continue
          for (let y = 0; y < 256; y += 16) {
            const key = `${cx * 16},${y},${cz * 16}`
            if (meshed.has(key) || !hasExposedTerrain(column, y)) continue
            seenNow.add(key)
            const entry = missingSince.get(key) ?? { checks: 0, firstSeen: Date.now() }
            entry.checks++
            missingSince.set(key, entry)
            if (entry.checks === PERSISTENT_CHECKS) {
              window.__holes.push({
                time: new Date().toISOString().slice(11, 19),
                section: key,
                finished: finished.has(key),
                waiting: waiting.has(key),
                playerChunk: [chunkX, chunkZ],
                trace: state.trace[key] ?? 'no events (is the trace on? was the section ever requested?)'
              })
            }
          }
        }
      }
      for (const key of missingSince.keys()) if (!seenNow.has(key)) missingSince.delete(key)
      window.__holeRuns++
    } finally {
      busy = false
    }
  }

  window.__holeTimer = setInterval(check, 3000)
  window.__holeReport = () => ({ checks: window.__holeRuns, persistentHoles: window.__holes.length, holes: window.__holes })
  window.__holeStop = () => {
    clearInterval(window.__holeTimer)
    methods.setSectionTrace(false)
  }
  return 'watching (window.__holeReport() for the result)'
})()

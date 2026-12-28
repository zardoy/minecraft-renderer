# Debugging what the world looks like

`appViewer.backend.backendMethods.getSectionsDebugState()` works on every backend, also on those in a worker. It returns:

| field        | meaning                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| `finished`   | sections whose newest result is on the screen, those without anything to draw included                       |
| `meshed`     | those of them that have a mesh                                                                               |
| `stats`      | the world worker: loaded chunks, how they got their light, jobs, sections that wait for a job, jobs running  |
| `jobTime`    | how long a mesh job takes                                                                                    |
| `queued`     | results that arrived and are not shown yet                                                                   |
| `failure`    | set when the workers broke too often and were given up                                                       |
| `light`      | does the world have sky light, is the light of the server used, are there light tables to calculate it       |
| `signatures` | with `debugMeshSignatures: true` in the renderer config: a checksum of the mesh per section, "shape:shading" |

## Holes

Paste [section-hole-watcher.js](./section-hole-watcher.js) into the page console in a world. It checks the 3x3 chunks around you every 3 s and
records a section with terrain but no mesh once it has been missing for 3 checks. `window.__holeReport()` prints them. Short gaps while chunks
load are normal and are not reported.

What it says about the cause:

- not `finished`, and `waitingSections` stays above 0: the mesh workers are busy or stuck (`runningJobs` 0 with sections waiting means stuck).
- not `finished`, nothing waiting: the world worker does not have the chunk, or it lacks light (compare `stats.columns` with the loaded chunks).
- `finished`: the mesher found nothing to draw, or the renderer lost the mesh. `remeshAllSectionsForDebug()` tells which: if the hole is still
  there afterwards, the world worker has other blocks than the client.

At render distance 1 chunks two steps away are not loaded, so a tree canopy can float where its trunk is in a missing chunk. That is no bug.

On an Android phone over adb, forward the Chrome DevTools socket (`adb forward tcp:9333 localabstract:chrome_devtools_remote`) and send the
script with `Runtime.evaluate`; a dev server on the Mac can be reached with `adb reverse`. Restarting a dev server reloads the tab, which drops
the watcher, so install it after the reload.

## Meshes that show something old

Turn on `debugMeshSignatures`, save `signatures`, call `remeshAllSectionsForDebug()`, wait until `stats.waiting`, `stats.running` and `queued` are
0 and compare. A section whose checksum changed was showing a mesh that no longer matched the world.

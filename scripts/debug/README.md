# Debugging chunks that stay empty

Part of a loaded chunk can fail to show (a "hole") even though the client has its data. The renderer can say, per section, what it did, so a hole
can be traced to a cause instead of guessed.

## 1. Turn the trace on

The trace is off by default and costs one property read per event while off.

- Main-thread renderer: add `?sectiontrace=1` to the page URL.
- Any renderer (needed for the off-thread one): `appViewer.backend.backendMethods.setSectionTrace(true)`.

`appViewer.backend.backendMethods.getSectionsDebugState()` then returns `{ meshed, finished, waiting, trace }`. `meshed` are the sections with a
mesh in the scene, `finished` the ones the renderer counts as done, `waiting` the ones with a request in flight, and `trace` the last 24 events of
each section.

## 2. Find holes while playing

Paste [section-hole-watcher.js](./section-hole-watcher.js) into the page console in a world. It checks the 3x3 chunks around you every 3 s and
records a section with terrain but no mesh once it has been missing for 3 checks. `window.__holeReport()` prints the persistent holes with their
trace. Short gaps while chunks load are normal and are not reported.

On an Android phone over adb, forward the Chrome DevTools socket (`adb forward tcp:9333 localabstract:chrome_devtools_remote`) and send the
script with `Runtime.evaluate`; a dev server on the Mac can be reached with `adb reverse`. Restarting a dev server reloads the tab, which drops
the watcher, so install it after the reload.

## 3. Read the trace

Events of a section, oldest first (each has a time `t` in ms of the renderer's clock):

| event                 | meaning                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `dirty`               | a remesh request was sent to a mesher worker (`waiting` = requests in flight)                                      |
| `dirty-skipped`       | a request was dropped: the section was outside the view distance of the camera's chunk (`distance`, `viewerChunk`) |
| `dirty-replayed`      | a dropped request was sent again after the camera's chunk changed                                                  |
| `geometry`            | a mesh came back (`dropped: true` = the light coordinator threw it away, `indices` = its size)                     |
| `rejected`            | why a mesh was dropped: what the section requires (`required`) against what the mesh carries (`mesh`)              |
| `covering`            | the renderer decided whether to ask for a replacement mesh (`dispatch`)                                            |
| `covering-skipped`    | not asked again: the replacement for this same light requirement already came back short and a mesh is shown       |
| `finished`            | the mesher answered a request (`waitingAfter`, `marked` = the section now counts as finished)                      |
| `finished-no-request` | an answer arrived with nothing in flight (the mesher meshed the section on its own)                                |

## Causes found so far

- A mesh dropped as stale whose replacement was dropped as well, so the section counted as finished with no mesh.
- A mesh the mesher made on its own, dropped for an older world generation, with the replacement never requested.
- Requests dropped by the view distance guard while the camera's chunk was one step off, never sent again.
- Not a bug: at render distance 1 chunks two steps away are not loaded (a tree canopy can float where its trunk is in an unloaded chunk).

## 4. Count wasted remeshes and stale meshes

- `debugSectionTrace: true` in the renderer config turns the trace on from the first mesh (the off-thread renderer can't read the page URL).
- `getSectionsDebugState().remesh` counts every mesh after a section's first one as `identical`, `shading` (only light/AO changed) or
  `geometry`, by what asked for it (`byReason`), and `unchangedReplies` (the mesher answered `unchanged` instead of resending the same mesh).
  `renderSide` has the geometry megabytes received and skipped and the time spent installing meshes; `mesherWork` the mesher time.
- Stale check: save `installedSignatures` (a checksum of the mesh each section shows), call `remeshAllSectionsForDebug()`, wait until meshing
  settles and compare again. A section whose checksum changed was showing a mesh that no longer matches its data.

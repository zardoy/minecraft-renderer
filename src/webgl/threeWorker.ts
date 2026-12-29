import '../three/workerMcData'
import { createGraphicsBackendBase } from './graphicsBackendBase'

// Initialize the graphics backend worker proxy
const graphicsBackend = createGraphicsBackendBase()
graphicsBackend.workerProxy()

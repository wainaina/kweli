// Tests use the Clik sandbox simulator (sim/clik-sim.js), which follows Clik's partner API shapes.
import { startClikSim, signWebhook } from '../sim/clik-sim.js';

export { signWebhook };
export const startMockClik = (opts = {}) => startClikSim(opts);

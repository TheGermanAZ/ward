import { workflow } from "eve/tools/workflow";

/**
 * Code Mode: the model writes one JavaScript program that fans out over every service's metrics,
 * logs and deploys in parallel, correlates them inside the VM, and returns only the compact
 * summary. `hooks/warroom.ts` records how many bytes stayed in the VM versus reached the model.
 */
export default workflow({
  mode: "execute",
  tools: true,
  maxSubagents: 8,
});

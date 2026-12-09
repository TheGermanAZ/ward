/**
 * just-bash: a pure-JavaScript shell and virtual filesystem, so it runs the same under `eve dev`,
 * `eve start` and Vercel Functions with no container to provision. Python (stdlib CPython in WASM)
 * and `js-exec` (QuickJS) let the agent crunch exported telemetry, such as computing percentiles over
 * a series it wrote to /workspace.
 */
import { defineSandbox } from "eve/sandbox";
import { JustBashSandbox } from "eve/sandbox/just-bash";

export const environment = JustBashSandbox.environment({ python: true, javascript: true });

export default defineSandbox(() => environment.open());

/**
 * Share the war room's just-bash sandbox instead of eve's default container sandbox, so this
 * specialist runs anywhere the root agent does and can read files the parent exported to /workspace.
 */
import { defineParentSandbox } from "eve/sandbox";

export default defineParentSandbox();

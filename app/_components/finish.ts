/**
 * The two cockpit finishes. `obsidian` keeps `.dark` on `<html>` (so shadcn / json-render
 * `dark:` utilities apply); `aluminum` drops it and sets `data-finish="aluminum"`, which swaps
 * every palette variable in `globals.css`.
 */
export type Finish = "obsidian" | "aluminum";

export const FINISH_STORAGE_KEY = "ward-finish";

export function isFinish(value: unknown): value is Finish {
  return value === "obsidian" || value === "aluminum";
}

/** Point `<html>` at a finish. */
export function applyFinish(finish: Finish): void {
  const root = document.documentElement;
  root.dataset.finish = finish;
  root.classList.toggle("dark", finish === "obsidian");
}

/** Runs inline in `<head>` before paint; storage can throw in private windows, so it is guarded. */
export const FINISH_BOOT_SCRIPT = `(function(){try{var f=localStorage.getItem(${JSON.stringify(FINISH_STORAGE_KEY)});if(f==="aluminum"||f==="obsidian"){var r=document.documentElement;r.dataset.finish=f;r.classList.toggle("dark",f==="obsidian");}}catch(e){}})();`;

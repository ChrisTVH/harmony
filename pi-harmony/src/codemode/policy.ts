export const CODE_TOOL = "harmony_execute";
export const SCRIPT_READ = "harmony_script_read";
export const SCRIPT_LIST = "harmony_script_list";
const tools = new Set([
  SCRIPT_READ,
  SCRIPT_LIST,
  "harmony_find",
  "harmony_grep",
  "harmony_status",
  "harmony_check_patch_syntax",
]);
export function scriptTool(name: string): boolean {
  return tools.has(name);
}

export function requiresScriptParent(name: string): boolean {
  return name === SCRIPT_READ || name === SCRIPT_LIST;
}

export function codeModeEnabled(): boolean {
  return (
    process.platform === "linux" &&
    process.env.HARMONY_CODEMODE === "1" &&
    process.env.HARMONY_PERMISSION_RULES !== undefined &&
    Boolean(process.env.HARMONY_READ_ROOT)
  );
}

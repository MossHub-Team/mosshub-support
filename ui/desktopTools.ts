export const desktopCapability = "desktop-commander/1";
export const desktopAgreement = "support-desktop/1";

export type DesktopTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
};
export type DesktopAction = {
  op: "desktop";
  value:
    | { kind: "list" }
    | { kind: "call"; name: string; arguments: Record<string, unknown> };
};
export type DesktopResult = {
  ok: true;
  desktop: { tools: DesktopTool[] } | { result: Record<string, unknown> };
  data?: never;
  detail?: never;
  document?: never;
  undoable?: never;
};

export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function validDesktopAction(
  value: unknown,
): value is DesktopAction["value"] {
  if (!object(value)) return false;
  if (value.kind === "list") return Object.keys(value).length === 1;
  return (
    value.kind === "call" &&
    Object.keys(value).length === 3 &&
    typeof value.name === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(value.name) &&
    object(value.arguments)
  );
}
export function validDesktopResult(
  value: unknown,
): value is DesktopResult["desktop"] {
  if (!object(value) || Object.keys(value).length !== 1) return false;
  if (object(value.result)) return Array.isArray(value.result.content);
  return (
    Array.isArray(value.tools) &&
    value.tools.length <= 256 &&
    value.tools.every(
      (tool) =>
        object(tool) &&
        typeof tool.name === "string" &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(tool.name) &&
        object(tool.inputSchema) &&
        (tool.description === undefined ||
          typeof tool.description === "string"),
    )
  );
}

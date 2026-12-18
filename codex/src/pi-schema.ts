// The only Pi runtime surface used by the named memory-tool entry point.
// StringEnum has the same JSON schema shape as Pi's helper; no model SDK loads.
import { type TUnsafe, Type } from "typebox";

export { Type };
export function StringEnum<T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>({ type: "string", enum: values, ...options });
}

// Build-time aliases only. Tree shaking must remove these and all their callers.
function unavailable(): never {
	throw new Error("Pi lifecycle/model API is unavailable in Codex memory");
}
export const complete = unavailable;
export const convertToLlm = unavailable;
export const serializeConversation = unavailable;

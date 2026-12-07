import { sha256Hex, type Caller, type ItxHostRootContext } from "core-itx";
import { codedError } from "iterate/lib";

// The platform's own hop: the caller without its loaded `app`, from the context it originated at.
export function hopCaller(context: Pick<ItxHostRootContext, "caller" | "path">): Caller {
  const { app: _loadedCode, ...caller } = context.caller();
  return { ...caller, path: caller.path || context.path };
}

export async function assertDeliveryCaller(
  delivery: string | undefined,
  what: string,
  eventJson: string,
) {
  if (!delivery || delivery !== (await sha256Hex(eventJson)))
    throw codedError("FORBIDDEN", `${what} is the delivery loop's own call`);
}

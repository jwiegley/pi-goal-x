import type { LiveTailRetention } from "./goal-live-retention.ts";

const SHARED = Symbol.for("pi-goal-x.liveRetention");
/** Bump when the retained state changes shape, so a reload never reads an older one. */
const SHARED_VERSION = 1;

const holder = globalThis as unknown as Record<symbol, { version: number; retention: LiveTailRetention } | undefined>;

/** Session startup may need to clear state retained across a reload, but never creates it. */
export function existingLiveRetention(): LiveTailRetention | undefined {
	const shared = holder[SHARED];
	return shared?.version === SHARED_VERSION ? shared.retention : undefined;
}

export function installLiveRetention(retention: LiveTailRetention): LiveTailRetention {
	holder[SHARED] = { version: SHARED_VERSION, retention };
	return retention;
}

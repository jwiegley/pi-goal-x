import { spawn } from "node:child_process";

const VERIFY_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_TAIL_CHARS = 2000;

interface VerifyResult {
	ok: boolean;
	exitCode: number | null;
	timedOut: boolean;
	/** The end of the combined output, capped. */
	output: string;
}

/** Run the command in the project folder. Only the tail of the output is kept. */
export function runVerifyCommand(cwd: string, command: string, timeoutMs = VERIFY_TIMEOUT_MS, signal?: AbortSignal): Promise<VerifyResult> {
	if (signal?.aborted) return Promise.resolve({ok: false, exitCode: null, timedOut: false, output: ""});
	return new Promise(resolve => {
		let tail = "";
		let timedOut = false;
		const grouped = process.platform !== "win32";
		const child = spawn(command, { cwd, shell: true, detached: grouped, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		const keep = (chunk: Buffer) => { tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL_CHARS * 2); };
		child.stdout.on("data", keep);
		child.stderr.on("data", keep);
		let stopping = false, settled = false;
		let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
		const finish = (exitCode: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(cleanupTimer);
			signal?.removeEventListener("abort", stop);
			resolve({ ok: exitCode === 0 && !stopping, exitCode, timedOut, output: tail.trim().slice(-OUTPUT_TAIL_CHARS) });
		};
		const stop = () => {
			if (stopping || settled) return;
			stopping = true;
			clearTimeout(timer);
			// A descendant may still own a write end after tree cleanup. Do not wait
			// indefinitely for its EOF; discard only this verifier's read ends.
			cleanupTimer = setTimeout(() => {
				child.stdout.destroy();
				child.stderr.destroy();
				child.unref();
				finish(null);
			}, 250);
			if (!child.pid) return;
			const killRoot = () => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			};
			if (grouped) {
				try { process.kill(-child.pid, "SIGKILL"); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") killRoot(); }
			} else if (child.exitCode === null && child.signalCode === null) {
				const root = process.env.SystemRoot ?? "C:\\Windows";
				const killer = spawn(root + "\\System32\\taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {stdio: "ignore", windowsHide: true});
				killer.once("error", killRoot);
				killer.once("exit", code => { if (code !== 0) killRoot(); });
				killer.unref();
			}
		};
		const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
		child.once("error", error => { tail += String(error); finish(null); });
		child.once("close", code => finish(code));
		signal?.addEventListener("abort", stop, { once: true });
		if (signal?.aborted) stop();
	});
}

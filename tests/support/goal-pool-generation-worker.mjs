import {writeActiveGoalFile} from "../../extensions/storage/goal-files.ts";
import {withPoolMutation} from "../../extensions/storage/goal-pool-generation.ts";
const ctx = {cwd: process.argv[2]};
withPoolMutation(ctx, () => {
	const fs = process.getBuiltinModule("node:fs");
	fs.writeSync(1, "ready\n");
	const bytes = Buffer.alloc(1);
	// Hold the mutation across a parent-controlled barrier without a timer.
	fs.readSync(0, bytes, 0, 1, null);
	if (process.argv[3]) writeActiveGoalFile(ctx, JSON.parse(Buffer.from(process.argv[3], "base64").toString("utf8")));
});

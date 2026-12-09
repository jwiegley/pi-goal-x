import {acquireGoalLock, withGoalLock} from "../../extensions/storage/goal-lock.ts";
import {writeActiveGoalFile} from "../../extensions/storage/goal-files.ts";
const ctx = {cwd: process.argv[2]};
const goal = JSON.parse(Buffer.from(process.argv[3], "base64").toString("utf8"));
const lock = acquireGoalLock(ctx, goal.id);
withGoalLock(lock, () => {
  writeActiveGoalFile(ctx, {...goal, objective: "written before crash"});
  process.kill(process.pid, "SIGKILL");
});

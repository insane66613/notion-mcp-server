import { spawn } from "node:child_process";
const descendant = spawn(process.execPath, ["-e", "setInterval(()=>{},10000)"], { stdio: "ignore", windowsHide: true });
if (!descendant.pid) throw Error("descendant spawn failure");
// Echo one well-formed length-prefixed native frame, while a child process
// remains active in the inherited job. The parent intentionally stays alive.
process.stdin.on("data", bytes => process.stdout.write(bytes));
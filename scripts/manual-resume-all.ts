// Manual recovery — replicates POST /api/admin/updates/services/resume
// {service:"all"} using the REAL library functions. Used when the API is
// unreachable (it is served by the dev server on :3002, which is itself
// held down by the pause being recovered from).
// Usage: bun run scripts/manual-resume-all.ts [adminEmail]
import { resumePausableServices } from "../src/lib/update-center/service-holds";

const email = process.argv[2] ?? "manual-recovery";
const resumed = await resumePausableServices(["chat", "scheduler", "dev"], email);
console.log("resumed:", resumed.join(", ") || "(none were held)");

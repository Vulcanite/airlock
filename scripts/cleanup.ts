// Deletes every Airlock sandbox of this installation, whatever its age.
// Run: npm run cleanup   (tsx --env-file=.env.local scripts/cleanup.ts)
import { SandboxPool } from "../lib/sandbox";

const count = await new SandboxPool().cleanupAll();
console.log(`Deleted ${count} Airlock sandbox${count === 1 ? "" : "es"}. None left.`);

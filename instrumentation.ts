/** Runs once when the server starts: delete sandboxes a crashed run left behind. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { app } = await import("./lib/app");
    app().airlock.boot().catch((e) => console.error("startup cleanup failed:", e.message));
  }
}

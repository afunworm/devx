// The email connector as a program of its own. The server starts it (builtin.ts) and hands it its token.
import { emailConnector } from "./connector.js";

process.once("message", (m: { token: string; serverUrl: string }) => {
  const connector = emailConnector({ ...m, log: (t) => console.log(t) });
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    void connector.stop().finally(() => process.exit());
  };
  // The server lets go of it, or is gone itself.
  process.once("disconnect", end);
  process.once("SIGTERM", end);
  connector.start().catch((err: Error) => {
    console.log(err.message);
    process.exit(1);
  });
});

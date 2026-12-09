// Loads env files for the TUI: ./.env (launch dir) first, then
// ~/.Employee/.env as fallback. dotenv never overrides a var that is
// already set, so precedence is: real env > ./.env > ~/.Employee/.env.
import dotenv from "dotenv";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

dotenv.config();
const homeEnv = path.join(os.homedir(), ".Employee", ".env");
if (fs.existsSync(homeEnv)) {
  dotenv.config({ path: homeEnv });
}

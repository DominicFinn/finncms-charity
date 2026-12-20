/** Writes alerts to the log instead of sending them. For local development only. */
import { logger } from "firebase-functions/v2";
import type { AlertProvider } from "./provider.js";

export const logProvider: AlertProvider = {
  id: "log",
  simulated: true,
  missingConfig: () => [],
  async sendSms(m) {
    logger.info(`[text to ${m.to}] ${m.body}`);
    return { ref: "log" };
  },
  async placeCall(c) {
    logger.info(`[call to ${c.to}] ${c.script}`);
    return { ref: "log" };
  },
  parseCallback: () => null,
};

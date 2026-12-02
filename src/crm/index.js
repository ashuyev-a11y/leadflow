import { amoCrm } from "./amocrm.js";
import { bitrix24 } from "./bitrix24.js";
import { webhookCrm } from "./webhook.js";

export function makeCrm(cfg, deps) {
  if (!cfg) return null;
  switch (cfg.type) {
    case "amocrm":
      return amoCrm(cfg, deps);
    case "bitrix24":
      return bitrix24(cfg, deps);
    case "webhook":
      return webhookCrm(cfg, deps);
    default:
      throw new Error(`Неизвестный тип CRM: ${cfg.type}`);
  }
}

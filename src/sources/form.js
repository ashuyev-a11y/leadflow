import crypto from "node:crypto";
import { buildLead } from "../normalize.js";

// Website forms post here: POST /hooks/form/<token>, JSON or urlencoded.
// UTM tags are picked up as campaign/ad so the alert shows where the lead came from.

const str = (v) => (v === undefined || v === null || v === "" ? null : typeof v === "object" ? JSON.stringify(v).slice(0, 500) : String(v).slice(0, 500));

export function leadFromForm(fields, sourceName = "form") {
  const answers = {};
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    if (/^(utm_|token$|_|ad_id$|campaign_id$)/i.test(k)) continue;
    answers[k] = Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v);
  }
  const externalId =
    str(fields?.id) ??
    crypto
      .createHash("sha1")
      .update(JSON.stringify(answers) + Math.floor(Date.now() / 60000)) // same submit within a minute = duplicate
      .digest("hex")
      .slice(0, 20);
  return buildLead({
    source: sourceName,
    externalId,
    answers,
    campaign: str(fields?.utm_campaign),
    adset: str(fields?.utm_content),
    ad: str(fields?.utm_term),
    form: str(fields?.form) ?? str(fields?.page),
    // ad_id / campaign_id let the dashboard tie site leads to ads (Meta URL params {{ad.id}} / {{campaign.id}})
    extra: { utm_source: str(fields?.utm_source), utm_medium: str(fields?.utm_medium), adId: str(fields?.ad_id), campaignId: str(fields?.campaign_id) },
  });
}

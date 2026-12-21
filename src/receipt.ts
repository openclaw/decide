import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { DispatchRecord } from "./dispatch-record.js";
import { decisionReceipt } from "./protocol.js";

type Notice = Parameters<OpenClawPluginApi["runtime"]["system"]["postSessionNotice"]>[0];

/** Best effort only. The event owns delivery; this transcript mirror never wakes a session. */
export async function postReceipt(
  api: OpenClawPluginApi,
  generation: Notice["generation"],
  record: DispatchRecord,
) {
  try {
    const result = await api.runtime.system.postSessionNotice({
      generation,
      idempotencyKey: `${record.idempotencyKey}:receipt`,
      notice: {
        type: decisionReceipt.id,
        viewVersion: decisionReceipt.version,
        text: `You answered ${record.members.map(({ id }) => id).join(", ")} in Decide.`,
        data: { members: record.members },
      },
    });
    if (result.status === "posted") return;
    api.logger.warn(`Decide receipt ${record.batchId} dropped: ${result.status === "failed" ? result.error : result.reason}`);
  } catch (error) {
    api.logger.warn(`Decide receipt ${record.batchId} dropped: ${String(error)}`);
  }
}

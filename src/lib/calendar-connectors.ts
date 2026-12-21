import { listAuthorizedCalendarSourceOwners, ingestCalendarEvent, type SyntheticCalendarEvent } from "./proactive-reminders";
import { logger } from "./logger";

/** Read-only adapter boundary; external OAuth implementations are not included. */
export interface CalendarReadConnector {
  sourceId: string;
  listChangedEvents(userId: string): Promise<SyntheticCalendarEvent[]>;
}

const connectors = new Map<string, CalendarReadConnector>();

/** Register one process-local connector at worker startup; returns an unregister function. */
export function registerCalendarReadConnector(connector: CalendarReadConnector): () => void {
  if (!connector.sourceId.trim()) throw new Error("Calendar connector source id is required");
  connectors.set(connector.sourceId, connector);
  return () => {
    if (connectors.get(connector.sourceId) === connector) connectors.delete(connector.sourceId);
  };
}

/** Poll only owners who enabled this connector and the autonomy feature. */
export async function pollCalendarReadConnectors(): Promise<{ received: number; accepted: number; failed: number }> {
  let received = 0;
  let accepted = 0;
  let failed = 0;
  for (const connector of connectors.values()) {
    const owners = listAuthorizedCalendarSourceOwners(connector.sourceId);
    for (const userId of owners) {
      let events: SyntheticCalendarEvent[];
      try {
        events = await connector.listChangedEvents(userId);
      } catch {
        // Provider errors can contain tokens or private event data. Keep the
        // diagnostic generic and continue with other authorized owners.
        failed++;
        logger.warn({ sourceId: connector.sourceId, userId }, "Calendar connector poll failed");
        continue;
      }
      received += events.length;
      for (const event of events) {
        if (event.userId !== userId || event.sourceId !== connector.sourceId) continue;
        if (ingestCalendarEvent(event)) accepted++;
      }
    }
  }
  return { received, accepted, failed };
}

export function resetCalendarReadConnectorsForTest(): void {
  connectors.clear();
}

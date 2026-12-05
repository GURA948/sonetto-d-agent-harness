import { evaluateArrivals, type RuleBundle, type LocalArrival, type ArrivalEvent } from './reminder-rules.js';
import type { DeliveryMessage, NotificationMode } from './delivery.js';

export interface SimulatedDeviceState {
  bundle: RuleBundle | null; pending: ArrivalEvent[];
  notifications: { stableKey: string; text: string; mode: NotificationMode }[];
}

/** The entire device-local disk image can be serialized and restored without contacting a server. */
export class SimulatedDevice {
  readonly state: SimulatedDeviceState;
  constructor(state?: SimulatedDeviceState) { this.state = state ? structuredClone(state) : { bundle: null, pending: [], notifications: [] }; }
  cache(bundle: RuleBundle): void { this.state.bundle = structuredClone(bundle); }
  arrive(building: string, at = Date.now()): LocalArrival[] {
    if (!this.state.bundle) return [];
    const arrivals = evaluateArrivals(this.state.bundle, building, at).filter((row) => !this.state.notifications.some((item) => item.stableKey === row.event.id));
    for (const row of arrivals) {
      this.state.notifications.push({ stableKey: row.event.id, text: row.text, mode: row.mode });
      this.state.pending.push(row.event);
    }
    return arrivals;
  }
  async upload(send: (event: ArrivalEvent) => Promise<unknown>): Promise<void> {
    for (const event of [...this.state.pending]) {
      await send(structuredClone(event)); // Lost reply leaves the identical event queued for a later explicit sync.
      this.state.pending = this.state.pending.filter((row) => row.id !== event.id);
    }
  }
  receive(inbox: { id: string; message: DeliveryMessage; mode: NotificationMode }[]): string[] {
    for (const row of inbox) if (!this.state.notifications.some((item) => item.stableKey === row.message.stableKey)) {
      this.state.notifications.push({ stableKey: row.message.stableKey, text: row.message.text, mode: row.mode });
    }
    return inbox.map((row) => row.id);
  }
  snapshot(): SimulatedDeviceState { return structuredClone(this.state); }
}

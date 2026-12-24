/**
 * Decides whether the sweeper has any reason to read the database. It does while an order is
 * waiting for a rider and a rider is online; without either, no dispatch step could achieve anything.
 *
 * It starts awake, so whatever a crash or restart left behind is found on the first sweep. After
 * that, an order that starts waiting is reported by the process that handled the request.
 */
export class Watch {
  private orders = true;
  private reports = 0;
  ridersOnline = true;

  /** A worker without an API in the same process hears no reports, so it must never sleep. */
  constructor(private readonly maySleep: boolean) {}

  get awake(): boolean {
    return !this.maySleep || (this.orders && this.ridersOnline);
  }

  orderWaiting(): void {
    this.orders = true;
    this.reports++;
  }

  /** "No orders waiting" counts only if none was reported while the database was being asked. */
  async checkOrders(anyWaiting: () => Promise<boolean>): Promise<void> {
    const before = this.reports;
    if (!(await anyWaiting()) && this.reports === before) this.orders = false;
  }
}

export type SeedDemoBootstrapMode = 'member' | 'operator' | 'admin' | 'union';

// Concurrent callers wait for the same database writes. Only successful steps stay cached.
export class DemoSeedStep {
  private pending?: Promise<void>;
  private completed = false;

  constructor(private readonly prepare: () => Promise<void>) {}

  get ready(): boolean { return this.completed; }

  run(): Promise<void> {
    return this.pending ??= this.prepare().then(() => {
      this.completed = true;
    }).catch(error => {
      this.pending = undefined;
      throw error;
    });
  }
}

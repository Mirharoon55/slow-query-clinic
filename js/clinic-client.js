// Talks to the worker. A call that runs too long is stopped by ending the worker and starting a fresh one.

const LIMIT_MS = 20000;
const START_LIMIT_MS = 60000;
const STARTS = new Set(["openShop", "openOwnTables", "restore"]);

export class ClinicClient {
  #worker = null;
  #waiting = new Map();
  #next = 1;

  constructor(startWorker = () => new Worker(new URL("./clinic-worker.js", import.meta.url))) {
    this.startWorker = startWorker;
  }

  /** @returns a promise of the engine's answer. `timedOut: true` means the database is gone and must be opened again. */
  call(method, ...args) {
    this.#worker ??= this.#start();
    const id = this.#next;
    this.#next += 1;
    const limit = STARTS.has(method) ? START_LIMIT_MS : LIMIT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.stop();
        resolve({ ok: false, timedOut: true, reason: `Stopped: it took more than ${limit / 1000} seconds.` });
      }, limit);
      this.#waiting.set(id, { resolve, reject, timer });
      this.#worker.postMessage({ id, method, args });
    });
  }

  stop() {
    this.#worker?.terminate();
    this.#worker = null;
    for (const { timer } of this.#waiting.values()) {
      clearTimeout(timer);
    }
    this.#waiting.clear();
  }

  #start() {
    const worker = this.startWorker();
    worker.onmessage = ({ data }) => {
      const call = this.#waiting.get(data.id);
      if (!call) {
        return;
      }
      this.#waiting.delete(data.id);
      clearTimeout(call.timer);
      if (data.error) {
        call.reject(new Error(data.error));
      } else {
        call.resolve(data.result);
      }
    };
    worker.onerror = (event) => {
      const calls = [...this.#waiting.values()];
      this.stop();
      calls.forEach(({ reject }) => reject(new Error(event.message || "The database worker could not start.")));
    };
    return worker;
  }
}

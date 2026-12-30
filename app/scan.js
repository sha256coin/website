// scantxoutset for the RPC proxy. The node runs one scan at a time and refuses
// a second one with an error; wallets up to web 3.2.0 / Android 1.7.2 read that
// error as "no coins" and show a balance of 0. So scans wait their turn here,
// and a scan that did not give a complete answer is never sent as HTTP 200
// (those wallets keep the last balance on any other status).

// { desc: "addr(<address>)" } and nothing else: no ranges, no xpubs, no scripts.
// The node checks the address itself.
const ADDRESS_ENTRY = /^addr\([A-Za-z0-9]{25,90}\)$/;

/** Returns null when [params] is a scan the proxy accepts, else the reason. */
function checkScanParams(params, maxAddresses) {
  if (!Array.isArray(params) || params.length !== 2 || params[0] !== "start") {
    return 'Only scantxoutset "start" with a list of addresses is allowed';
  }
  const list = params[1];
  if (!Array.isArray(list) || list.length === 0) return "No addresses to scan";
  if (list.length > maxAddresses) return `Too many addresses (maximum ${maxAddresses} per scan)`;
  const plain = list.every(
    (e) =>
      e !== null &&
      typeof e === "object" &&
      Object.keys(e).length === 1 &&
      typeof e.desc === "string" &&
      ADDRESS_ENTRY.test(e.desc),
  );
  return plain ? null : "Only plain addr(<address>) entries are allowed";
}

/** Runs one job at a time, first come first served. */
class ScanQueue {
  constructor({ maxWaiting, maxPerClient, waitMs }) {
    Object.assign(this, { maxWaiting, maxPerClient, waitMs });
    this.waiting = [];
    this.running = false;
    this.perClient = new Map(); // client -> scans waiting or running
  }

  /**
   * Resolves to the job's result, or to { refused: "full" | "client" | "timeout" | "gone" }
   * when the job was never started. [onCancel] receives a function that takes a
   * waiting job out of the queue (the visitor went away).
   */
  run(client, job, onCancel = () => {}) {
    const mine = this.perClient.get(client) || 0;
    if (mine >= this.maxPerClient) return Promise.resolve({ refused: "client" });
    if (this.running && this.waiting.length >= this.maxWaiting) return Promise.resolve({ refused: "full" });
    this.perClient.set(client, mine + 1);

    return new Promise((resolve, reject) => {
      const entry = { client, job, resolve, reject };
      const drop = (refused) => {
        const i = this.waiting.indexOf(entry);
        if (i < 0) return; // already started
        this.waiting.splice(i, 1);
        clearTimeout(entry.timer);
        this._release(client);
        resolve({ refused });
      };
      entry.timer = setTimeout(() => drop("timeout"), this.waitMs);
      onCancel(() => drop("gone"));
      this.waiting.push(entry);
      this._next();
    });
  }

  _release(client) {
    const left = this.perClient.get(client) - 1;
    if (left > 0) this.perClient.set(client, left);
    else this.perClient.delete(client);
  }

  async _next() {
    if (this.running || this.waiting.length === 0) return;
    const entry = this.waiting.shift();
    clearTimeout(entry.timer);
    this.running = true;
    try {
      entry.resolve(await entry.job());
    } catch (err) {
      entry.reject(err);
    } finally {
      this.running = false;
      this._release(entry.client);
      this._next();
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One scan through [callNode], as { status, body }: 200 only for a complete
 * result. "Already in progress" (a scan started outside this proxy, or one that
 * outlived its timeout) is tried again for up to [busyMs].
 */
async function scan(callNode, params, { busyMs, retryMs = 250 }) {
  const giveUp = Date.now() + busyMs;
  for (;;) {
    const reply = await callNode("scantxoutset", params);
    if (reply.status !== 200) return reply;
    const { result, error } = reply.body || {};
    if (error) {
      if (/already in progress/i.test(error.message || "")) {
        if (Date.now() + retryMs < giveUp) {
          await sleep(retryMs);
          continue;
        }
        return { status: 503, body: reply.body };
      }
      // -5: not a valid address, the request itself is wrong
      return { status: error.code === -5 ? 400 : 502, body: reply.body };
    }
    if (!result || result.success !== true || !Array.isArray(result.unspents)) {
      return { status: 503, body: { error: "The scan did not finish, please try again" } };
    }
    return reply;
  }
}

module.exports = { checkScanParams, ScanQueue, scan };

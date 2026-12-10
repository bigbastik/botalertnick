import net from "node:net";
import { isHandle, parseSnapshotLine } from "./botnet.js";

// Partyline di psotnic: la prima riga è l'ownerpass in chiaro, poi handle e password.
// La sessione resta aperta, così l'hub non vede un login a ogni controllo.
export class HubPartyline {
  constructor({ host, port, ownerpass, handle, password, hubHandle }) {
    this.host = host;
    this.port = port;
    this.ownerpass = ownerpass;
    this.handle = handle;
    this.password = password;
    this.hubHandle = hubHandle;
    this.socket = null;
    this.buffer = "";
    this.lines = [];
    this.waiters = [];
    this.ready = false;
    this.closing = false;
    this.nextTry = 0;
    this.lastError = "";
    this.phase = "login";
  }

  close() {
    this.closing = true;
    this.ready = false;
    this.socket?.destroy();
    this.socket = null;
    this._fail(new Error("partyline chiusa"));
  }

  async query() {
    if (Date.now() < this.nextTry) {
      throw new Error(this.lastError || "attendo prima di riprovare la partyline");
    }
    try {
      await this._ensure();
      const bots = await this._command(".bots", "bots");
      const down = await this._command(".downbots", "down");
      const detached = await this._command(".list d", "detached");
      const skip = new Set(down.handles.map((handle) => handle.toLowerCase()));
      const ask = bots.handles.filter((handle) => !skip.has(handle.toLowerCase()));
      if (this.hubHandle && isHandle(this.hubHandle) && !ask.some((handle) => handle.toLowerCase() === this.hubHandle.toLowerCase())) {
        ask.push(this.hubHandle);
      }
      const byHandle = {};
      for (const handle of ask.slice(0, 30)) {
        if (!isHandle(handle)) continue;
        const info = await this._command(`.list i ${handle}`, "irc");
        byHandle[handle.toLowerCase()] = info;
      }
      this.lastError = "";
      this.nextTry = 0;
      this.phase = "ready";
      return {
        handles: bots.handles,
        down: down.handles,
        detached: detached.handles,
        detachedKnown: true,
        byHandle,
      };
    } catch (error) {
      const message = friendlyPartylineError(error, this.host, this.port);
      const auth = this.phase !== "ready" && /login|password|partyline chiusa|rifiutat/i.test(message);
      this.lastError = message;
      this.nextTry = Date.now() + (auth ? 10 * 60 * 1000 : 60 * 1000);
      this._drop();
      throw new Error(message);
    }
  }

  async _ensure() {
    if (this.ready && this.socket && !this.socket.destroyed) return;
    this._drop();
    this.closing = false;
    await this._connect();
    this.socket.write(`${this.ownerpass}\n`);
    const login = await this._wait((line) => /login:\s*$/i.test(line), 8000);
    if (!/login:\s*$/i.test(login)) throw new Error("l'hub non ha chiesto il login");
    this.socket.write(`${this.handle}\n`);
    await this._wait((line) => /password:\s*$/i.test(line), 8000);
    this.socket.write(`${this.password}\n`);
    await this._wait((line) => /Psotnic version:/i.test(line), 8000);
    this.ready = true;
    this.phase = "ready";
    this.lines.length = 0;
  }

  async _command(command, type) {
    if (!this.socket || this.socket.destroyed) throw new Error("partyline chiusa");
    this.lines.length = 0;
    this.socket.write(`${command}\n`);
    const line = await this._wait((entry) => parseSnapshotLine(entry)?.type === type, 8000);
    const parsed = parseSnapshotLine(line);
    if (!parsed || parsed.type !== type) throw new Error(`risposta inattesa a ${command.split(" ")[0]}`);
    return parsed;
  }

  _connect() {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port: this.port });
      this.socket = socket;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`timeout verso ${this.host}:${this.port}`));
      }, 10_000);
      socket.setEncoding("latin1");
      socket.setKeepAlive(true, 30_000);
      socket.on("data", (chunk) => this._onData(chunk));
      socket.on("error", (error) => {
        this.ready = false;
        this._fail(error);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      socket.on("close", () => {
        this.ready = false;
        if (this.socket === socket) this.socket = null;
        if (!this.closing) this._fail(new Error("partyline chiusa"));
      });
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
    });
  }

  _onData(chunk) {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      this._push(line);
      index = this.buffer.indexOf("\n");
    }
    if (/(?:login|password):\s*$/i.test(this.buffer)) {
      const prompt = this.buffer;
      this.buffer = "";
      this._push(prompt);
    }
  }

  _push(line) {
    const waiter = this.waiters[0];
    if (!waiter) {
      this.lines.push(line);
      return;
    }
    if (waiter.pred(line)) {
      this.waiters.shift();
      waiter.resolve(line);
    }
  }

  _wait(pred, ms) {
    const queued = this.lines.findIndex((line) => pred(line));
    if (queued !== -1) {
      const line = this.lines[queued];
      this.lines.splice(0, queued + 1);
      return Promise.resolve(line);
    }
    return new Promise((resolve, reject) => {
      const entry = {
        pred,
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter !== entry);
        reject(new Error("timeout partyline"));
      }, ms);
      this.waiters.push(entry);
    });
  }

  _fail(error) {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  _drop() {
    this.ready = false;
    this.closing = true;
    this.socket?.destroy();
    this.socket = null;
    this.buffer = "";
    this.lines = [];
    this._fail(new Error("partyline chiusa"));
    this.closing = false;
  }
}

function friendlyPartylineError(error, host, port) {
  if (error?.code === "ECONNREFUSED") return `connessione rifiutata verso ${host}:${port}`;
  if (error?.code === "EHOSTUNREACH" || error?.code === "ENETUNREACH") return `hub non raggiungibile su ${host}:${port}`;
  if (error?.code === "ENOTFOUND") return `non risolvo ${host}`;
  if (error?.code === "ETIMEDOUT") return `timeout verso ${host}:${port}`;
  const message = String(error?.message || "interrogazione dell'hub fallita");
  if (message === "partyline chiusa") return "l'hub ha chiuso la partyline: ownerpass, handle o password non accettati";
  return message;
}

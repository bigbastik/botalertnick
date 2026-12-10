import dns from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";
import { EventEmitter } from "node:events";
import { capContinued, capVerb, ircFold, isChannel, isValidNick, joinLine, parseCaps, parseLine, parsePrefix, parseWhoReply, parseWhoisServer, partLine, saslPlain } from "./parse.js";

export async function resolveAddresses(host, family) {
  if (net.isIP(host)) {
    const actual = net.isIP(host);
    if (family && family !== actual) {
      throw new Error(`${host} è IPv${actual}, ma è richiesto IPv${family}`);
    }
    return [{ address: host, family: actual }];
  }

  if (family === 4 || family === 6) {
    const found = await dns.lookup(host, { family, all: true });
    if (!found.length) throw new Error(`nessun indirizzo IPv${family} per ${host}`);
    return found;
  }

  const [v6, v4] = await Promise.all([
    dns.lookup(host, { family: 6, all: true }).catch(() => []),
    dns.lookup(host, { family: 4, all: true }).catch(() => []),
  ]);
  const found = [...v6, ...v4];
  if (!found.length) throw new Error(`nessun indirizzo per ${host}`);
  return found;
}

export async function probeTls({ host, port = 6697, family = 6, rejectUnauthorized = true, servername = "", timeoutMs = 20000 }) {
  const addresses = await resolveAddresses(host, family);
  let lastError;
  for (const addr of addresses.slice(0, 3)) {
    try {
      return await new Promise((resolve, reject) => {
        const socket = tls.connect({
          host: addr.address,
          port,
          family: addr.family,
          servername: servername || (net.isIP(host) ? undefined : host),
          rejectUnauthorized,
          minVersion: "TLSv1.2",
        });
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error(`timeout di connessione verso ${host}`));
        }, timeoutMs);
        socket.once("secureConnect", () => {
          clearTimeout(timer);
          const cipher = socket.getCipher();
          const result = {
            host,
            address: addr.address,
            family: addr.family,
            port,
            protocol: socket.getProtocol(),
            cipher: cipher?.name || "",
            authorized: socket.authorized,
            subject: socket.getPeerCertificate()?.subject?.CN || "",
          };
          socket.end();
          resolve(result);
        });
        socket.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error(`connessione TLS fallita verso ${host}`);
}

function familyLabel(family) {
  return family === 6 ? "IPv6" : family === 4 ? "IPv4" : `IP${family}`;
}

export class IrcClient extends EventEmitter {
  constructor(config, log) {
    super();
    this.config = config;
    this.log = log;
    this.nick = config.identity.nick;
    this.hosts = [config.server.host, ...config.server.fallbacks];
    this.socket = null;
    this.stopped = false;
    this.fatal = false;
    this.fatalReason = "";
    this.sessionWentOnline = false;
    this.welcomed = false;
    this.saslOk = false;
    this.remoteAddress = "";
    this.remoteFamily = 0;
    this.serverHost = "";
    this.welcomedAt = 0;
    this.channels = new Set();
    this.runtimeChannels = new Map();
    this.users = new Map();
    this.nickQueue = [];
    this.queue = [];
    this.pumping = false;
    this._whoQueued = new Set();
    this.raw = Buffer.alloc(0);
    this.caps = new Map();
    this.capEnded = false;
    this.saslStarted = false;
    this._lastSocketError = null;
    this._idleTimer = null;
    this._regTimer = null;
    this._regainTimer = null;
    this._queueTimer = null;
  }

  async start() {
    const reconnect = this.config.reconnect;
    let delay = reconnect.initialDelayMs;
    while (!this.stopped && !this.fatal) {
      const started = Date.now();
      try {
        await this._connectRound();
        if (this.sessionWentOnline && Date.now() - started > 60_000) delay = reconnect.initialDelayMs;
      } catch (error) {
        this.log(`Connessione fallita: ${error.message}`);
      }
      if (this.stopped || this.fatal || !reconnect.enabled) break;
      this.log(`Nuovo tentativo tra ${Math.round(delay / 1000)} secondi`);
      await sleep(delay);
      delay = Math.min(Math.max(delay * 2, reconnect.initialDelayMs), reconnect.maxDelayMs);
    }
  }

  stop(reason = "spengo") {
    this.stopped = true;
    this._clearSessionTimers();
    if (this.socket && !this.socket.destroyed) {
      try {
        this.socket.write(`QUIT :${reason}\r\n`);
      } catch {
        // il socket sta già chiudendosi
      }
      this.socket.end();
    }
  }

  say(target, text) {
    const clean = text.replace(/[\r\n\u0000]/g, " ").slice(0, 400);
    this._enqueue(`PRIVMSG ${target} :${clean}`);
  }

  notice(target, text) {
    const clean = text.replace(/[\r\n\u0000]/g, " ").slice(0, 400);
    this._enqueue(`NOTICE ${target} :${clean}`);
  }

  ison(nicks) {
    const unique = [...new Set(nicks)].slice(0, 20);
    if (!unique.length || !this.welcomed) return;
    this._enqueue(`ISON ${unique.join(" ")}`);
  }

  who(nicks) {
    const list = [];
    for (const nick of nicks || []) {
      if (!isValidNick(nick)) continue;
      if (list.some((name) => ircFold(name) === ircFold(nick))) continue;
      list.push(nick);
    }
    if (!list.length || !this.welcomed) return Promise.resolve();
    const gap = this.config.timing.alertGapMs || 500;
    return new Promise((resolve) => {
      const pending = new Set(list.map((nick) => ircFold(nick)));
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off("whoend", onEnd);
        for (const fold of pending) this._whoQueued.delete(fold);
        resolve();
      };
      const onEnd = (mask) => {
        const fold = ircFold(mask);
        if (!pending.has(fold)) return;
        pending.delete(fold);
        this._whoQueued.delete(fold);
        if (!pending.size) finish();
      };
      const timer = setTimeout(finish, list.length * gap + 8000);
      this.on("whoend", onEnd);
      for (const nick of list) {
        const fold = ircFold(nick);
        if (this._whoQueued.has(fold)) continue;
        this._whoQueued.add(fold);
        this._enqueue(`WHOIS ${nick}`);
      }
    });
  }

  join(channel, key = "") {
    const line = joinLine(channel, key);
    if (!line || !this.welcomed) return Promise.resolve(false);
    if ([...this.channels].some((name) => ircFold(name) === ircFold(channel))) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off("join", onJoin);
        this.off("joinfailed", onFail);
        resolve(ok);
      };
      const onJoin = ({ nick, channel: joined }) => {
        if (ircFold(nick) !== ircFold(this.nick)) return;
        if (ircFold(joined) !== ircFold(channel)) return;
        const clean = String(key ?? "");
        this.runtimeChannels.set(ircFold(channel), { name: channel, key: clean && !/[\s\x00-\x1f,]/.test(clean) ? clean : "" });
        finish(true);
      };
      const onFail = (failed) => {
        if (ircFold(failed) !== ircFold(channel)) return;
        finish(false);
      };
      const timer = setTimeout(() => finish(false), 8000);
      this.on("join", onJoin);
      this.on("joinfailed", onFail);
      this._enqueue(line);
    });
  }

  part(channel) {
    const line = partLine(channel);
    if (!line || !this.welcomed) return Promise.resolve(false);
    if (![...this.channels].some((name) => ircFold(name) === ircFold(channel))) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off("part", onPart);
        this.off("partfailed", onFail);
        if (ok) this.runtimeChannels.delete(ircFold(channel));
        resolve(ok);
      };
      const onPart = ({ nick, channel: left }) => {
        if (ircFold(nick) !== ircFold(this.nick)) return;
        if (ircFold(left) !== ircFold(channel)) return;
        finish(true);
      };
      const onFail = (failed) => {
        if (ircFold(failed) !== ircFold(channel)) return;
        finish(false);
      };
      const timer = setTimeout(() => finish(false), 8000);
      this.on("part", onPart);
      this.on("partfailed", onFail);
      this._enqueue(line);
    });
  }

  whoChannels(channels) {
    const list = [];
    for (const channel of channels || []) {
      if (!isChannel(channel)) continue;
      if (list.some((name) => ircFold(name) === ircFold(channel))) continue;
      list.push(channel);
    }
    if (!list.length || !this.welcomed) return Promise.resolve();
    const gap = this.config.timing.alertGapMs || 500;
    return new Promise((resolve) => {
      const pending = new Set(list.map((channel) => ircFold(channel)));
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off("whoend", onEnd);
        resolve();
      };
      const onEnd = (mask) => {
        const fold = ircFold(mask);
        if (!pending.has(fold)) return;
        pending.delete(fold);
        if (!pending.size) finish();
      };
      const timer = setTimeout(finish, list.length * gap + 8000);
      this.on("whoend", onEnd);
      for (const channel of list) this._enqueue(`WHO ${channel}`);
    });
  }

  async _connectRound() {
    let lastError;
    for (const host of this.hosts) {
      if (this.stopped || this.fatal) break;
      try {
        await this._connectHost(host);
        if (this.fatal) throw new Error(this.fatalReason);
        return;
      } catch (error) {
        lastError = error;
        this.log(`${host}: ${error.message}`);
        if (this.sessionWentOnline || this.fatal || this.stopped) throw error;
      }
    }
    throw lastError || new Error("nessun server raggiungibile");
  }

  async _connectHost(host) {
    this._resetSession(host);
    const addresses = await resolveAddresses(host, this.config.server.family);
    let lastError;
    for (const addr of addresses.slice(0, 3)) {
      if (this.stopped) throw new Error("arresto richiesto");
      try {
        await this._openSession(host, addr);
        if (this.fatal) throw new Error(this.fatalReason);
        return;
      } catch (error) {
        lastError = error;
        if (this.sessionWentOnline || this.fatal || this.stopped) throw error;
        this.log(`${host} [${addr.address}]: ${error.message}`);
      }
    }
    throw lastError || new Error(`nessun collegamento verso ${host}`);
  }

  _servername(host) {
    if (host === this.config.server.host && this.config.server.servername) return this.config.server.servername;
    if (net.isIP(host)) return undefined;
    return host;
  }

  _resetSession(host) {
    this.serverHost = host;
    this.sessionWentOnline = false;
    this.welcomed = false;
    this.saslOk = false;
    this.capEnded = false;
    this.saslStarted = false;
    this.caps = new Map();
    this.raw = Buffer.alloc(0);
    this.queue = [];
    this.users = new Map();
    this.channels = new Set();
    this.nick = this.config.identity.nick;
    this.nickQueue = [...this.config.identity.altNicks];
    this._lastSocketError = null;
  }

  _openSession(host, addr) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error) => {
        if (settled) return;
        settled = true;
        this._clearSessionTimers();
        if (error) reject(error);
        else resolve();
      };

        const localAddress = this.config.server.localAddress || undefined;
        const socket = tls.connect({
          host: addr.address,
          port: this.config.server.port,
          family: addr.family,
          localAddress,
          servername: this._servername(host),
          rejectUnauthorized: this.config.server.rejectUnauthorized,
          minVersion: "TLSv1.2",
        });
      this.socket = socket;
      this.remoteAddress = addr.address;
      this.remoteFamily = addr.family;

      const connectTimer = setTimeout(() => {
        socket.destroy(new Error(`timeout di connessione verso ${host} [${addr.address}]`));
      }, this.config.timing.connectTimeoutMs);

      socket.once("secureConnect", () => {
        clearTimeout(connectTimer);
        if (!socket.authorized && this.config.server.rejectUnauthorized) {
          socket.destroy(new Error(String(socket.authorizationError || "certificato TLS rifiutato")));
          return;
        }
        const cipher = socket.getCipher();
        this.log(
          `TLS ${socket.getProtocol()} ${cipher?.name || ""} verso ${host} [${addr.address}]:${this.config.server.port} (${familyLabel(addr.family)}) da ${socket.localAddress || localAddress || "auto"}`,
        );
        this._onSecure(socket);
      });

      socket.on("data", (chunk) => this._onData(chunk));
      socket.on("error", (error) => {
        this._lastSocketError = error;
      });
      socket.once("close", () => {
        this.welcomed = false;
        this.socket = null;
        if (this.fatal) settle(new Error(this.fatalReason));
        else if (!this.sessionWentOnline) {
          settle(this._lastSocketError || new Error(`connessione chiusa da ${host} prima della registrazione`));
        } else settle(null);
      });
    });
  }

  _onSecure(socket) {
    this._armIdle(socket);
    this._regTimer = setTimeout(() => {
      if (!this.welcomed) socket.destroy(new Error("timeout di registrazione"));
    }, this.config.timing.registrationTimeoutMs);
    this._priority(`CAP LS 302`);
    this._priority(`NICK ${this.nick}`);
    this._priority(`USER ${this.config.identity.username} 0 * :${this.config.identity.realname}`);
  }

  _onData(chunk) {
    if (this.socket) this._armIdle(this.socket);
    this.raw = Buffer.concat([this.raw, chunk]);
    let start = 0;
    for (let i = 0; i < this.raw.length; i += 1) {
      if (this.raw[i] !== 0x0a) continue;
      let end = i;
      if (end > start && this.raw[end - 1] === 0x0d) end -= 1;
      const line = this.raw.subarray(start, end).toString("utf8");
      start = i + 1;
      if (line) this._onLine(line);
    }
    this.raw = this.raw.subarray(start);
    if (this.raw.length > 1_000_000) this.raw = Buffer.alloc(0);
  }

  _onLine(line) {
    if (this.config.debug) this.log(`<< ${redactInbound(line)}`);
    const msg = parseLine(line);
    const command = msg.command.toUpperCase();
    if (command === "PING") {
      this._priority(`PONG :${msg.trailing ?? msg.params[0] ?? ""}`);
      return;
    }
    if (command === "CAP") return this._onCap(msg);
    if (command === "AUTHENTICATE") return this._onAuthenticate(msg);
    if (/^\d{3}$/.test(command)) return this._onNumeric(command, msg);
    if (command === "PRIVMSG") return this._onPrivmsg(msg);
    if (command === "JOIN") return this._onJoin(msg);
    if (command === "PART") return this._onPart(msg);
    if (command === "QUIT") return this._onQuit(msg);
    if (command === "NICK") return this._onNick(msg);
    if (command === "KICK") return this._onKick(msg);
    if (command === "KILL") return this._onKill(msg);
    if (command === "ERROR") {
      this.log(`Errore dal server: ${msg.trailing || msg.params.join(" ")}`);
      this.emit("errorline", msg.trailing || "");
    }
  }

  _onCap(msg) {
    const verb = capVerb(msg.params);
    const continued = capContinued(msg.params);
    if (verb === "LS") {
      for (const [name, value] of parseCaps(msg.trailing)) this.caps.set(name, value);
      if (!continued) this._requestCaps();
      return;
    }
    if (verb === "ACK") {
      const acked = parseCaps(msg.trailing);
      if (acked.has("sasl")) this._startSasl();
      else this._capEnd();
      return;
    }
    if (verb === "NAK") {
      if (this.config.sasl.required) {
        this._failSession("il server ha rifiutato la capability SASL");
      } else this._capEnd();
    }
  }

  _requestCaps() {
    if (this.config.sasl.enabled) {
      if (!this.caps.has("sasl")) {
        this._failSession(`${this.serverHost} non annuncia SASL`);
        return;
      }
      const offered = this.caps.get("sasl");
      if (offered !== true && !String(offered).toUpperCase().split(",").includes("PLAIN")) {
        this._failSession(`${this.serverHost} non offre SASL PLAIN (offre: ${offered})`);
        return;
      }
      this._priority("CAP REQ :sasl");
      return;
    }
    this._capEnd();
  }

  _startSasl() {
    if (this.saslStarted) return;
    this.saslStarted = true;
    this.log(`Autenticazione SASL PLAIN come ${this.config.sasl.username}`);
    this._priority("AUTHENTICATE PLAIN");
  }

  _onAuthenticate(msg) {
    const token = msg.params[0] || msg.trailing || "";
    if (token !== "+") return;
    const payload = saslPlain(this.config.sasl.username, this.config.sasl.password);
    for (let i = 0; i < payload.length; i += 400) this._priority(`AUTHENTICATE ${payload.slice(i, i + 400)}`);
    if (payload.length % 400 === 0) this._priority("AUTHENTICATE +");
  }

  _capEnd() {
    if (this.capEnded) return;
    this.capEnded = true;
    this._priority("CAP END");
  }

  _onNumeric(code, msg) {
    const text = msg.trailing || "";
    if (code === "001") {
      this.welcomed = true;
      this.sessionWentOnline = true;
      this.welcomedAt = Date.now();
      this.nick = msg.params[0] || this.nick;
      clearTimeout(this._regTimer);
      this.log(`Registrato come ${this.nick}${this.saslOk ? " (SASL ok)" : ""}`);
      this.emit("ready", { nick: this.nick });
      this._joinChannels();
      this._armRegain();
      return;
    }
    if (code === "903") {
      this.saslOk = true;
      this.log("SASL accettato");
      this._capEnd();
      return;
    }
    if (code === "904" || code === "905" || code === "906") {
      this._failSession(`SASL rifiutato (${code} ${text}). Controlla Login ID e password della credenziale: non è la password del sito.`);
      return;
    }
    if (code === "433" || code === "432") {
      const rejected = msg.params[1] || this.nick;
      if (!this.welcomed) this._useNextNick(rejected, text);
      else this.log(`Nick ${rejected} non disponibile: ${text}`);
      return;
    }
    if (code === "436") {
      const collided = msg.params[1] || this.nick;
      this.emit("collision", this._collision(collided, text || "Nickname collision KILL", "436"));
      if (!this.welcomed) this._useNextNick(collided, text);
      return;
    }
    if (code === "437") {
      const name = msg.params[1] || "";
      this.log(`${name || "risorsa"} temporaneamente non disponibile: ${text}`);
      return;
    }
    if (code === "401") {
      const missing = msg.params[1];
      if (missing && this._whoQueued.has(ircFold(missing))) {
        this._whoQueued.delete(ircFold(missing));
        this.emit("whoend", missing);
        return;
      }
      if (missing) this.emit("nosuchnick", missing);
      return;
    }
    if (code === "303") {
      const online = (text || "").split(/ +/).filter(Boolean);
      this.emit("ison", online);
      return;
    }
    if (code === "352") {
      const who = parseWhoReply(msg.params);
      if (who) this.emit("who", who);
      return;
    }
    if (code === "312") {
      const who = parseWhoisServer(msg.params);
      if (who) this.emit("who", who);
      return;
    }
    if (code === "315" || code === "318") {
      const mask = msg.params[1] || "";
      if (mask) {
        this._whoQueued.delete(ircFold(mask));
        this.emit("whoend", mask);
      }
      return;
    }
    if (code === "353") this._onNames(msg);
    if (code === "465") {
      this.fatal = true;
      this.fatalReason = `bannati dal server: ${text}`;
      this.log(this.fatalReason);
      this.socket?.destroy(new Error(this.fatalReason));
      return;
    }
    if (code === "442") {
      const channel = msg.params.find((param) => isChannel(param));
      this.log(`Canale non disponibile (${code}): ${msg.params.slice(1).join(" ")} ${text}`.trim());
      if (channel) this.emit("partfailed", channel);
      return;
    }
    if (["403", "471", "473", "474", "475", "405", "477"].includes(code)) {
      const channel = msg.params.find((param) => isChannel(param));
      this.log(`Canale non disponibile (${code}): ${msg.params.slice(1).join(" ")} ${text}`.trim());
      if (channel) this.emit("joinfailed", channel);
    }
  }

  _onNames(msg) {
    const channel = msg.params.find((param) => param.startsWith("#") || param.startsWith("&"));
    if (!channel || !msg.trailing) return;
    this.channels.add(channel);
    for (const token of msg.trailing.split(/ +/)) {
      const nick = token.replace(/^[@+%&~]+/, "");
      if (nick) this._addUser(channel, nick);
    }
  }

  _joinChannels() {
    const seen = new Set();
    for (const channel of this.config.channels) {
      seen.add(ircFold(channel.name));
      const line = joinLine(channel.name, channel.key || "");
      if (line) this._enqueue(line);
    }
    for (const channel of this.runtimeChannels.values()) {
      if (seen.has(ircFold(channel.name))) continue;
      const line = joinLine(channel.name, channel.key || "");
      if (line) this._enqueue(line);
    }
  }

  _useNextNick(rejected, reason) {
    const next = this.nickQueue.shift() || `${this.config.identity.nick.slice(0, 11)}${1000 + Math.floor(Math.random() * 9000)}`;
    this.log(`Nick ${rejected} rifiutato (${reason || "in uso"}), provo ${next}`);
    this.nick = next;
    this._priority(`NICK ${next}`);
  }

  _armRegain() {
    clearInterval(this._regainTimer);
    this._regainTimer = setInterval(() => {
      if (!this.welcomed) return;
      if (ircFold(this.nick) === ircFold(this.config.identity.nick)) return;
      this._enqueue(`NICK ${this.config.identity.nick}`);
    }, this.config.timing.nickRegainMs);
  }

  _onPrivmsg(msg) {
    const from = parsePrefix(msg.prefix);
    if (!from.nick || ircFold(from.nick) === ircFold(this.nick)) return;
    const text = msg.trailing || "";
    if (text.startsWith("\u0001")) return;
    this.emit("privmsg", { from: from.nick, target: msg.params[0] || "", text });
  }

  _onJoin(msg) {
    const who = parsePrefix(msg.prefix);
    const channel = msg.trailing || msg.params[0] || "";
    if (!who.nick || !channel) return;
    this._addUser(channel, who.nick);
    if (ircFold(who.nick) === ircFold(this.nick)) this.channels.add(channel);
    this.emit("join", { nick: who.nick, channel });
  }

  _onPart(msg) {
    const who = parsePrefix(msg.prefix);
    const channel = msg.params[0] || "";
    if (!who.nick) return;
    this._removeFromChannel(who.nick, channel);
    if (ircFold(who.nick) === ircFold(this.nick)) this.channels.delete(channel);
    this.emit("part", { nick: who.nick, channel });
  }

  _onKick(msg) {
    const channel = msg.params[0] || "";
    const kicked = msg.params[1] || "";
    if (!kicked) return;
    this._removeFromChannel(kicked, channel);
    if (ircFold(kicked) === ircFold(this.nick)) {
      this.channels.delete(channel);
      this.log(`Espulso da ${channel}: ${msg.trailing || ""}`);
      setTimeout(() => {
        if (!this.welcomed) return;
        const configured = this.config.channels.find((item) => ircFold(item.name) === ircFold(channel));
        const remembered = this.runtimeChannels.get(ircFold(channel));
        const line = joinLine(channel, remembered?.key || configured?.key || "");
        if (line) this._enqueue(line);
      }, 5000);
    }
  }

  _onQuit(msg) {
    const who = parsePrefix(msg.prefix);
    if (!who.nick) return;
    const known = this._dropUser(who.nick);
    this.emit("quit", { nick: known.nick, reason: msg.trailing || "", channels: known.channels });
  }

  _onNick(msg) {
    const who = parsePrefix(msg.prefix);
    const next = msg.trailing || msg.params[0] || "";
    if (!who.nick || !next) return;
    const user = this.users.get(ircFold(who.nick));
    if (user) {
      this.users.delete(ircFold(who.nick));
      user.nick = next;
      this.users.set(ircFold(next), user);
    }
    if (ircFold(who.nick) === ircFold(this.nick)) this.nick = next;
    this.emit("nick", { oldNick: who.nick, newNick: next });
  }

  _onKill(msg) {
    const target = msg.params[0] || "";
    const reason = msg.trailing || "";
    const known = target ? this._dropUser(target) : { nick: target, channels: [] };
    this.emit("kill", { nick: known.nick || target, reason, channels: known.channels });
  }

  _collision(nick, reason, source) {
    const known = this.users.get(ircFold(nick));
    return {
      nick: known?.nick || nick,
      reason,
      source,
      channels: known ? [...known.channels] : [],
      own: ircFold(nick) === ircFold(this.nick) || ircFold(nick) === ircFold(this.config.identity.nick),
    };
  }

  _addUser(channel, nick) {
    const key = ircFold(nick);
    let user = this.users.get(key);
    if (!user) {
      user = { nick, channels: new Set() };
      this.users.set(key, user);
    }
    user.nick = nick;
    if (channel) user.channels.add(channel);
  }

  _removeFromChannel(nick, channel) {
    const user = this.users.get(ircFold(nick));
    if (!user) return;
    user.channels.delete(channel);
    if (!user.channels.size) this.users.delete(ircFold(nick));
  }

  _dropUser(nick) {
    const user = this.users.get(ircFold(nick));
    const channels = user ? [...user.channels] : [];
    this.users.delete(ircFold(nick));
    return { nick: user?.nick || nick, channels };
  }

  _failSession(message) {
    this.log(message);
    this._lastSocketError = new Error(message);
    if (this.socket && !this.socket.destroyed) this.socket.destroy(new Error(message));
  }

  _armIdle(socket) {
    clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => {
      this.log("Nessun dato dal server, chiudo la connessione");
      socket.destroy(new Error("timeout di inattività"));
    }, this.config.timing.pingTimeoutMs);
  }

  _clearSessionTimers() {
    clearTimeout(this._idleTimer);
    clearTimeout(this._regTimer);
    clearInterval(this._regainTimer);
    clearTimeout(this._queueTimer);
    this.pumping = false;
  }

  _priority(line) {
    this._write(line);
  }

  _enqueue(line) {
    if (!this.welcomed) {
      this._write(line);
      return;
    }
    this.queue.push(line);
    this._pump();
  }

  _pump() {
    if (this.pumping) return;
    this.pumping = true;
    const tick = () => {
      if (!this.queue.length || !this.socket || this.socket.destroyed) {
        this.pumping = false;
        return;
      }
      this._write(this.queue.shift());
      this._queueTimer = setTimeout(tick, this.config.timing.alertGapMs);
    };
    tick();
  }

  _write(line) {
    if (!this.socket || this.socket.destroyed) return;
    if (this.config.debug) this.log(`>> ${redactOutbound(line)}`);
    this.socket.write(`${line}\r\n`);
  }
}

function redactOutbound(line) {
  if (/^AUTHENTICATE /i.test(line) && !/^AUTHENTICATE (PLAIN|\+)$/i.test(line)) return "AUTHENTICATE <omesso>";
  if (/^JOIN\s+\S+\s+\S+/i.test(line)) return line.replace(/^(JOIN\s+\S+)\s+\S+.*/i, "$1 <chiave omessa>");
  return line;
}

function redactInbound(line) {
  return line;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

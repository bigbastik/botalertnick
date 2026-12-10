import fs from "node:fs";
import { isChannel, isValidNick } from "./parse.js";

const DEFAULT_TIMING = {
  splitQuietMs: 6000,
  joinWindowMs: 45 * 60 * 1000,
  collisionWindowMs: 5000,
  alertGapMs: 500,
  nickRegainMs: 90_000,
  pingTimeoutMs: 300_000,
  connectTimeoutMs: 20_000,
  registrationTimeoutMs: 40_000,
  isonIntervalMs: 60_000,
};

function fail(message) {
  const error = new Error(message);
  error.config = true;
  throw error;
}

function asObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} deve essere un oggetto`);
  }
  return value;
}

function asBool(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail("atteso un valore true/false");
  return value;
}

function asPort(value) {
  const port = Number(value ?? 6697);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`porta non valida: ${value}`);
  return port;
}

function asFamily(value) {
  const family = Number(value ?? 6);
  if (![0, 4, 6].includes(family)) fail('server.family deve essere 6 (IPv6), 4 (IPv4) oppure 0 (entrambi)');
  return family;
}

function cleanNick(nick, label) {
  const value = String(nick ?? "").trim();
  if (!isValidNick(value)) fail(`${label} non è un nick IRC valido: ${value || "(vuoto)"}`);
  return value;
}

function cleanChannel(entry, index) {
  if (typeof entry === "string") {
    const name = entry.trim();
    if (!isChannel(name)) fail(`channels[${index}] non è un canale: ${entry}`);
    return { name, key: "" };
  }
  const obj = asObject(entry, `channels[${index}]`);
  const name = String(obj.name ?? "").trim();
  if (!isChannel(name)) fail(`channels[${index}].name non è un canale`);
  const key = obj.key === undefined ? "" : String(obj.key);
  if (key && /\s/.test(key)) fail(`channels[${index}].key non può contenere spazi`);
  return { name, key };
}

function secret(value, envName) {
  if (process.env[envName]) return process.env[envName];
  if (value === undefined || value === null) return "";
  return String(value);
}

export function parseArgv(argv) {
  const out = { probe: false, check: false, debug: false, config: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--probe") out.probe = true;
    else if (arg === "--check") out.check = true;
    else if (arg === "--debug") out.debug = true;
    else if (arg === "--config" || arg === "--host" || arg === "--port" || arg === "--family") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) fail(`manca il valore di ${arg}`);
      out[arg.slice(2)] = next;
      i += 1;
    } else {
      fail(`argomento sconosciuto: ${arg}`);
    }
  }
  return out;
}

export function normalizeConfig(raw) {
  const src = asObject(raw, "config");
  const server = asObject(src.server, "server");
  const identity = asObject(src.identity, "identity");
  const sasl = asObject(src.sasl ?? {}, "sasl");
  const alerts = asObject(src.alerts ?? {}, "alerts");
  const reconnect = asObject(src.reconnect ?? {}, "reconnect");

  const host = String(process.env.BOT_SERVER || server.host || "").trim();
  if (!host) fail("server.host è obbligatorio");

  const tls = asBool(server.tls, true);
  const family = process.env.BOT_FAMILY ? asFamily(process.env.BOT_FAMILY) : asFamily(server.family);
  const fallbacks = Array.isArray(server.fallbacks) ? server.fallbacks.map((item) => String(item).trim()).filter(Boolean) : [];

  const nick = cleanNick(process.env.BOT_NICK || identity.nick, "identity.nick");
  const username = String(identity.username || "alertnick").trim().replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 10) || "alertnick";
  const realname = String(identity.realname || "avvisi collisione nick e netsplit").slice(0, 80);
  const altNicks = (Array.isArray(identity.altNicks) ? identity.altNicks : []).map((item, index) =>
    cleanNick(item, `identity.altNicks[${index}]`),
  );

  const saslEnabled = asBool(sasl.enabled, true);
  const saslRequired = asBool(sasl.required, saslEnabled);
  const mechanism = String(sasl.mechanism || "PLAIN").toUpperCase();
  if (saslEnabled && mechanism !== "PLAIN") {
    fail("sasl.mechanism: questo bot supporta PLAIN su TLS. IRCnet lo documenta come meccanismo da creare sul sito delle credenziali.");
  }
  const saslUsername = secret(sasl.username, "BOT_SASL_USERNAME").trim();
  const saslPassword = secret(sasl.password, "BOT_SASL_PASSWORD");
  if (saslEnabled) {
    if (!tls) fail("SASL PLAIN richiede TLS, altrimenti la password viaggia in chiaro. Imposta server.tls a true.");
    if (!saslUsername) fail("manca il Login ID SASL. Mettilo in sasl.username oppure in BOT_SASL_USERNAME.");
    if (/[\s\u0000:]/.test(saslUsername)) fail("sasl.username contiene caratteri non ammessi");
    if (!saslPassword) fail("manca la password della credenziale SASL. Mettila in sasl.password oppure in BOT_SASL_PASSWORD.");
    if (saslPassword.includes("\u0000")) fail("la password SASL non può contenere il carattere NUL");
  }

  const channelSource = process.env.BOT_CHANNELS
    ? process.env.BOT_CHANNELS.split(",").map((item) => item.trim()).filter(Boolean)
    : src.channels;
  if (!Array.isArray(channelSource) || channelSource.length === 0) {
    fail("indica almeno un canale in channels: il bot vede split e collisioni solo degli utenti che condivide un canale");
  }
  const channels = channelSource.map(cleanChannel);

  const targetSource = process.env.BOT_ALERTS
    ? process.env.BOT_ALERTS.split(",").map((item) => item.trim()).filter(Boolean)
    : alerts.targets;
  const targets = Array.isArray(targetSource) ? targetSource.map((item) => String(item).trim()) : [];
  for (const target of targets) {
    if (!isChannel(target) && !isValidNick(target)) fail(`alerts.targets contiene una destinazione non valida: ${target}`);
  }

  const watchSource = process.env.BOT_WATCH
    ? process.env.BOT_WATCH.split(",").map((item) => item.trim()).filter(Boolean)
    : src.watchNicks;
  const watchNicks = (Array.isArray(watchSource) ? watchSource : []).map((item, index) =>
    cleanNick(item, `watchNicks[${index}]`),
  );
  const trustedNicks = (Array.isArray(src.trustedNicks) ? src.trustedNicks : []).map((item, index) =>
    cleanNick(item, `trustedNicks[${index}]`),
  );

  return {
    server: {
      host,
      port: process.env.BOT_PORT ? asPort(process.env.BOT_PORT) : asPort(server.port),
      tls,
      family,
      rejectUnauthorized: asBool(server.rejectUnauthorized, true),
      fallbacks,
      servername: String(server.servername || "").trim(),
    },
    identity: { nick, username, realname, altNicks },
    sasl: {
      enabled: saslEnabled,
      required: saslRequired,
      mechanism,
      username: saslUsername,
      password: saslPassword,
    },
    channels,
    alerts: { targets },
    watchNicks,
    reportAllCollisions: asBool(src.reportAllCollisions, true),
    collisions: asBool(src.collisions, true),
    splits: asBool(src.splits, true),
    trustedNicks,
    reconnect: {
      enabled: asBool(reconnect.enabled, true),
      initialDelayMs: Number(reconnect.initialDelayMs ?? 5000),
      maxDelayMs: Number(reconnect.maxDelayMs ?? 120000),
    },
    timing: { ...DEFAULT_TIMING, ...(src.timing && typeof src.timing === "object" ? src.timing : {}) },
    logFile: src.logFile ? String(src.logFile) : "",
  };
}

export function loadConfigFile(path) {
  let text;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      fail(`non trovo ${path}. Copia config.example.json in config.json e inserisci nick, canale e credenziali SASL.`);
    }
    fail(`non riesco a leggere ${path}: ${error.message}`);
  }
  try {
    return normalizeConfig(JSON.parse(text));
  } catch (error) {
    if (error.config) throw error;
    fail(`JSON non valido in ${path}: ${error.message}`);
  }
}

export function describeConfig(config) {
  const password = config.sasl.enabled ? `password impostata (${config.sasl.password.length} caratteri)` : "disattivato";
  return [
    `server: ${config.server.host}:${config.server.port} TLS=${config.server.tls} IP=${config.server.family === 0 ? "auto" : `IPv${config.server.family}`}`,
    `fallback: ${config.server.fallbacks.join(", ") || "nessuno"}`,
    `nick: ${config.identity.nick}`,
    `sasl: ${config.sasl.enabled ? config.sasl.mechanism : "no"} utente=${config.sasl.username || "-"} ${password}`,
    `canali: ${config.channels.map((channel) => channel.name).join(", ")}`,
    `avvisi a: ${config.alerts.targets.join(", ") || "solo log"}`,
    `nick osservati: ${config.watchNicks.join(", ") || "nessuno"}`,
    `comandi accettati da: ${config.trustedNicks.join(", ") || "nessuno"}`,
  ].join("\n");
}

export function parseLine(line) {
  let rest = line;
  if (rest.startsWith("@")) {
    const space = rest.indexOf(" ");
    rest = space === -1 ? "" : rest.slice(space + 1);
  }

  let prefix = null;
  if (rest.startsWith(":")) {
    const space = rest.indexOf(" ");
    prefix = space === -1 ? rest.slice(1) : rest.slice(1, space);
    rest = space === -1 ? "" : rest.slice(space + 1);
  }

  let trailing = null;
  const colon = rest.indexOf(" :");
  if (colon !== -1) {
    trailing = rest.slice(colon + 2);
    rest = rest.slice(0, colon);
  }

  const params = rest.split(/ +/).filter(Boolean);
  const command = params.shift() || "";
  return { prefix, command, params, trailing };
}

export function parsePrefix(prefix) {
  if (!prefix) return { nick: null, user: null, host: null, server: false };
  if (!prefix.includes("!")) {
    return { nick: null, user: null, host: prefix, server: true };
  }
  const match = prefix.match(/^([^!]+)!([^@]*)@(.+)$/);
  if (!match) return { nick: prefix, user: null, host: null, server: false };
  return { nick: match[1], user: match[2], host: match[3], server: false };
}

export function ircFold(name) {
  return String(name)
    .toLowerCase()
    .replaceAll("[", "{")
    .replaceAll("]", "}")
    .replaceAll("\\", "|");
}

export function isChannel(target) {
  return typeof target === "string" && /^[#&][^\s,]+$/.test(target);
}

export function isValidNick(nick) {
  return /^[A-Za-z_\[\]\\^{}|`][A-Za-z0-9_\[\]\\^{}|`-]{0,29}$/.test(nick);
}

export function safeTarget(target) {
  if (isChannel(target) || isValidNick(target)) return target;
  return null;
}

export function saslPlain(username, password) {
  return Buffer.from(`${username}\0${username}\0${password}`, "utf8").toString("base64");
}

export function clip(value, max) {
  const text = String(value ?? "").replace(/[\r\n\u0000]/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export function capVerb(params) {
  const verbs = new Set(["LS", "LIST", "ACK", "NAK", "NEW", "DEL", "END"]);
  for (const param of params) {
    const upper = param.toUpperCase();
    if (verbs.has(upper)) return upper;
  }
  return null;
}

export function parseCaps(trailing) {
  const caps = new Map();
  if (!trailing) return caps;
  for (const token of trailing.split(/ +/).filter(Boolean)) {
    const eq = token.indexOf("=");
    if (eq === -1) caps.set(token.toLowerCase(), true);
    else caps.set(token.slice(0, eq).toLowerCase(), token.slice(eq + 1));
  }
  return caps;
}

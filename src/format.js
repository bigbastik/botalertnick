import { clip, ircFold } from "./parse.js";

function shortList(nicks, max = 6) {
  if (nicks.length <= max) return nicks.join(", ");
  return `${nicks.slice(0, max).join(", ")} e altri ${nicks.length - max}`;
}

function people(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function formatCollisions(items) {
  const lines = [];
  const own = items.filter((item) => item.own);
  const others = items.filter((item) => !item.own);

  for (const item of own) {
    const reason = clip(item.reason || "nick collision", 120);
    lines.push(
      `Il nick del bot "${item.nick}" è stato colliso (${reason}). Riconnessione in corso.`,
    );
  }

  if (others.length) {
    const watched = others.filter((item) => item.watched);
    const reasons = new Set(others.map((item) => clip(item.reason || "nick collision", 120)));
    const channels = [...new Set(others.flatMap((item) => item.channels || []))];
    const where = channels.length ? ` in ${shortList(channels, 4)}` : "";
    const prefix = watched.length ? "ATTENZIONE collisione nick" : "Collisione nick";
    const body =
      reasons.size === 1
        ? `${shortList(others.map((item) => item.nick))} (${[...reasons][0]})`
        : shortList(others.map((item) => `${item.nick} (${clip(item.reason || "nick collision", 80)})`));
    lines.push(`${prefix}: ${body}${where}`);
  }

  return lines;
}

export function formatSplit({ left, right, nicks }, watch) {
  const hit = nicks.filter((nick) => watch.has(ircFold(nick)));
  const base = `Netsplit: ${left} ↔ ${right} — ${people(nicks.length, "utente uscito", "utenti usciti")}`;
  if (hit.length) return `${base}. Nick osservati: ${shortList(hit, 8)}`;
  return `${base}: ${shortList(nicks)}`;
}

export function formatNetjoin({ left, right, nicks, missing }, watch) {
  const hit = nicks.filter((nick) => watch.has(ircFold(nick)));
  let line = `Netjoin: ${left} ↔ ${right} — ${people(nicks.length, "utente rientrato", "utenti rientrati")}`;
  if (missing > 0) line += `, ${people(missing, "ancora assente", "ancora assenti")}`;
  if (hit.length) line += `. Nick osservati: ${shortList(hit, 8)}`;
  return line;
}

export function formatBackOnline({ nick, previous, reason }) {
  const why = clip(reason || "nick collision", 120);
  if (ircFold(nick) === ircFold(previous)) {
    return `Di nuovo in linea come ${nick}. Quel nick era stato colliso (${why}).`;
  }
  return `Di nuovo in linea come ${nick}. Il nick precedente "${previous}" era stato colliso (${why}).`;
}

export function formatTest() {
  return "Prova avvisi: il bot è in linea e il monitoraggio di collisioni e netsplit è attivo.";
}

export function formatCurrentSplits(splits) {
  if (!splits?.length) return ["Nessuno split."];
  const lines = [];
  for (const split of splits) {
    const names = [...split.nicks].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    const head = `Split: ${split.left} ↔ ${split.right} — `;
    let line = "";
    for (const nick of names) {
      const next = line ? `${line} ${nick}` : `${head}${nick}`;
      if (line && next.length > 380) {
        lines.push(line);
        line = nick;
      } else {
        line = next;
      }
    }
    if (line) lines.push(line);
    if (!names.length) lines.push(`Split: ${split.left} ↔ ${split.right}`);
  }
  return lines;
}

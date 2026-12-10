import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { botsFromConfText, buildRoster, createBotnetWatch, loadBotsFromConfDir, parseSnapshotLine } from "../src/botnet.js";
import { describeConfig, normalizeConfig } from "../src/config.js";
import { ircFold } from "../src/parse.js";

const baseConfig = {
  server: { host: "ircnet6.irc.it", port: 6697, tls: true, family: 6 },
  identity: { nick: "AlertNick", username: "alert", realname: "test", altNicks: ["AlertNick_"] },
  sasl: { enabled: true, required: true, mechanism: "PLAIN", username: "loginid", password: "segretissima" },
  channels: ["#laboratorio"],
  alerts: { targets: ["BigOne", "#laboratorio"] },
  watchNicks: ["BigOne"],
  trustedNicks: ["BigOne"],
};

test("legge le risposte della partyline anche con il grassetto", () => {
  const bold = "\x02";
  const down = parseSnapshotLine(`Bots off-line(${bold}2${bold})${bold}:${bold} aida${bold},${bold} lava`);
  assert.deepEqual(down, { type: "down", handles: ["aida", "lava"] });
  assert.deepEqual(parseSnapshotLine("All bots are up"), { type: "down", handles: [] });
  assert.deepEqual(parseSnapshotLine("Bots(2): vibratore aida "), {
    type: "bots",
    handles: ["vibratore", "aida"],
  });
  assert.deepEqual(parseSnapshotLine("[d] all bots are on irc"), { type: "detached", handles: [] });
  assert.deepEqual(parseSnapshotLine("[d] aida lava"), { type: "detached", handles: ["aida", "lava"] });
  assert.equal(parseSnapshotLine("[12:01] #owner# bots"), null);
  assert.deepEqual(parseSnapshotLine("[i] not on irc"), {
    type: "irc",
    onIrc: false,
    server: "",
    nick: "",
    invalid: false,
  });
  assert.deepEqual(parseSnapshotLine("[i] connected to spadhausen.irc.it as Aida!aida@host"), {
    type: "irc",
    onIrc: true,
    server: "spadhausen.irc.it",
    nick: "Aida",
    invalid: false,
  });
});

test("da un conf psotnic tiene solo nick e handle", () => {
  const found = botsFromConfText(`
nick            Aida
nickappend      Aida_
handle          aida
hub             203.0.113.10 50000 non-copiare-questa-password
`);
  assert.deepEqual(found, { handle: "aida", nick: "Aida" });
  assert.equal(JSON.stringify(found).includes("non-copiare"), false);
});

test("la directory dei conf ignora i file binari e i doppioni", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "botnet-conf-"));
  fs.writeFileSync(path.join(dir, "conf.aida"), "nick Aida\nhandle aida\nhub 203.0.113.10 1 segreto\n");
  fs.writeFileSync(path.join(dir, "conf.aida.dec"), "nick Aida\nhandle aida\n");
  fs.writeFileSync(path.join(dir, "conf.vibratore"), Buffer.from([0x00, 0x01, 0x02]));
  fs.writeFileSync(path.join(dir, "conf.vibratore.dec"), "nick ViBRaToRe\nhandle vibratore\n");
  fs.writeFileSync(path.join(dir, "psotnic"), "nick NonSonoUnConf\nhandle no\n");
  const bots = loadBotsFromConfDir(dir);
  assert.deepEqual(bots, [
    { handle: "aida", nick: "Aida" },
    { handle: "vibratore", nick: "ViBRaToRe" },
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("distingue hub, server e split", () => {
  const now = 10_000;
  const snapshot = {
    handles: ["vibratore", "aida", "nina", "lava"],
    down: ["aida"],
    detached: ["lava"],
    detachedKnown: true,
    byHandle: {
      vibratore: { onIrc: true, server: "irc.example.net", nick: "ViBRaToRe", invalid: false },
      nina: { onIrc: true, server: "spadhausen.irc.it", nick: "Nina", invalid: false },
    },
  };
  const report = buildRoster({
    configured: [
      { handle: "aida", nick: "Aida" },
      { handle: "nina", nick: "Nina" },
      { handle: "lava", nick: "Lava" },
      { handle: "vibratore", nick: "ViBRaToRe" },
    ],
    snapshot,
    hubHandle: "vibratore",
    splits: new Map([[ircFold("Nina"), { left: "irc.a.net", right: "irc.b.net", at: now - 1000 }]]),
    visibility: new Map([
      [ircFold("ViBRaToRe"), true],
      [ircFold("Nina"), false],
      [ircFold("Aida"), false],
      [ircFold("Lava"), false],
    ]),
    answered: new Set([ircFold("ViBRaToRe"), ircFold("Nina"), ircFold("Aida"), ircFold("Lava")]),
    snapshotAt: now - 500,
    now,
  });

  const byHandle = Object.fromEntries(report.bots.map((bot) => [bot.handle, bot]));
  assert.equal(byHandle.vibratore.problem, false);
  assert.equal(byHandle.vibratore.hub, "sì");
  assert.equal(byHandle.vibratore.server, "irc.example.net");
  assert.equal(byHandle.vibratore.splitText, "no");

  assert.equal(byHandle.aida.hub, "no");
  assert.equal(byHandle.aida.server, "no");
  assert.equal(byHandle.aida.splitText, "no");

  assert.equal(byHandle.lava.hub, "sì");
  assert.equal(byHandle.lava.server, "no");
  assert.equal(byHandle.lava.splitText, "no");

  assert.equal(byHandle.nina.hub, "sì");
  assert.equal(byHandle.nina.server, "spadhausen.irc.it");
  assert.equal(byHandle.nina.splitText, "irc.a.net ↔ irc.b.net");

  assert.match(report.problemLines[0], /^Bot mancanti: /);
  assert.match(report.problemLines.join(" "), /aida nick Aida \(hub no, server no, split no\)/);
  assert.match(report.problemLines.join(" "), /lava nick Lava \(hub sì, server no, split no\)/);
  assert.match(report.problemLines.join(" "), /nina nick Nina \(hub sì, server spadhausen.irc.it, split irc.a.net ↔ irc.b.net\)/);
  assert.equal(report.problemLines.join(" ").includes("vibratore"), false);
});

test("se l'hub lo vede su un server ma ISON no, lo segna non visibile", () => {
  const report = buildRoster({
    configured: [{ handle: "nina", nick: "Nina" }],
    snapshot: {
      handles: ["nina"],
      down: [],
      detached: [],
      detachedKnown: true,
      byHandle: { nina: { onIrc: true, server: "irc.example.net", nick: "Nina", invalid: false } },
    },
    visibility: new Map([[ircFold("Nina"), false]]),
    answered: new Set([ircFold("Nina")]),
    snapshotAt: 1000,
    now: 2000,
  });
  assert.equal(report.problems.length, 1);
  assert.match(report.problemLines[0], /hub sì, server irc.example.net, split non visibile/);
});

test("il notice automatico non si ripete e avvisa quando non manca più nessuno", async () => {
  let snap = {
    handles: ["aida"],
    down: ["aida"],
    detached: [],
    detachedKnown: true,
    byHandle: {},
  };
  const alerts = [];
  const watch = createBotnetWatch(
    {
      botnet: {
        enabled: true,
        bots: [{ handle: "aida", nick: "Aida" }],
        hub: { botHandle: "vibratore", ownerpass: "x", handle: "owner", password: "y" },
        pollMs: 300_000,
      },
      timing: { joinWindowMs: 60_000 },
    },
    {
      query: async () => snap,
      onAlert: (lines) => alerts.push(lines.join(" | ")),
    },
  );

  await watch.refresh();
  assert.equal(alerts.length, 0);
  watch.noteIson(["Aida"], []);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /hub no, server no, split no/);

  await watch.refresh();
  watch.noteIson(["Aida"], []);
  assert.equal(alerts.length, 1);

  snap = {
    handles: ["aida"],
    down: [],
    detached: [],
    detachedKnown: true,
    byHandle: { aida: { onIrc: true, server: "irc.example.net", nick: "Aida", invalid: false } },
  };
  await watch.refresh();
  watch.noteIson(["Aida"], ["Aida"]);
  assert.equal(alerts.length, 2);
  assert.match(alerts[1], /nessuno manca/);
  watch.stop();
});

test("uno split osservato entra nel notice del bot", async () => {
  const alerts = [];
  const watch = createBotnetWatch(
    {
      botnet: {
        enabled: true,
        bots: [{ handle: "nina", nick: "Nina" }],
        hub: { botHandle: "vibratore", ownerpass: "x", handle: "owner", password: "y" },
        pollMs: 300_000,
      },
      timing: { joinWindowMs: 60_000 },
    },
    {
      query: async () => ({
        handles: ["nina"],
        down: [],
        detached: [],
        detachedKnown: true,
        byHandle: { nina: { onIrc: true, server: "irc.example.net", nick: "Nina", invalid: false } },
      }),
      onAlert: (lines) => alerts.push(lines.join(" | ")),
    },
  );
  await watch.refresh();
  watch.noteIson(["Nina"], ["Nina"]);
  assert.equal(alerts.length, 0);
  watch.noteSplit({ left: "irc.a.net", right: "irc.b.net", nicks: ["Nina"], at: Date.now() });
  assert.match(alerts.at(-1), /split irc.a.net ↔ irc.b.net/);
  watch.noteJoin("Nina");
  assert.match(alerts.at(-1), /nessuno manca/);
  watch.stop();
});

test("la config botnet resta spenta se manca la sezione e non stampa la password", () => {
  const off = normalizeConfig(baseConfig);
  assert.equal(off.botnet.enabled, false);
  const on = normalizeConfig({
    ...baseConfig,
    botnet: {
      enabled: true,
      bots: [{ handle: "aida", nick: "Aida" }],
      hub: { host: "127.0.0.1", port: 50000, botHandle: "vibratore", ownerpass: "owner-segretissima", handle: "bigone", password: "party-segretissima" },
    },
  });
  assert.equal(on.botnet.bots[0].nick, "Aida");
  const text = describeConfig(on);
  assert.match(text, /partyline=bigone/);
  assert.equal(text.includes("owner-segretissima"), false);
  assert.equal(text.includes("party-segretissima"), false);
  assert.throws(() => normalizeConfig({ ...baseConfig, botnet: { enabled: true } }), /botnet abilitata/);
});

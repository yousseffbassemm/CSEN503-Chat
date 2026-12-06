#!/usr/bin/env node
/**
 * cli-client.js — interactive terminal chat client speaking LMP (binary) over raw TCP.
 *
 * Layer: Application client over Transport (TCP). Demonstrates that Protocol B works on a raw
 * byte stream (framer.js reassembles frames) and interoperates with phones on JSON-WS/LMP-WS.
 *
 * Usage:  npm run cli -- [--host 192.168.1.20] [--port 9090] [--user alice --pass demo1234]
 *         npm run cli -- --ws --json        (same client over WebSocket + JSON-WS instead)
 * Commands are listed by /help.
 */

import readline from 'node:readline';
import { ChatClient } from './lib/nodeClient.js';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const flag = (name) => args.includes(`--${name}`);

const host = opt('host', '127.0.0.1');
const useWs = flag('ws');
const client = new ChatClient({
  host,
  httpPort: Number(opt('http-port', 8080)),
  tcpPort: Number(opt('port', 9090)),
  protocol: useWs && flag('json') ? 'json' : 'lmp',
  transport: useWs ? 'ws' : 'tcp',
});

const users = new Map(); // id → username
const convs = new Map(); // id → conversation
const cursors = {}; // conversationId → lastSeq
let current = null; // open conversation id

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
const print = (line) => {
  readline.clearLine(process.stdout, 0);
  readline.cursorTo(process.stdout, 0);
  console.log(line);
  rl.prompt(true);
};
const nameOf = (id) => (id === 0 ? 'system' : (users.get(id) ?? `#${id}`));
const convName = (c) =>
  c.kind === 'group'
    ? `#${c.name}`
    : `@${c.members.map((m) => nameOf(m.userId)).find((n) => n !== client.user?.username) ?? '?'}`;

function showMessage(m) {
  if ((cursors[m.conversationId] ?? 0) >= m.seq) return; // dedup by seq
  cursors[m.conversationId] = m.seq;
  const c = convs.get(m.conversationId);
  const text = m.ciphertext ? '🔒 [encrypted]' : m.body;
  const time = new Date(m.serverTs).toLocaleTimeString();
  print(`[${time}] ${c ? convName(c) : m.conversationId} ${nameOf(m.senderId)}: ${text}`);
}

client.on('DELIVER', (f) => showMessage(f.payload.message));
client.on('SYNC_RESPONSE', (f) => f.payload.messages.forEach(showMessage));
client.on('PRESENCE', ({ payload: p }) => {
  if (p.username) users.set(p.userId, p.username);
  print(`• ${nameOf(p.userId)} is ${p.online ? 'online' : 'offline'}`);
});
client.on('CONV_UPDATE', ({ payload: p }) => {
  if (p.removed) {
    convs.delete(p.conversation.conversationId);
    print(`• removed from ${convName(p.conversation)}`);
    return;
  }
  const isNew = !convs.has(p.conversation.conversationId);
  convs.set(p.conversation.conversationId, p.conversation);
  if (isNew) client.sync(cursors, [p.conversation.conversationId]).catch(() => {});
});
client.on('TYPING', ({ payload: p }) => p.typing && print(`  … ${nameOf(p.userId)} is typing`));
client.on('ERROR', ({ payload: p }) => print(`! ERROR ${p.name}: ${p.message}`));
client.on('BYE', ({ payload: p }) => print(`• server said BYE: ${p.reason ?? ''}`));
client.on('close', () => {
  print('• connection closed');
  process.exit(0);
});

async function afterHello(ack) {
  for (const u of ack.users) users.set(u.userId, u.username);
  for (const c of ack.conversations) convs.set(c.conversationId, c);
  print(
    `✓ signed in as ${ack.username} via ${ack.protocol} — ${ack.conversations.length} conversation(s)`,
  );
  await client.sync(cursors);
  print('  /help for commands');
}

const HELP = `
  /register <user> <pass>   create an account        /login <user> <pass>   sign in
  /users                    list users + presence    /convs                 list conversations
  /dm <user>                open direct chat         /group <name> <u1,u2>  create group
  /open <id>                switch conversation      /add <user>            add to current group
  /leave                    leave current group      /ping [n]              measure RTT
  /quit                     exit                     <text>                 send to current chat`;

async function handle(line) {
  const [cmd, ...rest] = line.trim().split(/\s+/);
  const userId = (name) => [...users].find(([, n]) => n.toLowerCase() === name?.toLowerCase())?.[0];
  try {
    switch (cmd) {
      case '':
        return;
      case '/help':
        return print(HELP);
      case '/register':
      case '/login': {
        await (cmd === '/register'
          ? client.register(rest[0], rest[1])
          : client.login(rest[0], rest[1]));
        return afterHello(await client.hello());
      }
      case '/users':
        return print(
          (client.helloAck?.users ?? [])
            .map((u) => `  ${u.userId}\t${users.get(u.userId)}`)
            .join('\n') || '  (sign in first)',
        );
      case '/convs':
        return print(
          [...convs.values()]
            .map(
              (c) =>
                `  ${c.conversationId}\t${convName(c)}${c.conversationId === current ? '  ← current' : ''}`,
            )
            .join('\n') || '  (none)',
        );
      case '/dm': {
        const id = userId(rest[0]);
        if (!id) return print(`unknown user ${rest[0]}`);
        const c = await client.openDirect(id);
        convs.set(c.conversationId, c);
        current = c.conversationId;
        return print(`→ now chatting in ${convName(c)} (id ${current})`);
      }
      case '/group': {
        const ids = (rest[1] ?? '').split(',').filter(Boolean).map(userId).filter(Boolean);
        const c = await client.createGroup(rest[0], ids);
        convs.set(c.conversationId, c);
        current = c.conversationId;
        return print(`→ created ${convName(c)} (id ${current})`);
      }
      case '/open':
        current = Number(rest[0]);
        return print(
          `→ ${convs.has(current) ? convName(convs.get(current)) : 'unknown'} (id ${current})`,
        );
      case '/add':
        client.send('GROUP_JOIN', {
          conversationId: current,
          userIds: [userId(rest[0])].filter(Boolean),
        });
        return;
      case '/leave':
        client.send('GROUP_LEAVE', { conversationId: current });
        current = null;
        return;
      case '/ping': {
        const n = Number(rest[0] ?? 5);
        const rtts = [];
        for (let i = 0; i < n; i++) rtts.push((await client.ping()).rtt);
        const avg = rtts.reduce((a, b) => a + b, 0) / n;
        return print(
          `RTT over ${n} pings: avg ${avg.toFixed(2)} ms, min ${Math.min(...rtts).toFixed(2)}, max ${Math.max(...rtts).toFixed(2)}`,
        );
      }
      case '/quit':
        await client.close();
        return process.exit(0);
      default: {
        if (cmd.startsWith('/')) return print(`unknown command ${cmd} — /help`);
        if (!current) return print('open a conversation first (/dm, /group or /open)');
        const ack = await client.sendMessage(current, line.trim());
        cursors[current] = Math.max(cursors[current] ?? 0, ack.seq);
        const c = convs.get(current);
        return print(
          `[${new Date(ack.serverTs).toLocaleTimeString()}] ${c ? convName(c) : current} you: ${line.trim()}  ✓`,
        );
      }
    }
  } catch (err) {
    print(`! ${err.message}`);
  }
}

try {
  await client.connect();
} catch (err) {
  console.error(`Cannot connect to ${host}: ${err.message}. Is the server running? (npm start)`);
  process.exit(1);
}
print(
  `connected to ${host} over ${client.transport === 'tcp' ? `raw TCP :${client.tcpPort} (LMP)` : `WebSocket (${client.protocol})`}`,
);
const u = opt('user');
if (u) await handle(`/login ${u} ${opt('pass', '')}`);
else print('  /register <user> <pass>  or  /login <user> <pass>   (/help)');
rl.prompt();
rl.on('line', async (line) => {
  await handle(line);
  rl.prompt();
});
rl.on('close', () => process.exit(0));

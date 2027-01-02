import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { serveChat, ChatStartError } from '@archon/chat-contract';
import { PluginRpc } from '@archon/provider-contract/plugin';
import { descriptor, stallDescriptor } from './descriptor';

const [mode, file] = process.argv.slice(2);
if (file) appendFileSync(file, `${String(process.pid)}\n`);
let notices = 0;
if (mode === 'protocol') {
  // serveChat only serves its own protocol, so a plugin from another one is a raw peer.
  const rpc = new PluginRpc({
    readable: Readable.toWeb(process.stdin),
    writable: Writable.toWeb(process.stdout),
  });
  rpc.handle('initialize', () => ({ ...descriptor, protocol: 'archon-chat/2' }));
  await rpc.done.catch(() => undefined);
  await rpc.close();
  process.exit(0);
}
if (mode === 'slow-bootstrap') await new Promise(resolve => setTimeout(resolve, 600));
await serveChat({
  descriptor:
    mode === 'mismatch'
      ? { ...descriptor, version: '2' }
      : mode === 'stalls'
        ? stallDescriptor
        : descriptor,
  async start(ctx) {
    if (mode === 'traffic') {
      const message = await ctx.inbound({
        conversationId: 'thread',
        text: 'hello',
        sender: { platformUserId: 'starter' },
      });
      const action = await ctx.runAction({
        runId: 'run',
        action: 'cancel',
        sender: { platformUserId: 'starter' },
      });
      if (file) appendFileSync(file, `${JSON.stringify({ message, action })}\n`);
    }
    console.error('SECRET_TOKEN USER_MESSAGE');
    if (mode === 'nonretry') throw new ChatStartError('SECRET_TOKEN USER_MESSAGE', false);
    if (mode === 'retry') throw new ChatStartError('SECRET_TOKEN USER_MESSAGE', true);
    if (mode === 'descendant') {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      appendFileSync(file, `child:${String(child.pid)}\n`);
      setInterval(() => undefined, 1000);
    }
    if (mode === 'leaves-descendant') {
      // The plugin still exits when its stdin ends; the child outlives it and holds its output.
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      child.unref();
      appendFileSync(file, `child:${String(child.pid)}\n`);
    }
  },
  async send() {
    if (mode === 'crash') process.exit(1);
    if (mode === 'senderror') throw new Error('SECRET_TOKEN USER_MESSAGE');
    if (mode === 'hang') await new Promise(() => undefined);
  },
  async resultFooter(): Promise<void> {
    return undefined;
  },
  async onRunEvent(): Promise<void> {
    return undefined;
  },
  async attentionNotice(params) {
    if (mode === 'attention' || mode === 'stalls')
      appendFileSync(file, `${JSON.stringify(params)}\n`);
    return { conversationId: `thread-${String(++notices)}` };
  },
});

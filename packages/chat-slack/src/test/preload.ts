import { mock } from 'bun:test';
import * as contract from '@archon/chat-contract';
import { App, LogLevel } from './bolt';
import { serveFixture } from './driver';
const bolt = await import('@slack/bolt');
mock.module('@slack/bolt', () => ({ ...bolt, App, LogLevel }));
mock.module('@archon/chat-contract', () => ({ ...contract, serveChat: serveFixture }));

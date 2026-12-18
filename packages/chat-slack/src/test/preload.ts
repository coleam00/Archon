import { mock } from 'bun:test';
import * as contract from '@archon/chat-contract';
import { webApi } from '@slack/bolt';
import { App, LogLevel } from './bolt';
import { serveFixture } from './driver';
mock.module('@slack/bolt', () => ({ App, LogLevel, webApi }));
mock.module('@archon/chat-contract', () => ({ ...contract, serveChat: serveFixture }));

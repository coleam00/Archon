import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentCredentialStatus, AgentCredentials } from '../skills';
import { AgentCredentialCard } from './AgentCredentialCard';

function renderAnthropicConnection(connected: 'oauth' | 'api_key'): string {
  const anthropic: AgentCredentialStatus = {
    vendor: 'anthropic',
    displayName: 'Anthropic',
    kinds: ['api_key'],
    connected,
    connectionConsumed: connected === 'api_key',
    subscriptionAvailable: false,
    installEnv: false,
    usable: connected === 'api_key',
  };
  const agent: AgentCredentials = {
    id: 'pi',
    displayName: 'Pi',
    catalog: 'static',
    readiness: anthropic.usable ? 'ready' : 'not_checked',
    credentials: [
      anthropic,
      {
        vendor: 'openai',
        displayName: 'OpenAI',
        kinds: ['api_key'],
        connected: null,
        connectionConsumed: false,
        subscriptionAvailable: false,
        installEnv: false,
        usable: false,
      },
    ],
  };
  return renderToStaticMarkup(
    <AgentCredentialCard
      agent={agent}
      connections={[{ provider: 'anthropic', kind: connected, label: null }]}
      connectEnabled
      piModelCounts={new Map()}
    />
  );
}

describe('AgentCredentialCard connection ownership', () => {
  test('Pi explains a subscription used by another agent without offering Disconnect', () => {
    const html = renderAnthropicConnection('oauth');

    expect(html).toContain(
      'subscription used by another agent · to use Anthropic here, set its API key in the install or codebase env'
    );
    expect(html).not.toContain('>Disconnect</button>');
  });

  test('Pi offers Disconnect for its consumed API key', () => {
    const html = renderAnthropicConnection('api_key');

    expect(html).toContain('API key connected');
    expect(html).toContain('>Disconnect</button>');
    expect(html).not.toContain('used by another agent');
  });
});

describe('AgentCredentialCard readiness', () => {
  test('an agent with no visible credential reads not checked and offers the check', () => {
    const html = renderToStaticMarkup(
      <AgentCredentialCard
        agent={{
          id: 'codex',
          displayName: 'Codex',
          catalog: 'static',
          readiness: 'not_checked',
          credentials: [],
        }}
        connections={[]}
        connectEnabled
        piModelCounts={new Map()}
      />
    );

    expect(html).toContain('not checked');
    expect(html).toContain('>Check</button>');
    expect(html).not.toContain('needs credential');
  });
});

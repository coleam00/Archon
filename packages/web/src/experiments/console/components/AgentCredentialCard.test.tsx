import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentCredentialStatus, AgentCredentials, StoredCredentialList } from '../skills';
import { AgentCredentialCard } from './AgentCredentialCard';

function anthropicRow(over: Partial<AgentCredentialStatus> = {}): AgentCredentialStatus {
  return {
    vendor: 'anthropic',
    displayName: 'Anthropic',
    kinds: ['api_key', 'subscription'],
    connected: null,
    connectionConsumed: false,
    subscriptionAvailable: true,
    installEnv: false,
    usable: false,
    ...over,
  };
}

function claude(row: AgentCredentialStatus): AgentCredentials {
  return {
    id: 'claude',
    displayName: 'Claude',
    catalog: 'static',
    readiness: row.usable ? 'ready' : 'not_checked',
    credentials: [row],
  };
}

const setAt = '2026-12-01T00:00:00Z';

/** `work` (subscription, install default) and `home` (key, a project's default). */
const twoStored: StoredCredentialList = {
  credentials: [
    { vendor: 'anthropic', name: 'work', kind: 'oauth' },
    { vendor: 'anthropic', name: 'home', kind: 'api_key' },
  ],
  defaults: [
    {
      vendor: 'anthropic',
      projectKey: null,
      name: 'work',
      setBy: 'operator',
      setAt,
      projectName: null,
      missing: false,
    },
    {
      vendor: 'anthropic',
      projectKey: 'p1',
      name: 'home',
      setBy: 'operator',
      setAt,
      projectName: 'site',
      missing: false,
    },
  ],
};

function render(agent: AgentCredentials, stored: StoredCredentialList, manage: boolean): string {
  return renderToStaticMarkup(
    <AgentCredentialCard agent={agent} stored={stored} manage={manage} piModelCounts={new Map()} />
  );
}

describe('AgentCredentialCard named credentials', () => {
  const spending = claude(
    anthropicRow({ connected: 'oauth', connectionConsumed: true, usable: true })
  );

  test('lists the vendor credentials by name, the install default marked, project defaults read-only', () => {
    const html = render(spending, twoStored, true);

    expect(html).toContain('spends &#x27;work&#x27; (install default)');
    expect(html).toContain('>work</span>');
    expect(html).toContain('>home</span>');
    expect(html).toContain('install default</span>');
    expect(html).toContain('project site spends &#x27;home&#x27;');
    // `work` is the default (clear it), `home` is not (use it); both can be removed.
    expect(html).toContain('>Clear default</button>');
    expect(html).toContain('>Use as default</button>');
    expect(html.match(/>Remove<\/button>/g)).toHaveLength(2);
    expect(html).toContain('>Login</button>');
    expect(html).toContain('>Add key</button>');
  });

  test('a caller who may not manage sees the same list and no controls', () => {
    const html = render(spending, twoStored, false);

    expect(html).toContain('spends &#x27;work&#x27; (install default)');
    expect(html).toContain('>home</span>');
    for (const control of ['Clear default', 'Use as default', 'Remove', 'Login', 'Add key']) {
      expect(html).not.toContain(`>${control}</button>`);
    }
  });

  test('stored credentials with no install default say runs refuse', () => {
    const html = render(claude(anthropicRow()), { ...twoStored, defaults: [] }, true);

    expect(html).toContain('no install default: runs without a project default refuse');
    expect(html).not.toContain('>Clear default</button>');
    expect(html.match(/>Use as default<\/button>/g)).toHaveLength(2);
  });

  test('Pi explains an install default it cannot spend', () => {
    const pi: AgentCredentials = {
      id: 'pi',
      displayName: 'Pi',
      catalog: 'static',
      readiness: 'not_checked',
      credentials: [
        anthropicRow({ kinds: ['api_key'], subscriptionAvailable: false, connected: 'oauth' }),
        {
          ...anthropicRow({ kinds: ['api_key'], subscriptionAvailable: false }),
          vendor: 'openai',
          displayName: 'OpenAI',
        },
      ],
    };
    const html = render(
      pi,
      { credentials: [twoStored.credentials[0]!], defaults: [twoStored.defaults[0]!] },
      true
    );

    expect(html).toContain(
      'install default is a subscription this agent cannot use · to use Anthropic here, set its API key in the install or codebase env'
    );
  });
});

describe('AgentCredentialCard readiness', () => {
  test('an agent with no visible credential reads not checked and offers the check', () => {
    const html = render(
      {
        id: 'codex',
        displayName: 'Codex',
        catalog: 'static',
        readiness: 'not_checked',
        credentials: [],
      },
      { credentials: [], defaults: [] },
      true
    );

    expect(html).toContain('not checked');
    expect(html).toContain('>Check</button>');
    expect(html).not.toContain('needs credential');
  });
});
